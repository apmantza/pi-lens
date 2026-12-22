// flake-shape: real-process-spawn — the workspace/diagnostic/refresh reply and the negotiated didChange kind are observed on a real server's wire; a stub returns only what it was given
/**
 * #1669: `workspace/diagnostic/refresh` handler + negotiated
 * `textDocumentSync.change` kind honored on outgoing `didChange`.
 */

import { _evidenceStateForTests } from "../../../clients/lsp/diagnostic-evidence.js";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import {
	killProcessTree,
	clientRequestWorkspaceDiagnostics,
	closeDocument,
	createLSPClient,
	getLspDocumentTextRetentionSnapshot,
	handleNotifyChange,
	handleNotifyOpen,
	setupIncomingHandlers,
	type LSPClientState,
	MAX_INCREMENTAL_TEXT_RETAINED_ENTRIES,
} from "../../../clients/lsp/client.js";
import { hashDiagnosticContent } from "../../../clients/lsp/diagnostic-binding.js";
import { exceedsLspSyncLimits } from "../../../clients/lsp/content-limits.js";
import { lineTextAt } from "../../../clients/lsp/content-scan.js";

import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { wireSummaryFor } from "../../../clients/lsp/wire-observability.js";
import {
	createWorkspaceDiagnosticsCacheContext,
	loadWorkspaceDiagnosticsCache,
} from "../../../clients/lsp/workspace-diagnostics-cache.js";
import { negotiateSyncKind } from "../../../clients/lsp/sync-kind.js";
import { getRecentLoggedPhases } from "../../../clients/latency-logger.js";
import type { PositionEncoding } from "../../../clients/lsp/position-encoding.js";
// #1669 review F8/rebase: #1682 landed the shared factory this file's local
// copy was anticipating — use it instead of hand-maintaining a parallel one
// (single-source-of-truth). `createMockState` there now also carries the F8
// fix (openDocumentUris/projectIdentityProbedFiles) and a `syncKind` default,
// both folded into the shared file directly by this round's rebase.
import { createMockState } from "./mock-client-state.js";
import { suspendAt, waitFor } from "../interleaving-kit.js";
import { removeTempDirSync } from "../test-utils.js";

const TEST_FILE = "/project/app.ts";
const TEST_KEY = normalizeMapKey(TEST_FILE);

describe("workspace/diagnostic/refresh handler (#1669)", () => {
	it("registers a handler that replies null and clears workspacePullResultCache", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-refresh-"));
		const state = createMockState({ root });
		_evidenceStateForTests(state).workspacePullResultCache.set(TEST_KEY, {
			uri: `file://${TEST_FILE}`,
			resultId: "stale-result-id",
			diagnostics: [],
		});
		setupIncomingHandlers(state, {});

		const calls = vi.mocked(state.connection.onRequest).mock
			.calls as unknown as Array<[string, (...args: unknown[]) => unknown]>;
		const registered = calls.find(
			(c) => c[0] === "workspace/diagnostic/refresh",
		);
		expect(
			registered,
			"workspace/diagnostic/refresh handler registered",
		).toBeDefined();

		const reply = await registered![1]();
		expect(reply).toBeNull();
		expect(state.evidence.workspacePullResultCache.size).toBe(0);
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("also clears the persisted workspace-diagnostics cache on disk", async () => {
		const root = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-refresh-cache-"),
		);
		// Pre-populate the persisted sweep cache the way a REAL sweep would —
		// through `createWorkspaceDiagnosticsCacheContext`, which is also what
		// registers `root` as a cwd `clearAllWorkspaceDiagnosticsCaches` (#1669
		// review F1) knows to clear. A raw `saveWorkspaceDiagnosticsCache` call
		// writes the file without ever registering it, which would prove
		// nothing about the refresh handler's real behavior.
		const ctx = createWorkspaceDiagnosticsCacheContext(root);
		ctx.record(path.join(root, "app.ts"), "all|", [], 1);
		ctx.persist();
		expect(
			Object.keys(loadWorkspaceDiagnosticsCache(root)?.entries ?? {}).length,
		).toBe(1);

		const state = createMockState({ root });
		setupIncomingHandlers(state, {});
		const calls = vi.mocked(state.connection.onRequest).mock
			.calls as unknown as Array<[string, (...args: unknown[]) => unknown]>;
		const handler = calls.find(
			(c) => c[0] === "workspace/diagnostic/refresh",
		)?.[1];
		expect(handler).toBeDefined();

		await handler!();

		expect(
			Object.keys(loadWorkspaceDiagnosticsCache(root)?.entries ?? {}).length,
		).toBe(0);
		fs.rmSync(root, { recursive: true, force: true });
	});
});

describe("negotiateSyncKind (#1669)", () => {
	it("reads the legacy bare-number shape", () => {
		expect(negotiateSyncKind({ textDocumentSync: 2 })).toBe(2);
		expect(negotiateSyncKind({ textDocumentSync: 0 })).toBe(0);
	});

	it("reads TextDocumentSyncOptions.change", () => {
		expect(negotiateSyncKind({ textDocumentSync: { change: 2 } })).toBe(2);
	});

	it("defaults to Full when unspecified, absent, or unrecognized", () => {
		expect(negotiateSyncKind({})).toBe(1);
		expect(negotiateSyncKind(undefined)).toBe(1);
		expect(negotiateSyncKind({ textDocumentSync: { change: 99 } })).toBe(1);
		expect(negotiateSyncKind({ textDocumentSync: "bogus" })).toBe(1);
	});
});

function lastDidChangeParams(state: LSPClientState): {
	contentChanges: Array<{ range?: unknown; text: string }>;
} {
	const calls = vi.mocked(state.connection.sendNotification).mock.calls;
	const call = [...calls]
		.reverse()
		.find((c) => c[0] === "textDocument/didChange");
	expect(call, "a textDocument/didChange notification was sent").toBeDefined();
	return call![1] as {
		contentChanges: Array<{ range?: unknown; text: string }>;
	};
}

describe("outgoing didChange honors the negotiated sync kind (#1669)", () => {
	it("serializes overlapping Incremental changes per path (#2113)", async () => {
		const state = createMockState({ syncKind: 2 });
		state.openDocuments.add(TEST_KEY);
		state.documentVersions.set(TEST_KEY, 0);
		state.documentContentHashes.set(TEST_KEY, {
			version: 0,
			hash: "irrelevant",
			text: "before",
		});

		const suspension = suspendAt(
			vi.mocked(state.connection.sendNotification),
			async () => undefined,
			{ calls: 1 },
		);
		try {
			const first = handleNotifyChange(state, TEST_FILE, "first");
			await suspension.admitted;
			const second = handleNotifyChange(state, TEST_FILE, "second");
			suspension.release();
			await Promise.all([first, second]);

			const changes = vi
				.mocked(state.connection.sendNotification)
				.mock.calls.filter((call) => call[0] === "textDocument/didChange")
				.map(
					(call) =>
						(
							call[1] as {
								contentChanges: Array<{ range?: unknown; text: string }>;
							}
						).contentChanges[0],
				);
			expect(changes).toHaveLength(2);
			expect(changes[0]).toEqual({
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: "before".length },
				},
				text: "first",
			});
			expect(changes[1]).toEqual({
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: "first".length },
				},
				text: "second",
			});
		} finally {
			suspension.release();
			suspension.restore();
		}
	});

	it("does not overwrite a newer mirror when a lower version is recorded (#2113)", async () => {
		const state = createMockState({ syncKind: 2 });
		state.openDocuments.add(TEST_KEY);
		state.documentVersions.set(TEST_KEY, 0);
		state.documentContentHashes.set(TEST_KEY, {
			version: 2,
			hash: "newer",
			text: "newer content",
		});

		await handleNotifyChange(state, TEST_FILE, "stale content");

		expect(state.documentContentHashes.get(TEST_KEY)).toMatchObject({
			version: 2,
			text: "newer content",
		});
	});

	it("Full sync kind: unchanged whole-document event", async () => {
		const state = createMockState({ syncKind: 1 });
		state.openDocuments.add(TEST_KEY);
		state.documentVersions.set(TEST_KEY, 0);

		await handleNotifyChange(state, TEST_FILE, "const y = 2;");

		const params = lastDidChangeParams(state);
		expect(params.contentChanges).toEqual([{ text: "const y = 2;" }]);
	});

	it("None sync kind: unchanged whole-document event", async () => {
		const state = createMockState({ syncKind: 0 });
		state.openDocuments.add(TEST_KEY);
		state.documentVersions.set(TEST_KEY, 0);

		await handleNotifyChange(state, TEST_FILE, "const y = 2;");

		const params = lastDidChangeParams(state);
		expect(params.contentChanges).toEqual([{ text: "const y = 2;" }]);
	});

	it("Incremental sync kind: sends a ranged full-document replace, not a shapeless event", async () => {
		const state = createMockState({ syncKind: 2 });
		state.openDocuments.add(TEST_KEY);
		state.documentVersions.set(TEST_KEY, 0);
		// Prime the previously-sent content the way didOpen would.
		state.documentContentHashes.set(TEST_KEY, {
			version: 0,
			hash: "irrelevant",
			text: "const x = 1;\nconst y = 1;",
		});

		await handleNotifyChange(state, TEST_FILE, "const x = 1;\nconst y = 2;");

		const params = lastDidChangeParams(state);
		expect(params.contentChanges).toHaveLength(1);
		const [change] = params.contentChanges;
		expect(change.range).toEqual({
			start: { line: 0, character: 0 },
			end: { line: 1, character: "const y = 1;".length },
		});
		expect(change.text).toBe("const x = 1;\nconst y = 2;");
	});

	it("Incremental sync kind with no retained previous text falls back to whole-document (self-heals)", async () => {
		const state = createMockState({ syncKind: 2 });
		state.openDocuments.add(TEST_KEY);
		state.documentVersions.set(TEST_KEY, 0);
		// No prior documentContentHashes entry for this path.

		await handleNotifyChange(state, TEST_FILE, "const y = 2;");

		const params = lastDidChangeParams(state);
		expect(params.contentChanges).toEqual([{ text: "const y = 2;" }]);
		// #1669 review F5: this assertion is the part that actually
		// distinguishes the fix from a no-op/broken one. Pre-fix (or a fix that
		// never wires `recordSentContent` to retain text under Incremental),
		// `documentContentHashes` never carries a `text` field at all — the
		// whole-document-output assertion above would ALSO pass against that
		// inert baseline, since Full and "missing feature" both send
		// `{ text }`. Checking that this call retained `text` for the path
		// proves the self-heal is genuine: the NEXT change for this path now
		// has a basis to diff against, per `buildContentChanges`'s doc comment.
		expect(state.documentContentHashes.get(TEST_KEY)?.text).toBe(
			"const y = 2;",
		);
	});

	it("Incremental didOpen (fresh document) still sends the full text, never a range", async () => {
		const state = createMockState({ syncKind: 2 });

		await handleNotifyOpen(state, TEST_FILE, "const x = 1;", "typescript");

		const calls = vi.mocked(state.connection.sendNotification).mock.calls;
		const didOpen = calls.find((c) => c[0] === "textDocument/didOpen");
		expect(didOpen).toBeDefined();
		expect(
			(didOpen![1] as { textDocument: { text: string } }).textDocument.text,
		).toBe("const x = 1;");
		// #1669 review F5: didOpen always sending full text is unchanged
		// behavior on BOTH sides of the fix, so the assertion above alone
		// can't tell a real Incremental wire-up from a no-op one. What IS new
		// under Incremental is that `recordSentContent` retains the text so a
		// FOLLOWING didChange has a basis to diff against — assert that here,
		// on the open path specifically.
		expect(state.documentContentHashes.get(TEST_KEY)?.text).toBe(
			"const x = 1;",
		);
	});

	it("counts a lone-CR line ending as a real line break, not part of the previous line (#1669 review F6)", async () => {
		const state = createMockState({ syncKind: 2 });
		state.openDocuments.add(TEST_KEY);
		state.documentVersions.set(TEST_KEY, 0);
		// Classic Mac (lone \r, no \n) line ending between two lines. A plain
		// `.split("\n")` sees this as ONE line (`"line0\rline1"`) — pre-fix, the
		// computed range would end at `{ line: 0, character: "line0\rline1".length }`
		// instead of the real last line.
		state.documentContentHashes.set(TEST_KEY, {
			version: 0,
			hash: "irrelevant",
			text: "line0\rline1",
		});

		await handleNotifyChange(state, TEST_FILE, "line0\rline2");

		const params = lastDidChangeParams(state);
		const [change] = params.contentChanges;
		expect(change.range).toEqual({
			start: { line: 0, character: 0 },
			end: { line: 1, character: "line1".length },
		});
	});

	it("#2065 bounds and tears down Incremental full-text retention", async () => {
		const incremental = createMockState({ syncKind: 2 });
		const paths = Array.from(
			{ length: MAX_INCREMENTAL_TEXT_RETAINED_ENTRIES * 2 },
			(_, index) => `/project/retention-${index}.ts`,
		);
		for (const filePath of paths) {
			const key = normalizeMapKey(filePath);
			incremental.openDocuments.add(key);
			await handleNotifyChange(incremental, filePath, `text-${filePath}`);
		}
		const textEntries = () =>
			[...incremental.documentContentHashes.values()].filter(
				(binding) => binding.text !== undefined,
			).length;
		expect(textEntries()).toBeLessThanOrEqual(
			MAX_INCREMENTAL_TEXT_RETAINED_ENTRIES,
		);
		expect(incremental.incrementalTextRetainedBytes).toBeLessThanOrEqual(
			64 * 1024 * 1024,
		);

		for (const filePath of paths) await closeDocument(incremental, filePath);
		expect(textEntries()).toBe(0);
		expect(incremental.incrementalTextRetainedBytes).toBe(0);
		// #2065 fix round 2 N1: `incrementalTextBearingPaths` is an AUX index
		// mirroring which paths currently bear text — it must be empty once
		// every path is closed, exactly like `documentContentHashes` above.
		// Pre-fix, closeDocument never deleted from this Set at all: entries
		// that were still text-bearing at close time (i.e. never evicted by
		// the cap) stayed in the Set forever, an unbounded per-path leak of
		// the same class this PR exists to close.
		expect(incremental.incrementalTextBearingPaths?.size ?? -1).toBe(0);

		const full = createMockState({ syncKind: 1 });
		for (const filePath of paths.slice(0, 3)) {
			const key = normalizeMapKey(filePath);
			full.openDocuments.add(key);
			await handleNotifyChange(full, filePath, `text-${filePath}`);
		}
		expect(
			[...full.documentContentHashes.values()].filter(
				(binding) => binding.text !== undefined,
			).length,
		).toBe(0);
		expect(full.incrementalTextRetainedBytes).toBe(0);
		for (const filePath of paths.slice(0, 3))
			await closeDocument(full, filePath);
		expect(full.documentContentHashes.size).toBe(0);
	});

	it("#3827: a binding keeps the instant and bytes of its first send through changes and text eviction", async () => {
		// Recurrence guarded: `lsp_navigation` rename (tools/lsp-navigation.ts
		// `captureRenameExpectedContent`) reads `openedAtMs` to tell a file first
		// opened after the request from one the server already held, and
		// `openedHash` to tell a first-opened file whose bytes changed since
		// (verify r2 F4). A send that refreshed either (or an eviction rewrite
		// that dropped it) would hand a rewritten file the weaker unopened rule.
		const state = createMockState({ syncKind: 2 });
		const now = vi.spyOn(Date, "now");
		const key = normalizeMapKey(TEST_FILE);
		state.openDocuments.add(key);
		now.mockReturnValue(1000);
		await handleNotifyChange(state, TEST_FILE, "first\n");
		now.mockReturnValue(2000);
		await handleNotifyChange(state, TEST_FILE, "second\n");
		const firstHash = hashDiagnosticContent("first\n");
		expect(state.documentContentHashes.get(key)).toMatchObject({
			openedAtMs: 1000,
			openedHash: firstHash,
			changedAtMs: 2000,
		});
		now.mockReturnValue(3000);
		await handleNotifyChange(state, TEST_FILE, "second\n");
		expect(state.documentContentHashes.get(key)).toMatchObject({
			openedAtMs: 1000,
			openedHash: firstHash,
			changedAtMs: 2000,
			// #6369: a re-send of the same bytes is a new send.
			sentAtMs: 3000,
		});

		for (
			let index = 0;
			index < MAX_INCREMENTAL_TEXT_RETAINED_ENTRIES;
			index++
		) {
			const filePath = `/project/evict-3827-${index}.ts`;
			state.openDocuments.add(normalizeMapKey(filePath));
			await handleNotifyChange(state, filePath, `text-${index}`);
		}
		const evicted = state.documentContentHashes.get(key);
		expect(evicted?.text).toBeUndefined();
		expect(evicted).toMatchObject({
			openedAtMs: 1000,
			openedHash: firstHash,
			changedAtMs: 2000,
			sentAtMs: 3000,
		});
		now.mockRestore();
		await closeDocument(state, TEST_FILE);
		expect(state.documentContentHashes.has(key)).toBe(false);
	});

	it("#2065 fix round 1 F2: the 64 MiB byte cap evicts on its own, independent of the 128-entry cap", async () => {
		const state = createMockState({ syncKind: 2 });
		// Two ~40 MiB (UTF-16) documents: entry count (2) stays far below the
		// 128-entry cap the WHOLE test, so only the byte clause in the
		// while-loop guard can be the one doing any evicting here. Pre-fix (or
		// with the byte clause neutered), the entry-count check alone never
		// fires at 2 entries and BOTH 40 MiB documents stay fully retained —
		// ~80 MiB, well over the 64 MiB bound this test exists to prove.
		const bigA = "a".repeat(20 * 1024 * 1024); // 20M chars = 40 MiB UTF-16
		const bigB = "b".repeat(20 * 1024 * 1024);
		const pathA = "/project/big-a.ts";
		const pathB = "/project/big-b.ts";
		state.openDocuments.add(normalizeMapKey(pathA));
		state.openDocuments.add(normalizeMapKey(pathB));

		await handleNotifyChange(state, pathA, bigA);
		await handleNotifyChange(state, pathB, bigB);

		const textEntries = [...state.documentContentHashes.entries()].filter(
			([, binding]) => binding.text !== undefined,
		);
		expect(state.incrementalTextRetainedBytes).toBeLessThanOrEqual(
			64 * 1024 * 1024,
		);
		// The byte cap must have evicted the OLDER of the two — proving the
		// mechanism, not just the bound: a cap that dropped both, or the
		// newer one, would also pass a bytes-only assertion.
		expect(textEntries).toHaveLength(1);
		expect(textEntries[0][0]).toBe(normalizeMapKey(pathB));
	});

	it("#2065 fix round 1 F3: a re-touched document survives eviction ahead of an untouched older one (LRU, not FIFO)", async () => {
		const state = createMockState({ syncKind: 2 });
		const paths = Array.from(
			{ length: MAX_INCREMENTAL_TEXT_RETAINED_ENTRIES },
			(_, index) => `/project/lru-${index}.ts`,
		);
		for (const filePath of paths) {
			state.openDocuments.add(normalizeMapKey(filePath));
			await handleNotifyChange(state, filePath, `text-${filePath}`);
		}
		// Filled exactly to the cap — no eviction has happened yet.
		const hasText = (filePath: string) =>
			state.documentContentHashes.get(normalizeMapKey(filePath))?.text !==
			undefined;
		expect(hasText(paths[0])).toBe(true);
		expect(hasText(paths[1])).toBe(true);

		// Re-touch the OLDEST path — under LRU this moves it to the newest end.
		await handleNotifyChange(state, paths[0], `text-${paths[0]}-v2`);
		// One brand-new path pushes entries one past the cap, forcing exactly
		// one eviction.
		const extraPath = "/project/lru-extra.ts";
		state.openDocuments.add(normalizeMapKey(extraPath));
		await handleNotifyChange(state, extraPath, `text-${extraPath}`);

		// FIFO (the delete-before-set removed) would evict paths[0] — it was
		// the first ever inserted and never gets a recency reinsert.  LRU
		// (recency-correct) evicts paths[1] instead, the oldest path that was
		// NOT re-touched, and keeps paths[0] alive.
		expect(hasText(paths[0])).toBe(true);
		expect(hasText(paths[1])).toBe(false);
	});

	it("#2065 preserves an incremental edit round trip for retained text", async () => {
		const state = createMockState({ syncKind: 2 });
		state.openDocuments.add(TEST_KEY);
		state.documentVersions.set(TEST_KEY, 0);
		await handleNotifyChange(state, TEST_FILE, "before\ncontent");
		await handleNotifyChange(state, TEST_FILE, "after\ncontent");
		const calls = vi.mocked(state.connection.sendNotification).mock.calls;
		const change = calls.filter(
			(call) => call[0] === "textDocument/didChange",
		)[1];
		const params = change[1] as {
			contentChanges: Array<{
				range?: {
					start: { line: number; character: number };
					end: { line: number; character: number };
				};
				text: string;
			}>;
		};
		const edit = params.contentChanges[0];
		expect(edit.range).toEqual({
			start: { line: 0, character: 0 },
			end: { line: 1, character: "content".length },
		});
		const previous = "before\ncontent";
		const applied = `${previous.slice(0, 0)}${edit.text}`;
		expect(applied).toBe("after\ncontent");
	});
});

interface DocumentScanProbe {
	charCodeAtVisits: number;
	splitReceiverChars: number;
	maxSplitResultLength: number;
	/** `indexOf("\n", …)` calls over a document-sized receiver. */
	lfIndexOfCalls: number;
}

/**
 * #2066: count the JS full-document work one call performs — every
 * `charCodeAt` visit, every `indexOf("\n", …)` over a document, plus the
 * receiver length and result size of every `split` over a string at least
 * `minReceiverLength` long (shorter splits are path/URI plumbing, not document
 * passes). Patched onto `String.prototype` because the code under test walks a
 * plain string: there is no seam to inject, and a count is the only instrument
 * that distinguishes one pass from three without measuring wall time.
 *
 * The three counters catch the three shapes a second full pass can take: a
 * line array (`split`), a per-character walk (`charCodeAt`), and a second
 * native LF walk (`lfIndexOfCalls`, which one pass over an LF document pays
 * exactly once per terminator plus one final miss).
 */
async function measureDocumentScans(
	minReceiverLength: number,
	run: () => Promise<void>,
): Promise<DocumentScanProbe> {
	const realCharCodeAt = String.prototype.charCodeAt;
	const realIndexOf = String.prototype.indexOf;
	// Pinned to the string/RegExp overload; `.call` on the raw method resolves
	// to the `Symbol.split` one instead.
	const realSplit: (
		this: string,
		separator: string | RegExp,
		limit?: number,
	) => string[] = String.prototype.split;
	const probe: DocumentScanProbe = {
		charCodeAtVisits: 0,
		splitReceiverChars: 0,
		maxSplitResultLength: 0,
		lfIndexOfCalls: 0,
	};
	const install = (name: string, value: unknown) => {
		Object.defineProperty(String.prototype, name, {
			value,
			configurable: true,
			writable: true,
		});
	};
	install("charCodeAt", function (this: string, index: number): number {
		probe.charCodeAtVisits++;
		return realCharCodeAt.call(this, index);
	});
	install(
		"indexOf",
		function (this: string, search: string, fromIndex?: number): number {
			if (search === "\n" && this.length >= minReceiverLength) {
				probe.lfIndexOfCalls++;
			}
			return realIndexOf.call(this, search, fromIndex as number);
		},
	);
	install(
		"split",
		function (
			this: string,
			separator: string | RegExp,
			limit?: number,
		): string[] {
			const result = realSplit.call(this, separator, limit);
			if (this.length >= minReceiverLength) {
				probe.splitReceiverChars += this.length;
				probe.maxSplitResultLength = Math.max(
					probe.maxSplitResultLength,
					result.length,
				);
			}
			return result;
		},
	);
	try {
		await run();
	} finally {
		install("charCodeAt", realCharCodeAt);
		install("indexOf", realIndexOf);
		install("split", realSplit);
	}
	return probe;
}

// #2066: a send used to walk the whole document three times — the #1095
// sha256 (kept), a `charCodeAt` loop counting `\n` for `contentLineCount`,
// and a `.split(/\r\n|\r|\n/)` that materialized every line to read the last
// one. The last two folded into a single scan whose result rides on the
// `documentContentHashes` entry. These pin what must not move: the range on
// the wire, and the number of JS passes that produce it.
describe("#3601: when a send last changed a document's bytes", () => {
	// `lsp_navigation`'s rename refuses a touched file whose send changed at or
	// after its request: the server answered from the send before it. A re-send
	// of the same bytes (a read auto-touch, a cascade touch) must not look like
	// a change, or it falsely refuses; an evicted document must keep its stamp,
	// or it reads as never stamped.
	it("stamps a send that changes the bytes and keeps the stamp across a re-send of the same bytes", async () => {
		const state = createMockState({ syncKind: 1 });
		const clock = vi.spyOn(Date, "now");
		try {
			clock.mockReturnValue(1_000);
			await handleNotifyChange(state, TEST_FILE, "const a = 1;\n");
			clock.mockReturnValue(2_000);
			await handleNotifyChange(state, TEST_FILE, "const a = 1;\n");
			expect(state.documentContentHashes.get(TEST_KEY)?.changedAtMs).toBe(
				1_000,
			);
			clock.mockReturnValue(3_000);
			await handleNotifyChange(state, TEST_FILE, "const a = 2;\n");
			expect(state.documentContentHashes.get(TEST_KEY)?.changedAtMs).toBe(
				3_000,
			);
		} finally {
			clock.mockRestore();
		}
	});

	it("keeps the stamp of a document whose Incremental text is evicted", async () => {
		const state = createMockState({ syncKind: 2 });
		const paths = Array.from(
			{ length: MAX_INCREMENTAL_TEXT_RETAINED_ENTRIES + 1 },
			(_, index) => `/project/stamped-${index}.ts`,
		);
		const clock = vi.spyOn(Date, "now").mockReturnValue(5_000);
		try {
			for (const filePath of paths) {
				state.openDocuments.add(normalizeMapKey(filePath));
				await handleNotifyChange(state, filePath, "x\n");
			}
		} finally {
			clock.mockRestore();
		}
		const evicted = state.documentContentHashes.get(normalizeMapKey(paths[0]));
		expect(evicted?.text).toBeUndefined();
		expect(evicted?.changedAtMs).toBe(5_000);
	});
});

describe("#2066 one JS document pass per send", () => {
	interface RangeCase {
		name: string;
		previous: string;
		encoding: PositionEncoding;
		end: { line: number; character: number };
	}

	// Every case's expectation is the value the pre-fix `.split` produced for
	// the same input, so the table is a parity contract, not a re-derivation.
	const RANGE_CASES: RangeCase[] = [
		{
			name: "LF terminators",
			previous: "const x = 1;\nconst y = 1;",
			encoding: "utf-16",
			end: { line: 1, character: 12 },
		},
		{
			name: "CRLF terminators (one terminator, not two)",
			previous: "const x = 1;\r\nconst y = 1;",
			encoding: "utf-16",
			end: { line: 1, character: 12 },
		},
		{
			name: "lone-CR terminators",
			previous: "const x = 1;\rconst y = 1;",
			encoding: "utf-16",
			end: { line: 1, character: 12 },
		},
		{
			name: "mixed terminators ending in one",
			previous: "a\r\nb\rc\n",
			encoding: "utf-16",
			end: { line: 3, character: 0 },
		},
		{
			name: "a single unterminated line",
			previous: "const x = 1;",
			encoding: "utf-16",
			end: { line: 0, character: 12 },
		},
		{
			name: "an empty previous document",
			previous: "",
			encoding: "utf-16",
			end: { line: 0, character: 0 },
		},
		{
			name: "utf-8 encoding with a 2-byte glyph on the last line",
			previous: "a\nconst é = 1;",
			encoding: "utf-8",
			end: { line: 1, character: 13 },
		},
		{
			name: "utf-8 encoding with an astral glyph after a CRLF",
			previous: 'a\r\nx = "🙂";',
			encoding: "utf-8",
			end: { line: 1, character: 11 },
		},
		{
			name: "utf-32 encoding with an astral glyph after a lone CR",
			previous: 'a\rx = "🙂";',
			encoding: "utf-32",
			end: { line: 1, character: 8 },
		},
	];

	const NEXT_CONTENT = "replacement";

	/** The entry hand-seeded by a test double: text, no carried scan. */
	async function rangeFromSeededEntry(
		testCase: RangeCase,
	): Promise<unknown | undefined> {
		const state = createMockState({
			syncKind: 2,
			positionEncoding: testCase.encoding,
		});
		state.openDocuments.add(TEST_KEY);
		state.documentVersions.set(TEST_KEY, 0);
		state.documentContentHashes.set(TEST_KEY, {
			version: 0,
			hash: "irrelevant",
			text: testCase.previous,
		});
		await handleNotifyChange(state, TEST_FILE, NEXT_CONTENT);
		return lastDidChangeParams(state).contentChanges[0].range;
	}

	/** The entry a REAL previous send wrote, carrying its own scan. */
	async function rangeFromPreviousSend(
		testCase: RangeCase,
	): Promise<unknown | undefined> {
		const state = createMockState({
			syncKind: 2,
			positionEncoding: testCase.encoding,
		});
		// First call takes the not-yet-open fallback didOpen, which records the
		// content exactly as production's own first send does.
		await handleNotifyChange(state, TEST_FILE, testCase.previous);
		await handleNotifyChange(state, TEST_FILE, NEXT_CONTENT);
		return lastDidChangeParams(state).contentChanges[0].range;
	}

	for (const testCase of RANGE_CASES) {
		it(`sends the same range for ${testCase.name}, carried or recomputed`, async () => {
			const seeded = await rangeFromSeededEntry(testCase);
			expect(seeded).toEqual({
				start: { line: 0, character: 0 },
				end: testCase.end,
			});
			// An entry with text but no carried scan (any test double, and any
			// future writer that isn't `recordSentContent`) must resolve through
			// the SAME scanner, not a second convention that drifts from it.
			expect(await rangeFromPreviousSend(testCase)).toEqual(seeded);
		});
	}

	it("carries the last-line position only for as long as it carries the text", async () => {
		const state = createMockState({ syncKind: 2 });
		const paths = Array.from(
			{ length: MAX_INCREMENTAL_TEXT_RETAINED_ENTRIES + 1 },
			(_, index) => `/project/carried-${index}.ts`,
		);
		for (const filePath of paths) {
			state.openDocuments.add(normalizeMapKey(filePath));
			await handleNotifyChange(state, filePath, "a\r\nb\n");
		}

		const newest = state.documentContentHashes.get(
			normalizeMapKey(paths[paths.length - 1]),
		);
		expect(newest?.text).toBe("a\r\nb\n");
		expect(newest?.lastLine).toEqual({ index: 2, start: 5 });
		// The oldest path is one past the entry cap, so its text was stripped.
		// The position describes text that is gone — it must go with it, or the
		// next send for that path would compute a range against nothing.
		const evicted = state.documentContentHashes.get(normalizeMapKey(paths[0]));
		expect(evicted?.text).toBeUndefined();
		expect(evicted?.lastLine).toBeUndefined();
	});

	// Recurrence this guards: the pre-fix pair of full-document JS passes (a
	// newline loop plus a regex `.split` that built one substring per line).
	// A `\r`-free document now skips the per-character loop entirely (native
	// `indexOf`, round 2), so its `charCodeAt` visits are ~0 BY DESIGN; the
	// property that must hold for every document is "no split, no line array".
	// A document with a `\r` still takes the loop and must stay at one pass.
	async function probeSend(
		previous: string,
		next: string,
	): Promise<{ passes: number; probe: DocumentScanProbe }> {
		const state = createMockState({ syncKind: 2 });
		await handleNotifyChange(state, TEST_FILE, previous);
		const probe = await measureDocumentScans(1024, async () => {
			await handleNotifyChange(state, TEST_FILE, next);
		});
		return {
			passes: (probe.charCodeAtVisits + probe.splitReceiverChars) / next.length,
			probe,
		};
	}

	it("builds no split and no per-line array for an LF document, and does not walk it per character", async () => {
		const previous =
			"const value = 1; // padding for a realistic line\n".repeat(4000);
		const { passes, probe } = await probeSend(
			previous,
			`${previous}const tail = 2;\n`,
		);
		// Pre-fix: 2 JS passes (loop + split). The `indexOf` fast path: ~0.
		expect(passes).toBeLessThan(0.05);
		expect(probe.splitReceiverChars).toBe(0);
		expect(probe.maxSplitResultLength).toBeLessThanOrEqual(1);
		// #2066: exactly ONE native LF walk for the send — every `\n` once, then
		// the miss that ends it. A second line-count pass in the send doubles
		// this, whichever shape it takes.
		expect(probe.lfIndexOfCalls).toBe(
			`${previous}const tail = 2;\n`.split("\n").length,
		);
	});

	it("still walks a CRLF document exactly once, with no split and no line array", async () => {
		const previous =
			"const value = 1; // padding for a realistic line\r\n".repeat(4000);
		const { passes, probe } = await probeSend(
			previous,
			`${previous}const tail = 2;\r\n`,
		);
		// Positive control: the instrument really observes the per-character
		// loop when it runs. Without it the LF test's ~0 passes would also hold
		// for an instrument that observes nothing.
		expect(probe.charCodeAtVisits).toBeGreaterThanOrEqual(
			previous.length + "const tail = 2;\r\n".length,
		);
		expect(passes).toBeLessThan(1.5);
		expect(probe.splitReceiverChars).toBe(0);
		expect(probe.maxSplitResultLength).toBeLessThanOrEqual(1);
	});

	// The other two document-sized consumers of the same walk (#2066). Each
	// one used to answer by splitting the whole document, and each assertion
	// below fails on a second full pass: a line array shows up in
	// `splitReceiverChars`, a per-character walk in `charCodeAtVisits`, and a
	// second native LF pass doubles `lfIndexOfCalls`.
	const DOCUMENT = "const value = 1; // padding for a realistic line\n".repeat(
		4000,
	);
	const NEWLINES = DOCUMENT.split("\n").length - 1;

	it("checks the LSP sync bound in one LF walk, with no line array", async () => {
		const probe = await measureDocumentScans(1024, async () => {
			exceedsLspSyncLimits(DOCUMENT);
		});
		// Pre-fix: `content.split("\n").length` — one substring per line.
		expect(probe.splitReceiverChars).toBe(0);
		expect(probe.maxSplitResultLength).toBeLessThanOrEqual(1);
		expect(probe.charCodeAtVisits).toBe(0);
		// One pass reaches every `\n` and then misses once.
		expect(probe.lfIndexOfCalls).toBe(NEWLINES + 1);
	});

	it("checks the LSP sync bound on a CRLF document in one LF walk, with no per-character visit", async () => {
		// Review F1: the bound check used to ask `scanDocumentContent`, whose
		// `\r` branch walks the document per character to compute a `lastLine`
		// the bound check never reads. On any document holding a `\r` that made
		// the check 4.6x to 5.5x slower than the split it replaced (0.06 ->
		// 0.31 ms at 196 KB, 0.63 -> 2.91 ms at 1.92 MB).
		const CRLF_DOCUMENT =
			"const value = 1; // padding for a realistic line\r\n".repeat(4000);
		const probe = await measureDocumentScans(1024, async () => {
			exceedsLspSyncLimits(CRLF_DOCUMENT);
		});
		expect(probe.splitReceiverChars).toBe(0);
		expect(probe.maxSplitResultLength).toBeLessThanOrEqual(1);
		// No per-character visit, and one native LF pass that reaches every
		// `\n` and then misses once — the same shape the LF case pins.
		expect(probe.charCodeAtVisits).toBe(0);
		expect(probe.lfIndexOfCalls).toBe(CRLF_DOCUMENT.split("\n").length);
	});

	// #2066 round 3: AC2's "one pass total" for the bytes a send pushes. The
	// sync bound (`exceedsLspSyncLimits`, run by the post-write pipeline and by
	// the dispatch runner on the SAME string) already counted this document's
	// `\n`, and the send used to count them again. A JS string is immutable, so
	// an equal value proves equal bytes: the count of one spelling is the count
	// of every other spelling of those bytes. The second case is the fail-closed
	// direction — different bytes are always walked.
	it("sends the whole-document range whose last line the reused count describes", async () => {
		const state = createMockState({ syncKind: 2 });
		// The reuse path answers `lastLine` from `lastIndexOf` plus the reused
		// count, so it has to agree with the walk character for character: the
		// second change's range is built from the position the first send stored.
		const first = "alpha\nbeta\ngamma\n";
		const second = `${first}delta\n`;
		exceedsLspSyncLimits(first);
		await handleNotifyChange(state, TEST_FILE, first);
		await handleNotifyChange(state, TEST_FILE, second);
		const calls = vi.mocked(state.connection.sendNotification).mock.calls;
		const change = calls.filter(
			(call) => call[0] === "textDocument/didChange",
		)[0];
		const params = change[1] as {
			contentChanges: Array<{
				range?: {
					start: { line: number; character: number };
					end: { line: number; character: number };
				};
				text: string;
			}>;
		};
		// `alpha\nbeta\ngamma\n` is four addressable lines (line 3 is empty after
		// the trailing newline), and line 3 is 0 characters long.
		expect(params.contentChanges[0]?.range?.end).toEqual({
			line: 3,
			character: 0,
		});
	});

	it("counts a lone \\r as a terminator when the reused count came from the LF walk", async () => {
		const state = createMockState({ syncKind: 2 });
		// Mixed endings: three LSP terminators (\\r\\n, \\r, \\n) but only two `\\n`.
		// The reused count answers `lfNewlineCount`; where the last line STARTS is
		// still the terminator loop's answer, or the range ends inside the document.
		const mixed = "alpha\r\nbeta\rgamma\n";
		exceedsLspSyncLimits(mixed);
		await handleNotifyChange(state, TEST_FILE, mixed);
		await handleNotifyChange(state, TEST_FILE, `${mixed}delta\n`);
		const calls = vi.mocked(state.connection.sendNotification).mock.calls;
		const change = calls.filter(
			(call) => call[0] === "textDocument/didChange",
		)[0];
		const params = change[1] as {
			contentChanges: Array<{
				range?: {
					start: { line: number; character: number };
					end: { line: number; character: number };
				};
				text: string;
			}>;
		};
		expect(params.contentChanges[0]?.range?.end).toEqual({
			line: 3,
			character: 0,
		});
	});

	it("reuses the sync bound's LF walk for a send of the same bytes", async () => {
		const state = createMockState({ syncKind: 2 });
		await handleNotifyChange(state, TEST_FILE, DOCUMENT);
		const probe = await measureDocumentScans(1024, async () => {
			exceedsLspSyncLimits(DOCUMENT);
			await handleNotifyChange(state, TEST_FILE, DOCUMENT);
		});
		// Bound check: every `\n` once, then the miss that ends it. Send: none.
		expect(probe.lfIndexOfCalls).toBe(NEWLINES + 1);
		expect(probe.splitReceiverChars).toBe(0);
	});

	it("walks a send's own bytes when they differ from the ones the bound check counted", async () => {
		const state = createMockState({ syncKind: 2 });
		// Same length, one character apart: a count carried from the bound
		// check's document would be the OTHER document's answer.
		const edited = DOCUMENT.replace("value = 1", "value = 2");
		expect(edited).toHaveLength(DOCUMENT.length);
		await handleNotifyChange(state, TEST_FILE, DOCUMENT);
		const probe = await measureDocumentScans(1024, async () => {
			exceedsLspSyncLimits(DOCUMENT);
			await handleNotifyChange(state, TEST_FILE, edited);
		});
		// Two walks: the bound check's, then this send's own.
		expect(probe.lfIndexOfCalls).toBe(2 * (NEWLINES + 1));
	});

	it("reads one line without splitting the document", async () => {
		const probe = await measureDocumentScans(1024, async () => {
			lineTextAt(DOCUMENT, 3);
		});
		// Pre-fix: `content.split("\n")[line]` — the whole document's lines.
		expect(probe.splitReceiverChars).toBe(0);
		expect(probe.maxSplitResultLength).toBeLessThanOrEqual(1);
		// Line 3 costs three separators to reach it plus one to end it.
		expect(probe.lfIndexOfCalls).toBe(4);
	});

	it("counts the LF walk the instrument observes (positive control)", async () => {
		const content = "x\n".repeat(2000);
		const probe = await measureDocumentScans(1024, async () => {
			content.indexOf("\n");
		});
		// Without this, a probe that observed nothing would also read 0 for
		// both consumers above.
		expect(probe.lfIndexOfCalls).toBe(1);
	});
});

describe("#2066: the send binds to the fingerprint the caller already computed", () => {
	// The LSP service fingerprints every touch before it notifies
	// (`clients/lsp/index.ts` `touchFile` -> `hashContent`), and the send used to
	// walk the same bytes for the same sha256 a second time. A caller-supplied
	// digest is used as given, so a value the send could never produce proves the
	// walk did not happen.
	it("stores the caller's fingerprint instead of hashing the document again", async () => {
		const state = createMockState({ syncKind: 2 });
		await handleNotifyChange(
			state,
			TEST_FILE,
			"const x = 1;",
			"fingerprint-from-the-touch",
		);
		expect(state.documentContentHashes.get(TEST_KEY)?.hash).toBe(
			"fingerprint-from-the-touch",
		);
	});

	it("hashes for itself when the caller has no fingerprint", async () => {
		const state = createMockState({ syncKind: 2 });
		await handleNotifyChange(state, TEST_FILE, "const x = 1;");
		// Fail-closed direction: a caller that cannot state the fingerprint of
		// these bytes (a cascade read, a client double, `updateFile`) gets the
		// real #1095 digest, never a value borrowed from another send.
		expect(state.documentContentHashes.get(TEST_KEY)?.hash).toBe(
			hashDiagnosticContent("const x = 1;"),
		);
	});

	// Review F2: `recordSentContent` takes the digest at five sites, and the
	// fallback-open case above binds one. These four drive the other four
	// branches, each asserting the notification that proves which site ran. A
	// dropped argument at any of them leaves the send hashing the document again,
	// which only a benchmark would notice.
	function sentMethods(state: LSPClientState): string[] {
		return vi
			.mocked(state.connection.sendNotification)
			.mock.calls.map((call) => call[0]);
	}

	it("keeps the caller's fingerprint on the didChange of an already-open document", async () => {
		const state = createMockState({ syncKind: 2 });
		state.openDocuments.add(TEST_KEY);
		await handleNotifyChange(
			state,
			TEST_FILE,
			"const x = 1;",
			"fingerprint-from-the-did-change",
		);
		// The dominant send (#2066: 579 of 1 083 in the reporter's sample).
		expect(sentMethods(state)).toContain("textDocument/didChange");
		expect(sentMethods(state)).not.toContain("textDocument/didOpen");
		expect(state.documentContentHashes.get(TEST_KEY)?.hash).toBe(
			"fingerprint-from-the-did-change",
		);
	});

	it("keeps the caller's fingerprint when an open of a held document sends a didChange", async () => {
		const state = createMockState({ syncKind: 2 });
		state.openDocuments.add(TEST_KEY);
		await handleNotifyOpen(
			state,
			TEST_FILE,
			"const x = 1;",
			"typescript",
			false,
			false,
			false,
			undefined,
			"fingerprint-from-the-open-as-change",
		);
		expect(sentMethods(state)).toContain("textDocument/didChange");
		expect(state.documentContentHashes.get(TEST_KEY)?.hash).toBe(
			"fingerprint-from-the-open-as-change",
		);
	});

	it("keeps the caller's fingerprint on the main didOpen", async () => {
		const state = createMockState({ syncKind: 2 });
		await handleNotifyOpen(
			state,
			TEST_FILE,
			"const x = 1;",
			"typescript",
			false,
			false,
			false,
			undefined,
			"fingerprint-from-the-main-open",
		);
		expect(sentMethods(state)).toContain("textDocument/didOpen");
		expect(state.documentContentHashes.get(TEST_KEY)?.hash).toBe(
			"fingerprint-from-the-main-open",
		);
	});

	it("keeps the caller's fingerprint across an opengrep reopen-resync didOpen", async () => {
		// `opengrep` re-syncs by didClose + didOpen (`reopenOnResync`), a fifth
		// `recordSentContent` site with its own branch.
		const state = createMockState({ serverId: "opengrep" });
		state.openDocuments.add(TEST_KEY);
		await handleNotifyOpen(
			state,
			TEST_FILE,
			"const x = 1;",
			"plaintext",
			false,
			false,
			false,
			undefined,
			"fingerprint-from-the-reopen",
		);
		expect(sentMethods(state)).toContain("textDocument/didClose");
		expect(sentMethods(state)).toContain("textDocument/didOpen");
		expect(state.documentContentHashes.get(TEST_KEY)?.hash).toBe(
			"fingerprint-from-the-reopen",
		);
	});
});

describe("recordSentContent only mirrors a CONFIRMED send (#1669 review F7)", () => {
	it("does not update documentContentHashes when the didChange notification is swallowed as a stream error", async () => {
		const state = createMockState({ syncKind: 2 });
		state.openDocuments.add(TEST_KEY);
		state.documentVersions.set(TEST_KEY, 0);
		state.documentContentHashes.set(TEST_KEY, {
			version: 0,
			hash: "irrelevant",
			text: "const x = 1;",
		});
		// A stream error is SWALLOWED by `safeSendNotification` (connection
		// error handlers update state separately) — the caller sees a resolved
		// promise, not a rejection, so gating on a thrown error alone would be
		// insufficient.
		vi.mocked(state.connection.sendNotification).mockImplementationOnce(() =>
			Promise.reject(new Error("stream destroyed")),
		);

		await handleNotifyChange(state, TEST_FILE, "const x = 2;");

		// Pre-fix, `recordSentContent` ran unconditionally after the send
		// attempt: this would read `{ version: 1, text: "const x = 2;" }` even
		// though the server never actually received it — desyncing the
		// Incremental mirror from what the server has, with no self-heal.
		const recorded = state.documentContentHashes.get(TEST_KEY);
		expect(recorded?.version).toBe(0);
		expect(recorded?.text).toBe("const x = 1;");
	});

	it("does update documentContentHashes once the send genuinely succeeds", async () => {
		const state = createMockState({ syncKind: 2 });
		state.openDocuments.add(TEST_KEY);
		state.documentVersions.set(TEST_KEY, 0);
		state.documentContentHashes.set(TEST_KEY, {
			version: 0,
			hash: "irrelevant",
			text: "const x = 1;",
		});

		await handleNotifyChange(state, TEST_FILE, "const x = 2;");

		const recorded = state.documentContentHashes.get(TEST_KEY);
		expect(recorded?.version).toBe(1);
		expect(recorded?.text).toBe("const x = 2;");
	});
});

describe("workspace/diagnostic/refresh clears per-document pull state and re-pulls open docs (#1669 review F3)", () => {
	it("drops the same per-path state a resync's clearDiagnosticsForPath drops, and proactively re-pulls open documents under pull mode", async () => {
		const state = createMockState({
			workspaceDiagnosticsSupport: {
				advertised: true,
				mode: "pull",
				workspaceDiagnostics: false,
				diagnosticProviderKind: "documentDiagnosticProvider",
			},
		});
		state.openDocuments.add(TEST_KEY);
		state.openDocumentUris!.set(TEST_KEY, pathToFileURL(TEST_FILE).href);
		_evidenceStateForTests(state).pullResultIds.set(
			TEST_KEY,
			"stale-result-id",
		);
		_evidenceStateForTests(state).documentPullDiagnostics.set(TEST_KEY, [
			{
				message: "stale",
				severity: 1,
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
			} as any,
		]);
		_evidenceStateForTests(state).diagnosticBindings.set(TEST_KEY, {
			contentHash: "stale-hash",
		});
		_evidenceStateForTests(state).diagnosticsVersionsByPath.set(TEST_KEY, 5);

		vi.mocked(state.connection.sendRequest).mockResolvedValue({
			kind: "full",
			resultId: "fresh-result-id",
			items: [],
		});

		setupIncomingHandlers(state, {});
		const calls = vi.mocked(state.connection.onRequest).mock
			.calls as unknown as Array<[string, (...args: unknown[]) => unknown]>;
		const handler = calls.find(
			(c) => c[0] === "workspace/diagnostic/refresh",
		)?.[1];
		expect(handler).toBeDefined();

		await handler!();

		// #1104 basis dropped — same fields `clearDiagnosticsForPath` drops for
		// a normal resync. Pre-fix, only `workspacePullResultCache` (handled
		// separately, above) was cleared; these all stayed stale. Checked
		// BEFORE the deferred re-pull runs (it legitimately re-populates
		// `pullResultIds` with a fresh basis) — the clear itself is
		// synchronous, inside the handler's own execution, not behind
		// `setImmediate`.
		expect(state.evidence.pullResultIds.has(TEST_KEY)).toBe(false);
		expect(state.evidence.diagnosticBindings.has(TEST_KEY)).toBe(false);
		expect(state.evidence.diagnosticsVersionsByPath.has(TEST_KEY)).toBe(false);

		// #1669 review N2: the re-pull is deliberately deferred via
		// `setImmediate` (so the protocol reply is never delayed behind it) —
		// a microtask flush alone will NOT reach it; wait a real macrotask
		// tick to observe it.
		await new Promise((resolve) => setImmediate(resolve));

		// Proactively re-pulled: a textDocument/diagnostic request went out
		// for the open document instead of waiting on its next edit.
		const pullCall = vi
			.mocked(state.connection.sendRequest)
			.mock.calls.find((c) => c[0] === "textDocument/diagnostic");
		expect(
			pullCall,
			"textDocument/diagnostic was requested for the open doc",
		).toBeDefined();
	});

	// #6231: rust-analyzer 1.99.1 sends workspace/diagnostic/refresh after a
	// didChange only when the client declares workspace.diagnostics.refreshSupport
	// (4 refreshes with it, 1 without, measured 2026-12-17). The wire is the
	// process boundary: a real createLSPClient talks to an in-process server
	// that answers initialize and gates its refresh on the advertised flag.
	it("declares workspace.diagnostics.refreshSupport so a gated server's refresh reaches the handler and re-pulls", async () => {
		const root = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-refresh-wire-"),
		);
		const filePath = path.join(root, "app.ts");
		fs.writeFileSync(filePath, "const x = 1;\n");
		const toServer = new PassThrough();
		const toClient = new PassThrough();
		const child = Object.assign(new EventEmitter(), {
			pid: 0,
			killed: false,
			exitCode: null as number | null,
			signalCode: null,
			kill: () => true,
			unref: () => {},
		});
		const send = (message: Record<string, unknown>): void => {
			const body = JSON.stringify({ jsonrpc: "2.0", ...message });
			toClient.write(
				`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
			);
		};
		type WireMessage = {
			id?: number | string;
			method?: string;
			params?: {
				capabilities?: {
					workspace?: { diagnostics?: { refreshSupport?: boolean } };
				};
				previousResultId?: string;
			};
			result?: unknown;
		};
		const initializeCapabilities: {
			workspace?: { diagnostics?: { refreshSupport?: boolean } };
		} = {};
		const pulls: Array<{ previousResultId?: string }> = [];
		let refreshReply: WireMessage | undefined;
		const REFRESH_ID = 9001;
		let pending = Buffer.alloc(0);
		toServer.on("data", (chunk: Buffer) => {
			pending = Buffer.concat([pending, chunk]);
			for (;;) {
				const headerEnd = pending.indexOf("\r\n\r\n");
				if (headerEnd < 0) return;
				const length = Number(
					/Content-Length: (\d+)/i.exec(
						pending.subarray(0, headerEnd).toString(),
					)?.[1],
				);
				const bodyStart = headerEnd + 4;
				if (pending.length < bodyStart + length) return;
				const message = JSON.parse(
					pending.subarray(bodyStart, bodyStart + length).toString(),
				) as WireMessage;
				pending = pending.subarray(bodyStart + length);
				if (message.id === REFRESH_ID && message.method === undefined) {
					refreshReply = message;
					continue;
				}
				if (message.method === "initialize") {
					Object.assign(
						initializeCapabilities,
						message.params?.capabilities ?? {},
					);
					send({
						id: message.id,
						result: {
							capabilities: {
								textDocumentSync: 1,
								diagnosticProvider: { document: true },
							},
						},
					});
				} else if (message.method === "textDocument/diagnostic") {
					const index = pulls.length;
					pulls.push({
						...(message.params?.previousResultId !== undefined && {
							previousResultId: message.params.previousResultId,
						}),
					});
					send({
						id: message.id,
						result: {
							kind: "full",
							resultId: index === 0 ? "stale-result-id" : "fresh-result-id",
							items: [],
						},
					});
				} else if (message.id !== undefined) {
					send({ id: message.id, result: null });
				}
			}
		});
		const client = await createLSPClient({
			serverId: "typescript",
			process: {
				process: child as never,
				stdin: toServer,
				stdout: toClient,
				stderr: new PassThrough(),
				pid: 0,
				command: "in-process",
				args: [],
			},
			root,
		});
		onTestFinished(() => {
			child.exitCode = 0;
			child.emit("exit", 0, null);
			toClient.end();
			child.emit("close", 0, null);
			fs.rmSync(root, { recursive: true, force: true });
		});
		await client.notify.open(filePath, "const x = 1;\n", "typescript");
		await client.waitForDiagnostics(filePath, 1000);
		expect(
			pulls,
			"the open document was pulled once before the refresh",
		).toHaveLength(1);
		expect(
			initializeCapabilities.workspace?.diagnostics?.refreshSupport,
			"the initialize request declares workspace.diagnostics.refreshSupport",
		).toBe(true);

		let refreshSent = false;
		if (
			initializeCapabilities.workspace?.diagnostics?.refreshSupport === true
		) {
			refreshSent = true;
			send({ id: REFRESH_ID, method: "workspace/diagnostic/refresh" });
		}
		expect(
			refreshSent,
			"a server gated on refreshSupport sends workspace/diagnostic/refresh",
		).toBe(true);
		await waitFor(
			() => refreshReply,
			(reply) => reply !== undefined,
		);
		expect(refreshReply?.result).toBeNull();
		await waitFor(
			() => pulls,
			(seen) => seen.length >= 2,
		);
		expect(
			pulls[1].previousResultId,
			"the refresh cleared the stale pull basis before re-pulling",
		).toBeUndefined();
	});
	it("does not re-pull under push-only mode (a pull request there would just be refused)", async () => {
		const state = createMockState(); // default workspaceDiagnosticsSupport.mode = "push-only"
		state.openDocuments.add(TEST_KEY);
		state.openDocumentUris!.set(TEST_KEY, pathToFileURL(TEST_FILE).href);
		_evidenceStateForTests(state).pullResultIds.set(
			TEST_KEY,
			"stale-result-id",
		);

		setupIncomingHandlers(state, {});
		const calls = vi.mocked(state.connection.onRequest).mock
			.calls as unknown as Array<[string, (...args: unknown[]) => unknown]>;
		const handler = calls.find(
			(c) => c[0] === "workspace/diagnostic/refresh",
		)?.[1];

		await handler!();
		await Promise.resolve();

		expect(state.evidence.pullResultIds.has(TEST_KEY)).toBe(false);
		const pullCall = vi
			.mocked(state.connection.sendRequest)
			.mock.calls.find((c) => c[0] === "textDocument/diagnostic");
		expect(pullCall).toBeUndefined();
	});
});

describe("clientRequestWorkspaceDiagnostics: unchanged report with no cached basis (#1669 review F4)", () => {
	it("falls back to a per-file pull instead of silently dropping the file as clean", async () => {
		const state = createMockState({
			workspaceDiagnosticsSupport: {
				advertised: true,
				mode: "pull",
				workspaceDiagnostics: true,
				diagnosticProviderKind: "documentDiagnosticProvider",
			},
		});
		// No workspacePullResultCache entry — simulates right after a refresh
		// cleared it, then a sweep's `workspace/diagnostic` pull runs before
		// this file has a fresh basis again.
		vi.mocked(state.connection.sendRequest).mockImplementation(
			async (method: unknown) => {
				if (method === "workspace/diagnostic") {
					return {
						items: [
							{
								uri: pathToFileURL(TEST_FILE).href,
								kind: "unchanged",
								resultId: "r2",
							},
						],
					};
				}
				if (method === "textDocument/diagnostic") {
					return {
						kind: "full",
						resultId: "r3",
						items: [
							{
								message: "fresh finding",
								severity: 1,
								range: {
									start: { line: 0, character: 0 },
									end: { line: 0, character: 1 },
								},
							},
						],
					};
				}
				return undefined;
			},
		);

		const out = await clientRequestWorkspaceDiagnostics(state, 5000);

		expect(
			out,
			"workspace/diagnostic pull must not fail outright",
		).toBeDefined();
		const entry = out!.find((r) => normalizeMapKey(r.filePath) === TEST_KEY);
		// Pre-fix, `continue` on a missing `prior` basis dropped this file from
		// `out` entirely — indistinguishable from a genuinely clean file to
		// every caller (`runWorkspaceDiagnosticsSwept`'s doc comment: "a file
		// absent from the result is clean").
		expect(entry, "file must not silently drop out as clean").toBeDefined();
		expect(entry!.diagnostics).toHaveLength(1);
		const fallbackPullCall = vi
			.mocked(state.connection.sendRequest)
			.mock.calls.find((c) => c[0] === "textDocument/diagnostic");
		expect(fallbackPullCall, "fell back to a real per-file pull").toBeDefined();
	});

	it("stays absent when the fallback pull is genuinely clean", async () => {
		const state = createMockState({
			workspaceDiagnosticsSupport: {
				advertised: true,
				mode: "pull",
				workspaceDiagnostics: true,
				diagnosticProviderKind: "documentDiagnosticProvider",
			},
		});
		vi.mocked(state.connection.sendRequest).mockImplementation(
			async (method: unknown) => {
				if (method === "workspace/diagnostic") {
					return {
						items: [
							{
								uri: pathToFileURL(TEST_FILE).href,
								kind: "unchanged",
								resultId: "r2",
							},
						],
					};
				}
				if (method === "textDocument/diagnostic") {
					return { kind: "full", resultId: "r3", items: [] };
				}
				return undefined;
			},
		);

		const out = await clientRequestWorkspaceDiagnostics(state, 5000);

		expect(out).toBeDefined();
		expect(
			out!.find((r) => normalizeMapKey(r.filePath) === TEST_KEY),
		).toBeUndefined();
	});
});

describe("clientRequestWorkspaceDiagnostics unchanged-fallback shares ONE deadline (#1669 review N1)", () => {
	it("does not grant the full call budget to a SECOND file's fallback pull once the first has already exhausted it", async () => {
		const state = createMockState({
			workspaceDiagnosticsSupport: {
				advertised: true,
				mode: "pull",
				workspaceDiagnostics: true,
				diagnosticProviderKind: "documentDiagnosticProvider",
			},
		});
		const file1 = "/project/file1.ts";
		const file2 = "/project/file2.ts";
		const uri1 = pathToFileURL(file1).href;
		const uri2 = pathToFileURL(file2).href;

		// A controllable clock: Date.now() reads `baseTime + elapsedOffset`.
		// `elapsedOffset` only moves when the test explicitly bumps it (inside
		// file1's mocked response, below) — deterministic regardless of how
		// many incidental Date.now() calls happen around it.
		const baseTime = 1_700_000_000_000;
		let elapsedOffset = 0;
		const dateNowSpy = vi
			.spyOn(Date, "now")
			.mockImplementation(() => baseTime + elapsedOffset);

		vi.mocked(state.connection.sendRequest).mockImplementation(
			async (method: unknown, params?: unknown) => {
				if (method === "workspace/diagnostic") {
					return {
						items: [
							{ uri: uri1, kind: "unchanged", resultId: "r1" },
							{ uri: uri2, kind: "unchanged", resultId: "r2" },
						],
					};
				}
				if (method === "textDocument/diagnostic") {
					const uri = (params as { textDocument?: { uri?: string } })
						?.textDocument?.uri;
					if (uri === uri1) {
						// Pre-fix, file2 would still get the FULL 100ms budget next —
						// budgets were re-granted per file, never shared. Blow the
						// whole shared budget here to prove the fix shares it.
						elapsedOffset = 10_000;
						return { kind: "full", resultId: "r1b", items: [] };
					}
					// file2 must never reach here once the shared deadline is fixed.
					return { kind: "full", resultId: "r2b", items: [] };
				}
				return undefined;
			},
		);

		try {
			const out = await clientRequestWorkspaceDiagnostics(state, 100);

			expect(out).toBeDefined();
			const pullCalls = vi
				.mocked(state.connection.sendRequest)
				.mock.calls.filter((c) => c[0] === "textDocument/diagnostic");
			// Pre-fix: 2 calls, each granted the full 100ms budget serially.
			// Post-fix: only file1's call — file2 bails once the SHARED deadline
			// (exhausted by file1) leaves it nothing to spend.
			expect(pullCalls).toHaveLength(1);
			expect(
				(pullCalls[0][1] as { textDocument?: { uri?: string } })?.textDocument
					?.uri,
			).toBe(uri1);
			// file2 must not silently read as clean either — it was never asked.
			expect(
				out!.find(
					(r) => normalizeMapKey(r.filePath) === normalizeMapKey(file2),
				),
			).toBeUndefined();
		} finally {
			dateNowSpy.mockRestore();
		}
	});
});

describe("workspace/diagnostic/refresh caps simultaneous re-pulls (#1669 review N2)", () => {
	it("never runs more than the configured cap of textDocument/diagnostic requests at once", async () => {
		const state = createMockState({
			workspaceDiagnosticsSupport: {
				advertised: true,
				mode: "pull",
				workspaceDiagnostics: false,
				diagnosticProviderKind: "documentDiagnosticProvider",
			},
		});
		const DOC_COUNT = 12;
		for (let i = 0; i < DOC_COUNT; i++) {
			const filePath = `/project/concurrency-file-${i}.ts`;
			const key = normalizeMapKey(filePath);
			state.openDocuments.add(key);
			state.openDocumentUris!.set(key, pathToFileURL(filePath).href);
		}

		let inFlight = 0;
		let maxInFlight = 0;
		vi.mocked(state.connection.sendRequest).mockImplementation(
			async (method: unknown) => {
				if (method === "textDocument/diagnostic") {
					inFlight++;
					maxInFlight = Math.max(maxInFlight, inFlight);
					await new Promise<void>((resolve) => setImmediate(resolve));
					inFlight--;
					return { kind: "full", resultId: "r", items: [] };
				}
				return undefined;
			},
		);

		setupIncomingHandlers(state, {});
		const calls = vi.mocked(state.connection.onRequest).mock
			.calls as unknown as Array<[string, (...args: unknown[]) => unknown]>;
		const handler = calls.find(
			(c) => c[0] === "workspace/diagnostic/refresh",
		)?.[1];
		const reply = await handler!();
		// #1669 review N2: the reply must not wait on the re-pulls at all.
		expect(reply).toBeNull();

		// Drain the worker pool fully before asserting.
		for (let i = 0; i < DOC_COUNT + 4; i++) {
			await new Promise((resolve) => setImmediate(resolve));
		}

		expect(inFlight, "worker pool must have fully drained").toBe(0);
		const pullCalls = vi
			.mocked(state.connection.sendRequest)
			.mock.calls.filter((c) => c[0] === "textDocument/diagnostic");
		expect(pullCalls).toHaveLength(DOC_COUNT);
		// Pre-fix: `void clientRequestPullDiagnostics` per doc with no cap at
		// all fired essentially all of them at once — maxInFlight would read
		// DOC_COUNT (12). Post-fix it must stay at the small fixed cap.
		expect(maxInFlight).toBeLessThan(DOC_COUNT);
		expect(maxInFlight).toBeLessThanOrEqual(4);
	});
});

describe("workspace/diagnostic/refresh coalesces a burst into one trailing rerun (#1669 review R1)", () => {
	it("a burst of N refreshes costs at most 2 passes over open documents and never exceeds the concurrency cap", async () => {
		const state = createMockState({
			workspaceDiagnosticsSupport: {
				advertised: true,
				mode: "pull",
				workspaceDiagnostics: false,
				diagnosticProviderKind: "documentDiagnosticProvider",
			},
		});
		const DOC_COUNT = 50;
		for (let i = 0; i < DOC_COUNT; i++) {
			const filePath = `/project/burst-file-${i}.ts`;
			const key = normalizeMapKey(filePath);
			state.openDocuments.add(key);
			state.openDocumentUris!.set(key, pathToFileURL(filePath).href);
		}

		let inFlight = 0;
		let maxInFlight = 0;
		vi.mocked(state.connection.sendRequest).mockImplementation(
			async (method: unknown) => {
				if (method === "textDocument/diagnostic") {
					inFlight++;
					maxInFlight = Math.max(maxInFlight, inFlight);
					await new Promise<void>((resolve) => setImmediate(resolve));
					inFlight--;
					return { kind: "full", resultId: "r", items: [] };
				}
				return undefined;
			},
		);

		setupIncomingHandlers(state, {});
		const calls = vi.mocked(state.connection.onRequest).mock
			.calls as unknown as Array<[string, (...args: unknown[]) => unknown]>;
		const handler = calls.find(
			(c) => c[0] === "workspace/diagnostic/refresh",
		)?.[1];
		expect(handler).toBeDefined();

		// The real trigger the review names: a watch-mode rebuild or a `git
		// checkout` can fire many `workspace/diagnostic/refresh` requests back
		// to back. Fire a burst of 20 essentially synchronously — no await
		// between them — mirroring how a real jsonrpc connection would
		// deliver a rapid-fire sequence of independent requests.
		const BURST_SIZE = 20;
		const replies: unknown[] = [];
		for (let i = 0; i < BURST_SIZE; i++) {
			replies.push(await handler!());
		}
		// Every refresh in the burst still gets its OWN protocol reply — the
		// coalescing only applies to the background re-pull pool, never to
		// spec compliance.
		expect(replies).toHaveLength(BURST_SIZE);
		expect(replies.every((r) => r === null)).toBe(true);

		// Drain fully: at most 2 pool passes x (DOC_COUNT / cap) batches, plus
		// slack.
		for (let i = 0; i < DOC_COUNT * 2 + 8; i++) {
			await new Promise((resolve) => setImmediate(resolve));
		}

		expect(inFlight, "worker pool must have fully drained").toBe(0);
		const pullCalls = vi
			.mocked(state.connection.sendRequest)
			.mock.calls.filter((c) => c[0] === "textDocument/diagnostic");
		// Pre-fix: one independent pool per refresh — 20 refreshes x 50 docs =
		// 1000 pulls (20x redundant) and peak concurrency 20 x 4 = 80. Post-fix:
		// at most ONE trailing rerun coalesces the whole burst, so at most 2
		// passes over the open-document set, and the cap is never exceeded
		// regardless of how many refreshes arrived.
		expect(pullCalls.length).toBeLessThanOrEqual(2 * DOC_COUNT);
		expect(maxInFlight).toBeLessThanOrEqual(4);
	});

	// #1669 review R1b: the "at most 2 passes" assertion above cannot tell a
	// working rerun apart from a BROKEN one that silently drops it — 1 pass
	// (no rerun at all) also satisfies "<= 2". This test gates the mid-burst
	// refreshes on a REAL in-flight pull (never a timer/tick proxy for one)
	// and asserts the EXACT pull count a genuine single trailing rerun
	// produces: 1 initial pass + 10 mid-pool refreshes coalesced into exactly
	// 1 rerun pass, over 20 open documents, is exactly 40 pulls — never 20
	// (rerun dropped) and never more than 40 (rerun fired per refresh).
	it("a refresh arriving while a REAL pull is in flight produces exactly one rerun pass, not zero and not one per refresh", async () => {
		const state = createMockState({
			workspaceDiagnosticsSupport: {
				advertised: true,
				mode: "pull",
				workspaceDiagnostics: false,
				diagnosticProviderKind: "documentDiagnosticProvider",
			},
		});
		const DOC_COUNT = 20;
		for (let i = 0; i < DOC_COUNT; i++) {
			const filePath = `/project/r1b-file-${i}.ts`;
			const key = normalizeMapKey(filePath);
			state.openDocuments.add(key);
			state.openDocumentUris!.set(key, pathToFileURL(filePath).href);
		}

		// Every "textDocument/diagnostic" pull hangs until THIS test releases
		// it explicitly — the gate is a real outstanding request, not a timer.
		let inFlight = 0;
		const pendingReleases: Array<() => void> = [];
		vi.mocked(state.connection.sendRequest).mockImplementation(
			async (method: unknown) => {
				if (method === "textDocument/diagnostic") {
					inFlight++;
					await new Promise<void>((resolve) => {
						pendingReleases.push(() => {
							inFlight--;
							resolve();
						});
					});
					return { kind: "full", resultId: "r", items: [] };
				}
				return undefined;
			},
		);

		setupIncomingHandlers(state, {});
		const calls = vi.mocked(state.connection.onRequest).mock
			.calls as unknown as Array<[string, (...args: unknown[]) => unknown]>;
		const handler = calls.find(
			(c) => c[0] === "workspace/diagnostic/refresh",
		)?.[1];
		expect(handler).toBeDefined();

		// Initial refresh — starts the pool on the next tick.
		expect(await handler!()).toBeNull();
		// Let the pool's setImmediate fire and reach its first real pulls.
		await new Promise((resolve) => setImmediate(resolve));
		// Gate on a REAL in-flight pull: wait until at least one is genuinely
		// outstanding before firing the mid-pool refreshes.
		for (let i = 0; i < 50 && pendingReleases.length === 0; i++) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		expect(
			pendingReleases.length,
			"a real textDocument/diagnostic pull must be in flight before the mid-pool burst",
		).toBeGreaterThan(0);

		// 10 refreshes arrive WHILE the first pass's pulls are genuinely
		// unresolved — every one of them must coalesce into a SINGLE trailing
		// rerun, not zero (dropped) and not ten (uncapped).
		for (let i = 0; i < 10; i++) {
			expect(await handler!()).toBeNull();
		}

		// Drain: release every in-flight/queued pull as it appears, across
		// both the first pass and the one rerun pass, until nothing is left.
		for (let tick = 0; tick < DOC_COUNT * 4 + 20; tick++) {
			if (pendingReleases.length === 0 && inFlight === 0) break;
			const toRelease = pendingReleases.splice(0, pendingReleases.length);
			for (const release of toRelease) release();
			await new Promise((resolve) => setImmediate(resolve));
		}

		expect(inFlight, "worker pool must have fully drained").toBe(0);
		const pullCalls = vi
			.mocked(state.connection.sendRequest)
			.mock.calls.filter((c) => c[0] === "textDocument/diagnostic");
		// Exactly 2 passes over 20 open documents. A dropped-rerun mutant
		// (refreshRepullRerunRequested forced to `false`) produces 20 here —
		// still "<= 40", but wrong; this assertion is exact, not a ceiling.
		expect(pullCalls.length).toBe(2 * DOC_COUNT);
	});
});

describe("workspace/diagnostic/refresh reaches an unregistered cwd's on-disk cache (#1669 review N3)", () => {
	it("clears the persisted cache at state.root even when no sweep has registered that cwd in this process yet", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-refresh-n3-"));
		try {
			// Simulate a PRIOR session's sweep: real entries on disk, written
			// directly (bypassing `createWorkspaceDiagnosticsCacheContext`, so
			// `root` is NOT in this process's `_registeredCwds` — a virgin cwd
			// from `clearAllWorkspaceDiagnosticsCaches`'s point of view, exactly
			// the "refresh arrives before any sweep this process" scenario).
			const filePath = path.join(root, "stale.ts");
			const {
				saveWorkspaceDiagnosticsCache,
				WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			} = await import("../../../clients/lsp/workspace-diagnostics-cache.js");
			saveWorkspaceDiagnosticsCache(root, {
				version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
				entries: {
					[normalizeMapKey(filePath)]: {
						diagnostics: [{ message: "stale", serverId: "typescript" } as any],
						count: 1,
						mtimeMs: 1,
						scannedAt: Date.now(),
						scopeKey: "all|",
					},
				},
			});
			expect(
				Object.keys(loadWorkspaceDiagnosticsCache(root)?.entries ?? {}),
			).toHaveLength(1);

			// The refresh fires for a client whose `state.root` IS this project's
			// cwd (the common single-root case) — `clearAllWorkspaceDiagnosticsCaches`
			// alone (registry-only) would clear nothing here.
			const state = createMockState({ root });
			setupIncomingHandlers(state, {});
			const calls = vi.mocked(state.connection.onRequest).mock
				.calls as unknown as Array<[string, (...args: unknown[]) => unknown]>;
			const handler = calls.find(
				(c) => c[0] === "workspace/diagnostic/refresh",
			)?.[1];
			await handler!();

			// Pre-fix: still 1 stale entry — nothing ever reached this cwd's file.
			expect(
				Object.keys(loadWorkspaceDiagnosticsCache(root)?.entries ?? {}),
			).toHaveLength(0);

			// A LATER sweep for this cwd (its first `createWorkspaceDiagnosticsCacheContext`
			// call in this process) must not resurrect the stale entry either.
			const ctx = createWorkspaceDiagnosticsCacheContext(root);
			expect(ctx.lookup(filePath, "all|")).toBeUndefined();
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("workspace/diagnostic/refresh reaches a never-swept monorepo cache (#1707)", () => {
	it("clears the sweep-root cache when the client root is a nested member", async () => {
		const workspaceRoot = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-refresh-1707-"),
		);
		const memberRoot = path.join(workspaceRoot, "packages", "member");
		fs.mkdirSync(memberRoot, { recursive: true });
		try {
			const filePath = path.join(
				workspaceRoot,
				"packages",
				"member",
				"stale.ts",
			);
			const {
				saveWorkspaceDiagnosticsCache,
				WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			} = await import("../../../clients/lsp/workspace-diagnostics-cache.js");
			saveWorkspaceDiagnosticsCache(workspaceRoot, {
				version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
				entries: {
					[normalizeMapKey(filePath)]: {
						diagnostics: [{ message: "stale" } as any],
						count: 1,
						mtimeMs: 1,
						scannedAt: Date.now(),
						scopeKey: "all|",
					},
				},
			});

			const state = createMockState({ root: memberRoot });
			setupIncomingHandlers(state, {});
			const calls = vi.mocked(state.connection.onRequest).mock
				.calls as unknown as Array<[string, (...args: unknown[]) => unknown]>;
			const handler = calls.find(
				(c) => c[0] === "workspace/diagnostic/refresh",
			)?.[1];
			await handler!();

			expect(
				Object.keys(
					loadWorkspaceDiagnosticsCache(workspaceRoot)?.entries ?? {},
				),
			).toHaveLength(0);
		} finally {
			fs.rmSync(workspaceRoot, { recursive: true, force: true });
		}
	});
});

describe("createWorkspaceDiagnosticsCacheContext.lookup() honors a mid-sweep clear (#1669 review N4)", () => {
	it("stops serving pre-refresh entries for the REST of an in-flight sweep, not only at persist() time", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-refresh-n4-"));
		try {
			const { clearWorkspaceDiagnosticsCache } =
				await import("../../../clients/lsp/workspace-diagnostics-cache.js");
			const filePath = path.join(root, "a.ts");
			fs.writeFileSync(filePath, "const a = 1;\n");
			const mtimeMs = fs.statSync(filePath).mtimeMs;

			// A sweep starts and records+persists a fresh entry for `a.ts`.
			const ctx = createWorkspaceDiagnosticsCacheContext(root);
			ctx.record(
				filePath,
				"all|",
				[{ message: "pre-refresh" } as any],
				mtimeMs,
			);
			ctx.persist();
			// This SAME sweep's `entries` map still holds `a.ts` in memory — the
			// next lookup would normally hit it (isEntryFresh only checks mtime,
			// unchanged here).
			expect(ctx.lookup(filePath, "all|")).toBeDefined();

			// Mid-sweep, a refresh clears this cwd (e.g. from a concurrent LSP
			// client's `workspace/diagnostic/refresh` handler for the SAME
			// project).
			clearWorkspaceDiagnosticsCache(root);

			// Pre-fix: `lookup()` had no epoch check at all — this sweep kept
			// serving its own now-disowned in-memory copy for the rest of its
			// run, even though the epoch would already have blocked its
			// `persist()`. Post-fix: `lookup()` itself goes dark the instant the
			// epoch moves.
			expect(ctx.lookup(filePath, "all|")).toBeUndefined();
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

// #1669 review F5: every other test in this file drives `handleNotifyChange`
// against a HAND-BUILT `LSPClientState` with `syncKind` set directly by the
// test — none of them exercise the real seam that sets it in production,
// `state.syncKind = negotiateSyncKind(initResult.capabilities)` inside
// `createLSPClient`. This suite spawns the real fake LSP server fixture
// (same pattern as tests/clients/lsp/integration.test.ts) so the sync kind
// is negotiated from an ACTUAL `initialize` response, and asserts on the
// real wire shape of the resulting `didChange` — proof the negotiation seam
// itself, not just `buildContentChanges` in isolation, drives production.
describe("negotiateSyncKind through the real createLSPClient init path (#1669 review F5)", () => {
	it("a server advertising Incremental sync gets a ranged didChange on the wire", async () => {
		const proc = await spawnFakeLspServer({
			cwd: process.cwd(),
			env: {
				...process.env,
				FAKE_LSP_SYNC_KIND: "2", // Incremental
				FAKE_LSP_ECHO_DID_CHANGE: "1",
				FAKE_LSP_REFRESH_ON_OPEN: "1",
				FAKE_LSP_WORKSPACE_DIAGNOSTICS: "1",
				FAKE_LSP_WORKSPACE_DIAGNOSTIC_DELAY_MS: "400",
			},
		});
		const client = await createLSPClient({
			serverId: "fake-incremental",
			process: proc,
			root: process.cwd(),
		});
		try {
			const received: Array<{
				contentChanges: Array<{ range?: unknown; text: string }>;
			}> = [];
			client.connection.onNotification(
				"$/test/didChangeReceived",
				(params: {
					contentChanges: Array<{ range?: unknown; text: string }>;
				}) => {
					received.push(params);
				},
			);

			const filePath = path.join(os.tmpdir(), "pi-lens-sync-kind-real-init.ts");
			await client.notify.open(filePath, "const x = 1;\n", "typescript");
			await client.notify.change(filePath, "const x = 1;\nconst y = 2;\n");

			await vi.waitFor(() => {
				expect(received.length).toBeGreaterThan(0);
			});
			const [change] = received[0].contentChanges;
			// The real negotiation from the server's actual `initialize` response
			// drove a RANGED edit — not the whole-document `{ text }` shape a
			// Full-sync (or unwired) client would send.
			expect(change.range).toBeDefined();
			expect(change.text).toBe("const x = 1;\nconst y = 2;\n");
			// #6322: the real server sent workspace/diagnostic/refresh and the
			// re-pull's outbound outcome reached the connection's wire counters.
			await waitFor(
				() => wireSummaryFor(client.connection).methods,
				(methods) =>
					(methods["workspace/diagnostic/refresh"]?.[
						"inbound.request.handled"
					] ?? 0) >= 1 &&
					(methods["textDocument/diagnostic"]?.["outbound.request.answered"] ??
						0) >= 1,
				{ timeoutMs: 5000 },
			);
			// #6322 F1: a pull that times out records timed-out on the inner
			// request promise, then transitions when the late answer arrives.
			await client.requestWorkspaceDiagnostics(100);
			const timedOut = wireSummaryFor(client.connection).methods[
				"workspace/diagnostic"
			];
			expect(timedOut?.["outbound.request.timed-out"]).toBe(1);
			expect(
				timedOut?.["outbound.request.late-answer-discarded"],
			).toBeUndefined();
			await waitFor(
				() =>
					wireSummaryFor(client.connection).methods["workspace/diagnostic"] ??
					{},
				(methods) =>
					(methods["outbound.request.late-answer-discarded"] ?? 0) >= 1,
				{ timeoutMs: 5000 },
			);
			expect(
				wireSummaryFor(client.connection).methods["workspace/diagnostic"]?.[
					"outbound.request.timed-out"
				],
			).toBeUndefined();
			await client.shutdown();
			const summaryRecords = getRecentLoggedPhases(5).filter(
				(record) =>
					record.phase === "lsp_wire_summary" &&
					(record.metadata as { serverId?: string } | undefined)?.serverId ===
						"fake-incremental",
			);
			expect(summaryRecords).toHaveLength(1);
		} finally {
			await client.shutdown().catch(() => {});
			await killProcessTree(proc.process, proc.pid).catch(() => {});
		}
	}, 15_000);

	it("a server advertising Full sync (the fixture's default) gets a whole-document didChange", async () => {
		const proc = await spawnFakeLspServer({
			cwd: process.cwd(),
			env: { ...process.env, FAKE_LSP_ECHO_DID_CHANGE: "1" },
		});
		const client = await createLSPClient({
			serverId: "fake-full",
			process: proc,
			root: process.cwd(),
		});
		try {
			const received: Array<{
				contentChanges: Array<{ range?: unknown; text: string }>;
			}> = [];
			client.connection.onNotification(
				"$/test/didChangeReceived",
				(params: {
					contentChanges: Array<{ range?: unknown; text: string }>;
				}) => {
					received.push(params);
				},
			);

			const filePath = path.join(
				os.tmpdir(),
				"pi-lens-sync-kind-real-init-full.ts",
			);
			await client.notify.open(filePath, "const x = 1;\n", "typescript");
			await client.notify.change(filePath, "const x = 1;\nconst y = 2;\n");

			await vi.waitFor(() => {
				expect(received.length).toBeGreaterThan(0);
			});
			const [change] = received[0].contentChanges;
			expect(change.range).toBeUndefined();
			expect(change.text).toBe("const x = 1;\nconst y = 2;\n");

			// #3601: the client reports what it last SENT for an open document
			// (a Full-sync client retains no text, only the fingerprint), which
			// is what `lsp_navigation`'s rename binds a touched file to. A path it
			// never opened, and one it has closed, report nothing.
			// #3827: `openedAtMs` is the first send's instant and survives the
			// change that moved `changedAtMs` (the open and the change are the
			// two sends above), so a caller can tell a first open from a change.
			expect(client.getSentContent?.(filePath)).toEqual({
				hash: hashDiagnosticContent("const x = 1;\nconst y = 2;\n"),
				sentAtMs: expect.any(Number),
				changedAtMs: expect.any(Number),
				openedAtMs: expect.any(Number),
				// #3827 verify r2: the open's bytes, which the change moved past.
				openedHash: hashDiagnosticContent("const x = 1;\n"),
				clientStartedAtMs: expect.any(Number),
			});
			const sent = client.getSentContent?.(filePath);
			expect(sent?.openedAtMs).toBeLessThanOrEqual(sent?.changedAtMs ?? 0);
			// #3827 r2: the client's own start precedes every send it made.
			expect(sent?.clientStartedAtMs).toBeLessThanOrEqual(
				sent?.openedAtMs ?? 0,
			);
			expect(
				client.getSentContent?.(path.join(os.tmpdir(), "never-opened.ts")),
			).toBeUndefined();
			await client.closeDocument(filePath);
			expect(client.getSentContent?.(filePath)).toBeUndefined();
		} finally {
			await client.shutdown().catch(() => {});
			await killProcessTree(proc.process, proc.pid).catch(() => {});
		}
	}, 15_000);
});

describe("#2065 fix round 1 F1: a crashed client deregisters from activeLspClients", () => {
	it("stops counting a client's retained text once its process is killed, without a graceful shutdown() call", async () => {
		const before = getLspDocumentTextRetentionSnapshot();
		const proc = await spawnFakeLspServer({
			cwd: process.cwd(),
			env: { ...process.env, FAKE_LSP_SYNC_KIND: "2" }, // Incremental
		});
		const client = await createLSPClient({
			serverId: "fake-crash-leak",
			process: proc,
			root: process.cwd(),
		});
		try {
			const filePath = path.join(os.tmpdir(), "pi-lens-crash-leak.ts");
			await client.notify.open(filePath, "const x = 1;\n", "typescript");
			await client.notify.change(filePath, "const x = 1;\nconst y = 2;\n");

			const withClient = getLspDocumentTextRetentionSnapshot();
			expect(withClient.clients).toBe(before.clients + 1);
			expect(withClient.entries).toBeGreaterThan(before.entries);

			// A genuine crash — kill the process directly. `client.shutdown()` is
			// deliberately never called: this must be learned from the
			// connection's onClose/onError or the process's own 'exit' event
			// (setupConnectionLifecycle), the same paths a real crash goes
			// through, never the graceful clientShutdownOnce path.
			proc.process.kill("SIGKILL");

			await vi.waitFor(
				() => {
					expect(getLspDocumentTextRetentionSnapshot().clients).toBe(
						before.clients,
					);
				},
				{ timeout: 5000 },
			);
			const after = getLspDocumentTextRetentionSnapshot();
			expect(after.entries).toBe(before.entries);
			expect(after.bytes).toBe(before.bytes);
		} finally {
			await client.shutdown().catch(() => {});
			await killProcessTree(proc.process, proc.pid).catch(() => {});
		}
	}, 15_000);
});

// #6012: the verdict of a Rust edit whose only error is the cargo-check one.
// Recurrence this guards: rust-analyzer publishes cargo-check errors by a
// versioned push and sends `workspace/diagnostic/refresh` 5 ms later; the
// handler cleared push state for every open document, so a use after move
// (E0382) read `✓ Rust clean`. The server below is a real child process that
// answers the pull empty, then publishes the finding and sends the refresh,
// and the verdict is read from the real `LSPService.touchFile`.
describe("a workspace/diagnostic/refresh keeps the findings the server pushed (#6012)", () => {
	afterEach(() => {
		_setServersForFileForTests(undefined);
	});

	async function touchTwice(): Promise<
		Array<{ codes: (string | number | undefined)[]; confirmation?: string }>
	> {
		const tmp = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-refresh-6012-")),
		);
		const service = new LSPService();
		try {
			const filePath = path.join(tmp, "main.fkr");
			fs.writeFileSync(filePath, "fn main() {}\n");
			const server = {
				id: "fake-rust",
				name: "fake-rust",
				role: "language" as const,
				extensions: [".fkr"],
				idleEviction: "resident" as const,
				root: async () => tmp,
				spawn: async () => {
					const proc = await spawnFakeLspServer({
						cwd: tmp,
						env: {
							...process.env,
							FAKE_LSP_RESPOND_PULL_WITH: "empty",
							FAKE_LSP_PUSH_THEN_REFRESH: "1",
						},
					});
					return { process: proc, source: "direct" as const };
				},
			};
			_setServersForFileForTests((fp: string) =>
				fp.endsWith(".fkr") ? [server] : [],
			);
			const verdicts = [];
			// The cold open, then the warm edit (the resync clear, a versioned
			// publish for version 2, the refresh behind it).
			for (const content of ["fn main() {}\n", "fn main() { }\n"]) {
				const result = await service.touchFile(filePath, content, {
					diagnostics: "document",
					collectDiagnostics: true,
					clientScope: "primary",
					source: "dispatch",
				});
				verdicts.push({
					codes: (result?.diags ?? []).map((d) => d.code),
					confirmation: result?.confirmation,
				});
			}
			return verdicts;
		} finally {
			await service.shutdown();
			removeTempDirSync(tmp);
		}
	}

	// Recurrence: #6012, `✓ Rust clean` for a borrow-check error.
	it("the verdict carries a versioned push that a refresh followed, on the open and on the warm edit", async () => {
		const verdicts = await touchTwice();
		expect(verdicts.map((v) => v.codes)).toEqual([["E0382"], ["E0382"]]);
		expect(verdicts.map((v) => v.confirmation)).toEqual([
			"confirmed",
			"confirmed",
		]);
	}, 30_000);
});
