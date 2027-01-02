// flake-shape: real-process-spawn — whether an ignored file is tracked is
// git's answer; a stub would restate the rule under test.
/**
 * #6776 (was #348 phase 2) — `refreshWordIndexForFile`, the one way an edited
 * file gets into the index, and its cold rule: nothing loaded and no snapshot
 * means no-op, an edit never builds one.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishAgentDeletes } from "../../clients/agent-delete.js";
import { BiomeClient } from "../../clients/biome-client.js";
import { FormatService } from "../../clients/format-service.js";
import { runPipeline } from "../../clients/pipeline.js";
import {
	flushProjectSnapshotPersistsForTests,
	loadProjectSnapshot,
	PROJECT_SNAPSHOT_VERSION,
	saveProjectSnapshot,
} from "../../clients/project-snapshot.js";
import { RuffClient } from "../../clients/ruff-client.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	buildWordIndex,
	collectWordIndexDocs,
	deserializeWordIndex,
	flushWordIndexPersistsForTests,
	notifyWordIndexPublished,
	serializeWordIndex,
	type WordIndex,
	WORD_INDEX_MAX_BYTES,
	wordIndexPostingHits,
} from "../../clients/word-index.js";
import {
	_getWarmWordIndexCacheStateForTests,
	_resetWarmWordIndexCacheForTests,
	acquireWarmWordIndex,
	refreshWordIndexForFile,
} from "../../clients/word-index-live.js";
import { execFileSync } from "../support/git-fixture-env.js";
import { countClockReads } from "../support/perf-harness.js";
import { setupTestEnvironment } from "./test-utils.js";

/** A session_start publish: `index` is the root's live one from here. */
const publish = (root: string, index: WordIndex) =>
	notifyWordIndexPublished(root, index, "session_start");

function persist(root: string, index: WordIndex): void {
	saveProjectSnapshot(root, {
		version: PROJECT_SNAPSHOT_VERSION,
		projectRoot: root,
		generatedAt: new Date().toISOString(),
		seq: 0,
		files: {},
		symbols: {},
		reverseDeps: {},
		cachedExports: [],
		wordIndex: serializeWordIndex(index),
	});
	flushProjectSnapshotPersistsForTests();
}

const live = (root: string): WordIndex | undefined => {
	const lease = acquireWarmWordIndex(root, { load: false });
	lease.release();
	return lease.index;
};

const hits = (index: WordIndex | undefined, token: string) =>
	index ? wordIndexPostingHits(index, token).map((hit) => hit.file) : [];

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
			publish(env.tmpDir, sessionIndex);
			await refreshWordIndexForFile(filePath, env.tmpDir);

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
			publish(env.tmpDir, sessionIndex);
			await refreshWordIndexForFile(filePath, env.tmpDir);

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
			publish(env.tmpDir, sessionIndex);
			await refreshWordIndexForFile(filePath, env.tmpDir);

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

			publish(env.tmpDir, sessionIndex);
			const result = await runPipeline(
				{
					filePath,
					cwd: packageRoot,
					projectRoot: env.tmpDir,
					toolName: "write",
					dbg: () => {},
					getFlag: (name: string) =>
						["no-lsp", "no-autoformat", "no-autofix"].includes(name),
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

			publish(env.tmpDir, sessionIndex);
			await publishAgentDeletes({
				root: env.tmpDir,
				gone: [filePath],
				source: "bash-delete",
				lsp: false,
			});

			expect(sessionIndex.docCount).toBe(0);
		} finally {
			env.cleanup();
		}
	});

	it("keeps the document and records a refresh that fails", async () => {
		const env = setupTestEnvironment("word-index-per-edit-failed-");
		try {
			const filePath = path.join(env.tmpDir, "widget.ts");
			fs.writeFileSync(filePath, "export function newWidget() {}");
			const index = buildWordIndex([
				{ path: filePath, content: "export function oldWidget() {}" },
			]);
			publish(env.tmpDir, index);
			Object.defineProperty(index, "postings", {
				get() {
					throw new Error("broken index");
				},
			});

			await refreshWordIndexForFile(filePath, env.tmpDir);

			expect(index.docCount).toBe(1);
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

			publish(env.tmpDir, wordIndex);
			const clockReads = await countClockReads(() =>
				refreshWordIndexForFile(filePath, env.tmpDir),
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

			publish(env.tmpDir, wordIndex);
			await refreshWordIndexForFile(filePath, env.tmpDir);

			expect(wordIndex.docLengths.has(filePath)).toBe(false);
			expect(wordIndex.forward?.has(filePath)).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	// Review F2: an edit with no live index loaded the whole stored copy (2-4 s
	// on this repo) only to discard it for the session's.
	it("loads nothing for an edit with no live index, and applies it to the next publish", async () => {
		const env = setupTestEnvironment("word-index-per-edit-noted-");
		try {
			const filePath = path.join(env.tmpDir, "widget.ts");
			fs.writeFileSync(filePath, "export function renderWidget() {}");
			const older = buildWordIndex([
				{ path: filePath, content: "export function oldWidget() {}" },
			]);
			persist(env.tmpDir, older);

			await refreshWordIndexForFile(filePath, env.tmpDir);
			expect(live(env.tmpDir)).toBeUndefined();

			// A build that read the file before the edit publishes after it.
			publish(env.tmpDir, older);
			expect(live(env.tmpDir)).toBe(older);
			expect(hits(older, "renderwidget")).toEqual([filePath]);
			expect(older.postings.has("oldwidget")).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("applies the noted files to the stored copy at its first load", async () => {
		const env = setupTestEnvironment("word-index-per-edit-first-load-");
		try {
			const filePath = path.join(env.tmpDir, "widget.ts");
			persist(
				env.tmpDir,
				buildWordIndex([{ path: filePath, content: "oldWidget" }]),
			);
			fs.writeFileSync(filePath, "export function renderWidget() {}");

			await refreshWordIndexForFile(filePath, env.tmpDir);
			const lease = acquireWarmWordIndex(env.tmpDir);
			expect(hits(lease.index, "renderwidget")).toEqual([filePath]);
			lease.release();
		} finally {
			env.cleanup();
		}
	});

	// Review F4: the session's index was a second copy beside the edited one.
	it("makes a session_start publish the live index, with the refreshed files", async () => {
		const env = setupTestEnvironment("word-index-per-edit-replace-");
		try {
			const filePath = path.join(env.tmpDir, "widget.ts");
			publish(env.tmpDir, buildWordIndex([]));
			fs.writeFileSync(filePath, "export function renderWidget() {}");
			await refreshWordIndexForFile(filePath, env.tmpDir);

			const built = buildWordIndex([{ path: filePath, content: "oldWidget" }]);
			publish(env.tmpDir, built);
			expect(live(env.tmpDir)).toBe(built);
			expect(hits(built, "renderwidget")).toEqual([filePath]);
		} finally {
			env.cleanup();
		}
	});

	// PR #6899 review F7: /new read every file edited so far again, at once.
	it("takes the build's text of a file nobody changed since the build read it", async () => {
		const env = setupTestEnvironment("word-index-per-edit-built-");
		try {
			const same = path.join(env.tmpDir, "same.ts");
			const later = path.join(env.tmpDir, "later.ts");
			const longer = path.join(env.tmpDir, "longer.ts");
			const built = buildWordIndex(
				[same, later, longer].map((file) => {
					fs.writeFileSync(file, "export function renderWidget() {}");
					const { mtimeMs, size } = fs.statSync(file);
					return { path: file, content: "builtText", mtimeMs, size };
				}),
			);
			const { atime, mtime } = fs.statSync(longer);
			fs.utimesSync(later, atime, new Date(mtime.getTime() + 5000));
			fs.writeFileSync(longer, "export function renderWidgetAgain() {}");
			fs.utimesSync(longer, atime, mtime);
			built.fileMtimes.set(longer, fs.statSync(longer).mtimeMs);
			for (const file of [same, later, longer])
				await refreshWordIndexForFile(file, env.tmpDir);

			publish(env.tmpDir, built);
			expect(hits(built, "builttext")).toEqual([same]);
			expect(hits(built, "renderwidget")).toEqual([later]);
			expect(hits(built, "renderwidgetagain")).toEqual([longer]);
		} finally {
			env.cleanup();
		}
	});

	// PR #6899 review F8: a search's own build took the notes with it.
	it("keeps the edited files for the session's publish when a search's build comes first", async () => {
		const env = setupTestEnvironment("word-index-per-edit-cold-first-");
		try {
			const filePath = path.join(env.tmpDir, "widget.ts");
			fs.writeFileSync(filePath, "export function renderWidget() {}");
			await refreshWordIndexForFile(filePath, env.tmpDir);
			const older = () =>
				buildWordIndex([{ path: filePath, content: "oldWidget" }]);

			notifyWordIndexPublished(env.tmpDir, older(), "cold_query");
			const session = older();
			publish(env.tmpDir, session);
			expect(hits(session, "renderwidget")).toEqual([filePath]);
		} finally {
			env.cleanup();
		}
	});

	// A walk keeps a tracked file that an ignore pattern names; so must an edit.
	it("admits a tracked file that .gitignore names", async () => {
		const env = setupTestEnvironment("word-index-per-edit-tracked-");
		try {
			const filePath = path.join(env.tmpDir, "kept.ts");
			fs.writeFileSync(filePath, "export function renderWidget() {}");
			fs.writeFileSync(path.join(env.tmpDir, ".gitignore"), "kept.ts\n");
			execFileSync("git", ["init", "-q"], { cwd: env.tmpDir });
			execFileSync("git", ["add", "-f", "kept.ts"], { cwd: env.tmpDir });
			const index = buildWordIndex([]);
			publish(env.tmpDir, index);

			await refreshWordIndexForFile(filePath, env.tmpDir);

			expect(hits(index, "renderwidget")).toEqual([filePath]);
		} finally {
			env.cleanup();
		}
	});

	// Review F3: an edit indexed files a full build leaves out.
	it("admits from an edit only what a build admits", async () => {
		const env = setupTestEnvironment("word-index-per-edit-admit-");
		try {
			const files = [
				"src/a.ts",
				"src/a.js",
				"src/x.min.js",
				"dist/y.ts",
				"package-lock.json",
				"data.csv",
				".env.local",
				"blob.bin",
				"notes.txt",
				"README.md",
				"node_modules/m/index.ts",
			];
			for (const file of files) {
				fs.mkdirSync(path.dirname(path.join(env.tmpDir, file)), {
					recursive: true,
				});
				fs.writeFileSync(path.join(env.tmpDir, file), "secretWidget\n");
			}
			const built = (await collectWordIndexDocs(env.tmpDir)).map(
				(doc) => doc.path,
			);
			const index = buildWordIndex([]);
			publish(env.tmpDir, index);
			for (const file of files)
				await refreshWordIndexForFile(path.join(env.tmpDir, file), env.tmpDir);

			expect([...index.docLengths.keys()].sort()).toEqual(built.sort());
		} finally {
			env.cleanup();
		}
	});

	it("removes an indexed file that stops being admitted", async () => {
		const env = setupTestEnvironment("word-index-per-edit-unadmit-");
		try {
			const filePath = path.join(env.tmpDir, "a.js");
			fs.writeFileSync(filePath, "export const a = 1;\n");
			const index = buildWordIndex([]);
			publish(env.tmpDir, index);
			await refreshWordIndexForFile(filePath, env.tmpDir);
			expect(index.docCount).toBe(1);

			// Its source appears, so the `.js` is now built output.
			fs.writeFileSync(path.join(env.tmpDir, "a.ts"), "export const a = 1;");
			await refreshWordIndexForFile(filePath, env.tmpDir);
			expect(index.docCount).toBe(0);
		} finally {
			env.cleanup();
		}
	});

	// Review F5: a removed folder kept the documents nothing had opened.
	it("drops every document under a deleted folder", async () => {
		const env = setupTestEnvironment("word-index-per-edit-folder-");
		try {
			const index = buildWordIndex(
				["gone/a.ts", "gone/deep/b.ts", "gone-not/c.ts"].map((file) => ({
					path: path.join(env.tmpDir, file),
					content: "oldWidget",
				})),
			);
			publish(env.tmpDir, index);
			await publishAgentDeletes({
				root: env.tmpDir,
				gone: [path.join(env.tmpDir, "gone")],
				source: "bash-delete",
				lsp: false,
			});

			expect([...index.docLengths.keys()]).toEqual([
				path.join(env.tmpDir, "gone-not", "c.ts"),
			]);
		} finally {
			env.cleanup();
		}
	});

	// #6899 CodeRabbit: the folder's removals ran one by one, so the last of them
	// took a file written again meanwhile out of the index.
	it("keeps a file written again while its deleted folder is dropped", async () => {
		const env = setupTestEnvironment("word-index-per-edit-again-");
		try {
			const files = Array.from({ length: 2000 }, (_, i) =>
				path.join(env.tmpDir, "gone", `f${i}.ts`),
			);
			const again = path.join(env.tmpDir, "gone", "f1999.ts");
			const index = buildWordIndex(
				files.map((file) => ({ path: file, content: "oldWidget" })),
			);
			publish(env.tmpDir, index);
			await refreshWordIndexForFile(
				path.join(env.tmpDir, "none.ts"),
				env.tmpDir,
			);
			const dropped = refreshWordIndexForFile(
				path.join(env.tmpDir, "gone"),
				env.tmpDir,
			);
			// The first refresh above read git's list, so the rest is microtasks.
			while (index.docLengths.size === files.length) await Promise.resolve();
			expect(index.docLengths.size).toBeGreaterThan(1);
			fs.mkdirSync(path.dirname(again));
			fs.writeFileSync(again, "export function renderWidget() {}");
			await Promise.all([dropped, refreshWordIndexForFile(again, env.tmpDir)]);

			expect(hits(index, "renderwidget")).toEqual([again]);
		} finally {
			env.cleanup();
		}
	});

	// #6899 CodeRabbit: a file named by its real path was not found under a root
	// named through a link, so its edit never reached search.
	it.each(["live", "noted"])(
		"takes a file named by its real path under a linked root (%s)",
		async (when) => {
			const env = setupTestEnvironment("word-index-per-edit-link-");
			try {
				const real = path.join(env.tmpDir, "real");
				const link = path.join(env.tmpDir, "link");
				fs.mkdirSync(real);
				fs.symlinkSync(real, link, "junction");
				fs.writeFileSync(
					path.join(real, "widget.ts"),
					"export function renderWidget() {}",
				);
				const asBuilt = path.join(link, "widget.ts");
				const index = buildWordIndex([{ path: asBuilt, content: "oldWidget" }]);
				if (when === "live") publish(link, index);
				await refreshWordIndexForFile(
					path.join(real, "widget.ts"),
					when === "live" ? link : real,
				);
				if (when === "noted") publish(link, index);

				expect(hits(index, "renderwidget")).toEqual([asBuilt]);
				expect([...index.docLengths.keys()]).toEqual([asBuilt]);
			} finally {
				env.cleanup();
			}
		},
	);

	// #6899 CodeRabbit: idle time dropped the note of an edit no index had taken,
	// and the next load read the stored copy without it.
	it("keeps the note of an edit through idle time until an index takes it", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const env = setupTestEnvironment("word-index-per-edit-note-");
		try {
			const filePath = path.join(env.tmpDir, "widget.ts");
			persist(
				env.tmpDir,
				buildWordIndex([{ path: filePath, content: "oldWidget" }]),
			);
			fs.writeFileSync(filePath, "export function renderWidget() {}");
			await refreshWordIndexForFile(filePath, env.tmpDir);
			vi.advanceTimersByTime(21 * 60_000);

			const lease = acquireWarmWordIndex(env.tmpDir);
			expect(hits(lease.index, "renderwidget")).toEqual([filePath]);
			lease.release();
		} finally {
			vi.useRealTimers();
			env.cleanup();
		}
	});

	// A refresh that keeps its lease would pin the entry for the process's life.
	it("releases its lease, so idle time still drops a loaded copy", async () => {
		vi.useFakeTimers();
		const env = setupTestEnvironment("word-index-per-edit-lease-");
		try {
			const filePath = path.join(env.tmpDir, "widget.ts");
			fs.writeFileSync(filePath, "export function renderWidget() {}");
			await refreshWordIndexForFile(filePath, env.tmpDir, { load: true });
			expect(_getWarmWordIndexCacheStateForTests().size).toBe(1);
			vi.advanceTimersByTime(21 * 60_000);
			expect(_getWarmWordIndexCacheStateForTests().size).toBe(0);
		} finally {
			vi.useRealTimers();
			env.cleanup();
		}
	});

	it("keeps a published index through idle time, and a cold_query publish does not replace it", async () => {
		vi.useFakeTimers();
		const env = setupTestEnvironment("word-index-per-edit-held-");
		try {
			const index = buildWordIndex([]);
			publish(env.tmpDir, index);
			notifyWordIndexPublished(env.tmpDir, buildWordIndex([]), "cold_query");
			vi.advanceTimersByTime(21 * 60_000);
			expect(live(env.tmpDir)).toBe(index);
		} finally {
			vi.useRealTimers();
			env.cleanup();
		}
	});
});
