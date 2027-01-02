/**
 * #6776 (was #348 phase 2) — `refreshWordIndexForFile`, the one way an edited
 * file gets into the index, and its cold rule: nothing loaded and no snapshot
 * means no-op, an edit never builds one.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { publishAgentDeletes } from "../../clients/agent-delete.js";
import { BiomeClient } from "../../clients/biome-client.js";
import { FormatService } from "../../clients/format-service.js";
import { runPipeline } from "../../clients/pipeline.js";
import {
	flushProjectSnapshotPersistsForTests,
	loadProjectSnapshot,
} from "../../clients/project-snapshot.js";
import { RuffClient } from "../../clients/ruff-client.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	buildWordIndex,
	deserializeWordIndex,
	flushWordIndexPersistsForTests,
	WORD_INDEX_MAX_BYTES,
	wordIndexPostingHits,
} from "../../clients/word-index.js";
import {
	_getWarmWordIndexCacheStateForTests,
	_resetWarmWordIndexCacheForTests,
	acquireWarmWordIndex,
	refreshWordIndexForFile,
} from "../../clients/word-index-live.js";
import { countClockReads } from "../support/perf-harness.js";
import { setupTestEnvironment } from "./test-utils.js";

describe("refreshWordIndexForFile (#6776)", () => {
	beforeEach(() => {
		_resetWarmWordIndexCacheForTests();
		resetDegradationLedger();
	});

	it("puts the file on disk into the session's index, which searches then read", async () => {
		const env = setupTestEnvironment("word-index-per-edit-");
		try {
			const filePath = path.join(env.tmpDir, "src", "widget.ts");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(
				filePath,
				"export function renderWidget() { return 1; }",
			);
			const sessionIndex = buildWordIndex([
				{ path: filePath, content: "export function oldWidget() {}" },
			]);
			await refreshWordIndexForFile(filePath, env.tmpDir, { sessionIndex });

			expect(sessionIndex.postings.has("oldwidget")).toBe(false);
			expect(
				wordIndexPostingHits(sessionIndex, "renderwidget").map((h) => h.file),
			).toEqual([filePath]);
			const lease = acquireWarmWordIndex(env.tmpDir);
			expect(lease.index).toBe(sessionIndex);
			lease.release();
		} finally {
			env.cleanup();
		}
	});

	it("cold: no index loaded and no snapshot is a no-op, never a build", async () => {
		const env = setupTestEnvironment("word-index-per-edit-");
		try {
			const filePath = path.join(env.tmpDir, "src", "widget.ts");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "export function renderWidget() {}");
			await refreshWordIndexForFile(filePath, env.tmpDir);

			const lease = acquireWarmWordIndex(env.tmpDir);
			expect(lease.index).toBeUndefined();
			lease.release();
			expect(_getWarmWordIndexCacheStateForTests().size).toBe(1);
			expect(getDegradationSummary()).toEqual([]);
		} finally {
			env.cleanup();
		}
	});

	it("leaves a session index without a forward map alone", async () => {
		const env = setupTestEnvironment("word-index-per-edit-");
		try {
			const filePath = path.join(env.tmpDir, "src", "widget.ts");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "export function renderWidget() {}");
			const sessionIndex = buildWordIndex([
				{ path: filePath, content: "export function oldWidget() {}" },
			]);
			delete sessionIndex.forward;
			await refreshWordIndexForFile(filePath, env.tmpDir, { sessionIndex });

			expect(sessionIndex.postings.has("oldwidget")).toBe(true);
			expect(sessionIndex.postings.has("renderwidget")).toBe(false);
			// Nor does it become the live index.
			const lease = acquireWarmWordIndex(env.tmpDir);
			expect(lease.index).toBeUndefined();
			lease.release();
		} finally {
			env.cleanup();
		}
	});

	it("drops a file that is gone", async () => {
		const env = setupTestEnvironment("word-index-per-edit-");
		try {
			const filePath = path.join(env.tmpDir, "src", "widget.ts");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			const sessionIndex = buildWordIndex([
				{ path: filePath, content: "export function oldWidget() {}" },
			]);
			await refreshWordIndexForFile(filePath, env.tmpDir, { sessionIndex });

			expect(sessionIndex.docCount).toBe(0);
			expect(sessionIndex.postings.has("oldwidget")).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	// #6776: the refresh was part of the cascade, so `--no-lsp` skipped it, and
	// the persist went to the file's language root instead of the project.
	it("refreshes with the cascade off, persisted at the project root", async () => {
		const env = setupTestEnvironment("word-index-per-edit-no-cascade-");
		try {
			const packageRoot = path.join(env.tmpDir, "packages", "a");
			fs.mkdirSync(packageRoot, { recursive: true });
			const filePath = path.join(packageRoot, "notes.md");
			fs.writeFileSync(filePath, "renderWidget\n");
			const sessionIndex = buildWordIndex([
				{ path: filePath, content: "oldWidget\n" },
			]);

			const result = await runPipeline(
				{
					filePath,
					cwd: packageRoot,
					projectRoot: env.tmpDir,
					toolName: "write",
					dbg: () => {},
					getFlag: (name: string) =>
						["no-lsp", "no-autoformat", "no-autofix"].includes(name),
					wordIndex: sessionIndex,
				},
				{
					biomeClient: new BiomeClient(),
					ruffClient: new RuffClient(),
					fixedThisTurn: new Set(),
					getFormatService: () => new FormatService("word-index-no-cascade"),
				},
			);
			await result.cascadePromise;

			expect(sessionIndex.postings.has("renderwidget")).toBe(true);
			flushWordIndexPersistsForTests();
			flushProjectSnapshotPersistsForTests();
			const persisted = deserializeWordIndex(
				loadProjectSnapshot(env.tmpDir)?.wordIndex,
			);
			expect(persisted?.postings.has("renderwidget")).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	// #6776: the drop has a caller. Without it search names a deleted file until
	// the next session start.
	it("drops a file the agent deleted", async () => {
		const env = setupTestEnvironment("word-index-per-edit-delete-");
		try {
			const filePath = path.join(env.tmpDir, "widget.ts");
			const sessionIndex = buildWordIndex([
				{ path: filePath, content: "export function oldWidget() {}" },
			]);

			await publishAgentDeletes({
				root: env.tmpDir,
				gone: [filePath],
				source: "bash-delete",
				wordIndex: sessionIndex,
				lsp: false,
			});

			expect(sessionIndex.docCount).toBe(0);
		} finally {
			env.cleanup();
		}
	});

	it("keeps the document and records a file it cannot read", async () => {
		const env = setupTestEnvironment("word-index-per-edit-unreadable-");
		try {
			const filePath = path.join(env.tmpDir, "widget.ts");
			fs.mkdirSync(filePath); // reading a folder fails, but it is not gone
			const sessionIndex = buildWordIndex([
				{ path: filePath, content: "export function oldWidget() {}" },
			]);

			await refreshWordIndexForFile(filePath, env.tmpDir, { sessionIndex });

			expect(sessionIndex.docCount).toBe(1);
			expect(getDegradationSummary().map((entry) => entry.kind)).toContain(
				"word-index-refresh-failed",
			);
		} finally {
			env.cleanup();
		}
	});

	// #2254: the seam's cooperative replacement must read the clock O(distinct
	// tokens the old document carried), not O(posting elements it walks). That is
	// what keeps the per-edit block bounded — a deadline check per posting element
	// cost one `performance.now()` per entry (the #2067 tax). A clock-read count
	// is a deterministic WORK COUNT, invariant to machine speed and runner load,
	// so it replaces the earlier wall-clock max-block bound (#2202 class): that
	// bound needed a 401-document fixture and `retry: 2`, and was both flaky and a
	// noisy neighbour in the timing-sensitive lane.
	//
	// Red-first: restoring the per-element deadline check reds this — the fixture
	// walks two orders of magnitude more posting elements than it has tokens.
	it("replaces through the seam with clock reads bounded by tokens, not postings (#2254)", async () => {
		const env = setupTestEnvironment("word-index-per-edit-occupancy-");
		try {
			// A few distinct tokens repeated across a high-document-frequency corpus:
			// each token's posting list is long, so a per-element deadline check would
			// read the clock tens of thousands of times while a per-token check reads
			// it a handful. No large single document and no retry are needed — the
			// clock-read count does not depend on wall-clock timing.
			const shared = Array.from(
				{ length: 6 },
				(_, i) => `sharedtoken${i}`,
			).join(" ");
			const filePath = path.join(env.tmpDir, "src", "target.ts");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			const content = Array(20).fill("replacementtoken here").join("\n");
			fs.writeFileSync(filePath, content);

			const wordIndex = buildWordIndex([
				{ path: filePath, content: Array(20).fill(shared).join("\n") },
				...Array.from({ length: 60 }, (_, doc) => ({
					path: path.join(env.tmpDir, "src", `peer${doc}.ts`),
					content: Array(200).fill(shared).join("\n"),
				})),
			]);

			// Not vacuous: the old document's tokens really do span a large posting
			// population the staging pass has to walk.
			let postingElements = 0;
			let oldDistinctTokens = 0;
			for (const token of wordIndex.forward?.get(filePath)?.keys() ?? []) {
				postingElements += wordIndex.postings.get(token)?.length ?? 0;
				oldDistinctTokens += 1;
			}
			expect(postingElements).toBeGreaterThan(20_000);
			expect(oldDistinctTokens).toBeGreaterThan(0);

			const clockReads = await countClockReads(() =>
				refreshWordIndexForFile(filePath, env.tmpDir, {
					sessionIndex: wordIndex,
				}),
			);

			// TWO-SIDED. The upper bound catches the per-element regression: one read
			// per posting element instead of per token reds it by two orders of
			// magnitude. The lower bound catches the opposite regression, and it is
			// the one the deleted wall-clock assertion used to own — if the seam stops
			// calling the cooperative primitive and goes back to the synchronous
			// `updateWordIndexDocument`, there is no deadline at all, so the count
			// COLLAPSES to zero and an upper bound alone stays green. The floor is the
			// old document's distinct-token count, because cooperative staging checks
			// its deadline once per token it retires.
			expect(clockReads).toBeGreaterThanOrEqual(oldDistinctTokens);
			expect(clockReads).toBeLessThan(2_000);
			// Not vacuous: the replacement really happened.
			expect(
				wordIndexPostingHits(wordIndex, "replacementtoken").some(
					(hit) => hit.file === filePath,
				),
			).toBe(true);
			expect(
				wordIndexPostingHits(wordIndex, "sharedtoken0").some(
					(hit) => hit.file === filePath,
				),
			).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("removes (not partially indexes) a file over the shared size cap", async () => {
		const env = setupTestEnvironment("word-index-per-edit-oversize-");
		try {
			const filePath = path.join(env.tmpDir, "src", "huge.ts");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			const hugeContent = "x".repeat(WORD_INDEX_MAX_BYTES + 1024);
			fs.writeFileSync(filePath, hugeContent);

			const wordIndex = buildWordIndex([
				{ path: filePath, content: "export function smallHuge() {}" },
			]);
			expect(wordIndex.docLengths.has(filePath)).toBe(true);

			await refreshWordIndexForFile(filePath, env.tmpDir, {
				sessionIndex: wordIndex,
			});

			expect(wordIndex.docLengths.has(filePath)).toBe(false);
			expect(wordIndex.forward?.has(filePath)).toBe(false);
		} finally {
			env.cleanup();
		}
	});
});
