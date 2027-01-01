/**
 * #671: `runWorkspaceDiagnostics` (`lens_diagnostics mode=full`'s engine) and
 * `tools/lsp-diagnostics.ts`'s batch/directory sweep used to re-touch every
 * swept file through the language server(s) on every single call — even a
 * repeat sweep with zero intervening edits paid the full LSP round-trip cost
 * for every file both times. This suite covers the persisted per-file cache
 * (`clients/lsp/workspace-diagnostics-cache.ts`) that fixes that: pure
 * load/save/freshness unit tests here, plus an end-to-end
 * `runWorkspaceDiagnostics`-level proof (mirroring
 * `tests/clients/lsp/sweep-warmup.test.ts`'s fixture style) that a second,
 * unchanged sweep performs zero fresh `touchFile`/diagnostics-wait calls.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	unchangedCacheContext,
	unchangedStamp,
} from "../../support/unchanged-cache-context.js";
import {
	buildProbeScopeKey,
	buildScopeKey,
	cacheKeyFor,
	clearAllWorkspaceDiagnosticsCaches,
	clearWorkspaceDiagnosticsCache,
	isEntryFresh,
	loadWorkspaceDiagnosticsCache,
	saveWorkspaceDiagnosticsCache,
	WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
	type WorkspaceDiagnosticsCacheEntry,
} from "../../../clients/lsp/workspace-diagnostics-cache.js";
import { getProjectDataDir } from "../../../clients/file-utils.js";
import { MTIME_DRIFT_TOLERANCE_MS } from "../../../clients/blocker-freshness.js";
import { hashDiagnosticContent } from "../../../clients/lsp/diagnostic-binding.js";
import {
	CONTENT_HASH_MAX_BYTES,
	hashFileBytes,
} from "../../../clients/content-stamp.js";
import {
	PROJECT_SNAPSHOT_VERSION,
	saveProjectSnapshot,
} from "../../../clients/project-snapshot.js";
import {
	cleanupTestEnvironmentsDrained,
	removeTempDirSync,
	setupTestEnvironment,
	useTrackedTempDirs,
} from "../test-utils.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";

// F-4551-5: observe reads at the host boundary instead of through atime. A
// noatime mount and Windows (NTFS last-access updates off by default) leave
// atimeMs unchanged after a real read, so the old control read reddened a
// correct no-read path. `node:fs` is the process/host boundary the counting
// wrapper stands on; the target path and counter live in `vi.hoisted` because
// the `vi.mock` factory is hoisted above this module's imports.
const contentReads = vi.hoisted(() => ({ target: "", count: 0 }));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
		if (String(args[0]) === contentReads.target) contentReads.count += 1;
		return actual.readFileSync(...args);
	}) as typeof actual.readFileSync;
	return { ...actual, readFileSync };
});

let tmp: string;

beforeEach(() => {
	resetDegradationLedger();
	tmp = setupTestEnvironment("pi-lens-lsp-cache-").tmpDir;
	// Legacy per-project data dir marker: with no PILENS_DATA_DIR override this
	// makes `getProjectDataDir` resolve the cache INSIDE tmp (cleaned up by
	// afterEach) instead of the real global ~/.pi-lens dir. Under a relocated
	// PILENS_DATA_DIR the production owner wins, and every fixture path below
	// is built from `getProjectDataDir(tmp)`, so the write and read never
	// disagree about which data root owns the cache.
	fs.mkdirSync(path.join(tmp, ".pi-lens"));
});

// `saveProjectSnapshot` queues its body write; the drain lets it land before
// the root is removed.
useTrackedTempDirs("pi-lens-lsp-cache-");

function makeEntry(
	overrides: Partial<WorkspaceDiagnosticsCacheEntry> = {},
): WorkspaceDiagnosticsCacheEntry {
	return {
		diagnostics: [],
		count: 0,
		mtimeMs: 0,
		scannedAt: Date.now(),
		scopeKey: "all|",
		diskStamp: "unchanged",
		...overrides,
	};
}

describe("loadWorkspaceDiagnosticsCache / saveWorkspaceDiagnosticsCache (#671)", () => {
	it("round-trips a saved cache", () => {
		const entry = makeEntry({ mtimeMs: 123, count: 1, diagnostics: [] });
		saveWorkspaceDiagnosticsCache(tmp, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: { "/a.ts": entry },
		});
		const loaded = loadWorkspaceDiagnosticsCache(tmp);
		expect(loaded?.entries["/a.ts"]).toEqual(entry);
	});

	it("parses and compares a current-version cache fixture from master", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		const stat = fs.statSync(filePath);
		const key = cacheKeyFor(filePath);
		const cachePath = path.join(
			getProjectDataDir(tmp),
			"cache",
			"lsp-workspace-diagnostics.json",
		);
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		// Literal record shape from master (unchanged since v4): no content
		// stamp was required.
		fs.writeFileSync(
			cachePath,
			JSON.stringify({
				version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
				entries: {
					[key]: {
						diagnostics: [],
						count: 0,
						mtimeMs: stat.mtimeMs,
						scannedAt: Date.now(),
						scopeKey: "all|",
						diskStamp: "unchanged",
						depIndexAtScan: false,
						sizeBytes: stat.size,
					},
				},
			}),
		);

		const loaded = loadWorkspaceDiagnosticsCache(tmp);
		const entry = loaded?.entries[key];
		expect(entry).toBeDefined();
		expect(isEntryFresh(filePath, entry!, () => undefined)).toBe(true);
	});

	it("records content and scan freshness without duplicate provenance", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		const context = unchangedCacheContext(tmp);
		context.record(
			filePath,
			buildScopeKey("all"),
			[],
			fs.statSync(filePath).mtimeMs,
			hashDiagnosticContent("const a = 1;\n"),
			fs.statSync(filePath).size,
		);
		context.persist();
		const entry = Object.values(
			loadWorkspaceDiagnosticsCache(tmp)!.entries,
		)[0]!;
		expect(entry).not.toHaveProperty("provenance");
		expect(entry.contentHash).toBe(hashDiagnosticContent("const a = 1;\n"));
	});

	it("fails open (undefined) when nothing has been cached yet", () => {
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
	});

	it("fails open on a corrupt cache file", () => {
		const cacheFile = path.join(
			getProjectDataDir(tmp),
			"cache",
			"lsp-workspace-diagnostics.json",
		);
		fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
		fs.writeFileSync(cacheFile, "{ not json");
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
	});

	it("fails open on a version mismatch (future/older cache format)", () => {
		saveWorkspaceDiagnosticsCache(tmp, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION + 1,
			entries: { "/a.ts": makeEntry() },
		});
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
	});

	it("fails open on a v2 cache so provenance-less diagnostics are re-collected (#2776)", () => {
		saveWorkspaceDiagnosticsCache(tmp, {
			version: 2,
			entries: { "/a.ts": makeEntry() },
		});
		// Old records still parse safely, but the strict cache consumer refuses
		// to serve them because their diagnostics have no serverId provenance.
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
	});

	it("fails open when entries is missing/malformed", () => {
		const cacheFile = path.join(
			getProjectDataDir(tmp),
			"cache",
			"lsp-workspace-diagnostics.json",
		);
		fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
		fs.writeFileSync(
			cacheFile,
			JSON.stringify({ version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION }),
		);
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
	});

	it("rejects only a current-version entry whose diagnostic lacks serverId (#2776)", () => {
		saveWorkspaceDiagnosticsCache(tmp, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				bad: makeEntry({
					diagnostics: [
						{
							severity: 1,
							message: "missing provenance",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 1 },
							},
						},
					],
				}),
				good: makeEntry({
					diagnostics: [
						{
							severity: 1,
							message: "kept",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 1 },
							},
							serverId: "typescript",
						},
					],
				}),
			},
		});

		expect(loadWorkspaceDiagnosticsCache(tmp)?.entries).toEqual(
			expect.objectContaining({ good: expect.anything() }),
		);
		expect(loadWorkspaceDiagnosticsCache(tmp)?.entries.bad).toBeUndefined();
	});

	it("records one bounded migration degradation with the old version and entry count (#2776)", () => {
		saveWorkspaceDiagnosticsCache(tmp, {
			version: 2,
			entries: { a: makeEntry(), b: makeEntry() },
		});
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
		const group = getDegradationSummary().find(
			(entry) => entry.kind === "lsp-workspace-cache-migration",
		);
		expect(group?.count).toBe(1);
		expect(group?.latestReasons[0]?.reason).toContain("v2");
		expect(group?.latestReasons[0]?.reason).toContain("2 entries");
	});

	it("rejects a v3 cache, whose clean entries may rest on auxiliaries alone (#4322)", () => {
		// A well-formed v3 entry: provenance present, so only the version
		// guard can keep its (possibly false) clean from replaying.
		saveWorkspaceDiagnosticsCache(tmp, {
			version: 3,
			entries: { a: makeEntry() },
		});
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
		const group = getDegradationSummary().find(
			(entry) => entry.kind === "lsp-workspace-cache-migration",
		);
		expect(group?.count).toBe(1);
		expect(group?.latestReasons[0]?.reason).toContain("v3");
		expect(group?.latestReasons[0]?.reason).toContain("1 entries");
	});

	// Recurrence: PR #6027 review F5. A v4 writer recorded a clean entry for a
	// read no server answered (the getDiagnostics fallback); the shape is
	// current, so only the version guard keeps it from replaying clean.
	it("rejects a v4 cache whose clean entries may be unanswered (#5258)", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		const stat = fs.statSync(filePath);
		const key = cacheKeyFor(filePath);
		const cachePath = path.join(
			getProjectDataDir(tmp),
			"cache",
			"lsp-workspace-diagnostics.json",
		);
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		fs.writeFileSync(
			cachePath,
			JSON.stringify({
				version: 4,
				entries: {
					[key]: {
						diagnostics: [],
						count: 0,
						mtimeMs: stat.mtimeMs,
						scannedAt: Date.now(),
						scopeKey: "all|",
						diskStamp: "unchanged",
						depIndexAtScan: false,
						sizeBytes: stat.size,
					},
				},
			}),
		);
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
		expect(unchangedCacheContext(tmp).lookup(filePath, "all|")).toBeUndefined();
		const group = getDegradationSummary().find(
			(entry) => entry.kind === "lsp-workspace-cache-migration",
		);
		expect(group?.latestReasons[0]?.reason).toContain("v4");
	});

	// #6083 review F5: a v5 (master) writer recorded an empty-findings clean
	// entry for a file whose custom primary never published; the shape is
	// current, entries with findings===0 never age out, so only the version
	// guard keeps that false clean from replaying after the upgrade.
	it("rejects a v5 empty entry for an unpublished-primary file (#6083)", () => {
		const filePath = path.join(tmp, "unpublished.ts");
		fs.writeFileSync(filePath, "const value = 1;\n");
		const stat = fs.statSync(filePath);
		const key = cacheKeyFor(filePath);
		const cachePath = path.join(
			getProjectDataDir(tmp),
			"cache",
			"lsp-workspace-diagnostics.json",
		);
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		fs.writeFileSync(
			cachePath,
			JSON.stringify({
				version: 5,
				entries: {
					[key]: {
						diagnostics: [],
						count: 0,
						mtimeMs: stat.mtimeMs,
						scannedAt: Date.now(),
						scopeKey: "all|",
						diskStamp: "unchanged",
						depIndexAtScan: false,
						sizeBytes: stat.size,
					},
				},
			}),
		);
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
		expect(unchangedCacheContext(tmp).lookup(filePath, "all|")).toBeUndefined();
		const group = getDegradationSummary().find(
			(entry) => entry.kind === "lsp-workspace-cache-migration",
		);
		expect(group?.latestReasons[0]?.reason).toContain("v5");
	});

	// Recurrence guarded (#6758): a v6 sweep cached the empty answer of a server
	// that was given no project as clean.
	it("rejects a v6 cache so a rootless clean is not replayed", () => {
		const filePath = path.join(tmp, "unpublished.ts");
		fs.writeFileSync(filePath, "const value = 1;\n");
		const stat = fs.statSync(filePath);
		const key = cacheKeyFor(filePath);
		const cachePath = path.join(
			getProjectDataDir(tmp),
			"cache",
			"lsp-workspace-diagnostics.json",
		);
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		fs.writeFileSync(
			cachePath,
			JSON.stringify({
				version: 6,
				entries: {
					[key]: {
						diagnostics: [],
						count: 0,
						mtimeMs: stat.mtimeMs,
						scannedAt: Date.now(),
						scopeKey: "all|",
						diskStamp: "unchanged",
						depIndexAtScan: false,
						sizeBytes: stat.size,
					},
				},
			}),
		);
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
		expect(unchangedCacheContext(tmp).lookup(filePath, "all|")).toBeUndefined();
		const group = getDegradationSummary().find(
			(entry) => entry.kind === "lsp-workspace-cache-migration",
		);
		expect(group?.latestReasons[0]?.reason).toContain("v6");
	});
});

describe("isEntryFresh (#671)", () => {
	let filePath: string;

	beforeEach(() => {
		filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
	});

	it("is fresh when the file's mtime exactly matches the entry and there's no dep graph", () => {
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const entry = makeEntry({ mtimeMs, scannedAt: Date.now() });
		expect(isEntryFresh(filePath, entry, () => undefined)).toBe(true);
	});

	it("is stale when the file's mtime has moved since the entry was recorded", () => {
		const entry = makeEntry({ mtimeMs: 1, scannedAt: Date.now() });
		expect(isEntryFresh(filePath, entry, () => undefined)).toBe(false);
	});

	// #2300: a same-mtime-bucket external rewrite (coarse mtime granularity;
	// #2287 N1) that changes the file's byte length must not be masked by the
	// mtime-only equality check. Varies SIZE, never same-length content.
	it("is stale when size differs even though mtime is unchanged (entry carries sizeBytes)", () => {
		const stat = fs.statSync(filePath);
		const entry = makeEntry({
			mtimeMs: stat.mtimeMs,
			sizeBytes: stat.size + 1,
			scannedAt: Date.now(),
		});
		expect(isEntryFresh(filePath, entry, () => undefined)).toBe(false);
	});

	it("stays fresh when both mtime and size match the entry", () => {
		const stat = fs.statSync(filePath);
		const entry = makeEntry({
			mtimeMs: stat.mtimeMs,
			sizeBytes: stat.size,
			scannedAt: Date.now(),
		});
		expect(isEntryFresh(filePath, entry, () => undefined)).toBe(true);
	});

	// #4541: a confirmed cache entry whose bytes are stamped must survive an
	// external touch; strict mtime equality used to discard unchanged content.
	it("stays fresh when touch changes only mtime and stamped content is unchanged", () => {
		const original = fs.statSync(filePath);
		const entry = makeEntry({
			mtimeMs: original.mtimeMs,
			sizeBytes: original.size,
			contentHash: hashFileBytes(filePath),
			scannedAt: Date.now(),
		});
		const touchedAt = original.mtimeMs + 1000;
		fs.utimesSync(filePath, new Date(touchedAt), new Date(touchedAt));

		expect(isEntryFresh(filePath, entry, () => undefined)).toBe(true);
	});

	it("admits matching stamped touch exactly at the shared hash budget", () => {
		fs.writeFileSync(filePath, Buffer.alloc(CONTENT_HASH_MAX_BYTES, 97));
		const stat = fs.statSync(filePath);
		const entry = makeEntry({
			mtimeMs: stat.mtimeMs,
			sizeBytes: stat.size,
			contentHash: hashFileBytes(filePath),
			scannedAt: Date.now(),
		});
		fs.utimesSync(filePath, 1, (stat.mtimeMs + 1000) / 1000);
		expect(isEntryFresh(filePath, entry, () => undefined)).toBe(true);
	});

	it("rejects over-budget stamped touch without reading the file", () => {
		fs.writeFileSync(filePath, Buffer.alloc(CONTENT_HASH_MAX_BYTES + 1, 97));
		const original = fs.statSync(filePath);
		const entry = makeEntry({
			mtimeMs: original.mtimeMs,
			sizeBytes: original.size,
			contentHash: hashFileBytes(filePath),
			scannedAt: Date.now(),
		});
		// A stamped touch: mtime moved, size over the hash budget. The budget
		// guard must refuse without hashing the bytes.
		fs.utimesSync(filePath, 1, (original.mtimeMs + 1000) / 1000);
		contentReads.target = filePath;
		contentReads.count = 0;
		const fresh = isEntryFresh(filePath, entry, () => undefined);
		expect(contentReads.count).toBe(0);
		expect(fresh).toBe(false);
		// Control: the counter observes a real read of the same path.
		fs.readFileSync(filePath);
		expect(contentReads.count).toBe(1);
		contentReads.target = "";
	});

	it("keeps failing OPEN to mtime-only for a legacy entry with no sizeBytes field at all", () => {
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const entry = makeEntry({ mtimeMs, scannedAt: Date.now() });
		expect(entry.sizeBytes).toBeUndefined();
		expect(isEntryFresh(filePath, entry, () => undefined)).toBe(true);
	});

	it("is stale when the file no longer exists", () => {
		const entry = makeEntry({ mtimeMs: 1 });
		expect(
			isEntryFresh(path.join(tmp, "missing.ts"), entry, () => undefined),
		).toBe(false);
	});

	it("is stale when a dependency changed after the entry's scannedAt, even though the file's own mtime is unchanged (cross-file blind spot fix)", () => {
		const depPath = path.join(tmp, "dep.ts");
		fs.writeFileSync(depPath, "export const x = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const scannedAt = Date.now() - 10_000; // entry recorded 10s ago
		const entry = makeEntry({ mtimeMs, scannedAt });
		// Dependency's current mtime is "now" — after scannedAt.
		expect(isEntryFresh(filePath, entry, () => [depPath])).toBe(false);
	});

	it("stays fresh when every dependency is older than the entry's scannedAt", () => {
		const depPath = path.join(tmp, "dep.ts");
		fs.writeFileSync(depPath, "export const x = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const scannedAt = Date.now() + 10_000; // entry "recorded" after the dep's mtime
		const entry = makeEntry({ mtimeMs, scannedAt });
		expect(isEntryFresh(filePath, entry, () => [depPath])).toBe(true);
	});

	// #1708 sweep: same defect shape as `findingPathFreshness` — a strict
	// `mtimeMs > scannedAt` against a captured scan timestamp. Fabricates the
	// mtime/scannedAt pair directly (no real write race) so the boundary is
	// deterministic and pins both edges against a `>` / tolerance-widening
	// mutation.
	it("stays fresh when a dependency's mtime lands within MTIME_DRIFT_TOLERANCE_MS of scannedAt", () => {
		const depPath = path.join(tmp, "dep-tolerance.ts");
		fs.writeFileSync(depPath, "export const x = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const scannedAt = fs.statSync(depPath).mtimeMs - MTIME_DRIFT_TOLERANCE_MS;
		const entry = makeEntry({ mtimeMs, scannedAt });
		expect(isEntryFresh(filePath, entry, () => [depPath])).toBe(true);
	});

	it("is stale when a dependency's mtime lands past MTIME_DRIFT_TOLERANCE_MS of scannedAt", () => {
		const depPath = path.join(tmp, "dep-past-tolerance.ts");
		fs.writeFileSync(depPath, "export const x = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const scannedAt =
			fs.statSync(depPath).mtimeMs - MTIME_DRIFT_TOLERANCE_MS - 1;
		const entry = makeEntry({ mtimeMs, scannedAt });
		expect(isEntryFresh(filePath, entry, () => [depPath])).toBe(false);
	});

	it("is stale when a dependency has been deleted (fail closed)", () => {
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const entry = makeEntry({ mtimeMs, scannedAt: Date.now() });
		expect(
			isEntryFresh(filePath, entry, () => [path.join(tmp, "gone.ts")]),
		).toBe(false);
	});

	// #1793: the one remaining path a stale CLEAN verdict survives #1786's
	// serve-time expiry gate on — an entry recorded WITH dependency knowledge
	// (a warm session, reverse-deps index built) replayed on a LATER, cold
	// session (no index this time) used to fall back to mtime-only, so a
	// dependency edit that flipped the file from clean to failing stayed
	// invisible for as long as the file's own bytes were untouched.
	it("is stale (fails closed) when the entry was recorded WITH dependency knowledge but this session has none", () => {
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const entry = makeEntry({
			mtimeMs,
			scannedAt: Date.now(),
			depIndexAtScan: true,
		});
		expect(isEntryFresh(filePath, entry, () => undefined)).toBe(false);
	});

	it("keeps failing OPEN to mtime-only when the entry itself was recorded without dependency knowledge (unchanged residual)", () => {
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const entry = makeEntry({
			mtimeMs,
			scannedAt: Date.now(),
			depIndexAtScan: false,
		});
		expect(isEntryFresh(filePath, entry, () => undefined)).toBe(true);
	});

	it("keeps failing OPEN to mtime-only for a legacy entry with no depIndexAtScan field at all", () => {
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const entry = makeEntry({ mtimeMs, scannedAt: Date.now() });
		expect(entry.depIndexAtScan).toBeUndefined();
		expect(isEntryFresh(filePath, entry, () => undefined)).toBe(true);
	});
});

describe("buildScopeKey / cacheKeyFor (#671)", () => {
	it("produces a stable key independent of exclude-list ordering", () => {
		expect(buildScopeKey("all", ["b", "a"])).toBe(
			buildScopeKey("all", ["a", "b"]),
		);
	});

	it("distinguishes scopes that differ in clientScope or exclusions", () => {
		expect(buildScopeKey("all")).not.toBe(buildScopeKey("primary"));
		expect(buildScopeKey("all", ["opengrep"])).not.toBe(buildScopeKey("all"));
	});

	it("keeps a probe key with a config-disabled auxiliary apart from the sweep key (#4323)", () => {
		// The workspace sweep records before `pi-lens-ignore` and leaves
		// Opengrep out; the probe records the suppressed set. Same coverage,
		// different payload, so the keys must differ.
		expect(buildProbeScopeKey("all", new Set(["opengrep"]))).not.toBe(
			buildScopeKey("all", ["opengrep"]),
		);
		expect(buildProbeScopeKey("all", ["typos", "opengrep"])).toBe(
			buildProbeScopeKey("all", ["opengrep", "typos"]),
		);
		expect(buildProbeScopeKey("all", ["opengrep"])).not.toBe(
			buildProbeScopeKey("all", ["typos"]),
		);
		// Nothing turned off: the key master wrote, so existing entries serve.
		expect(buildProbeScopeKey("all", new Set())).toBe(buildScopeKey("all"));
		expect(buildProbeScopeKey("primary")).toBe(buildScopeKey("primary"));
		// A primary-only check reads through a fallback that acquires
		// auxiliaries, so its key carries the switched-off set as well.
		expect(buildProbeScopeKey("primary", ["opengrep"])).not.toBe(
			buildProbeScopeKey("primary"),
		);
	});

	it("normalizes path separators/casing the same way for repeated calls", () => {
		const a = cacheKeyFor("C:/tmp/Foo.ts");
		const b = cacheKeyFor("C:/tmp/Foo.ts");
		expect(a).toBe(b);
	});
});

describe("WorkspaceDiagnosticsCacheContext (#671)", () => {
	it("lookup misses when nothing has been recorded", () => {
		const ctx = unchangedCacheContext(tmp);
		expect(ctx.lookup(path.join(tmp, "a.ts"), "all|")).toBeUndefined();
	});

	it("record then lookup (same scopeKey) hits within the SAME context instance", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		const ctx = unchangedCacheContext(tmp);
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		ctx.record(filePath, "all|", [], mtimeMs);
		// #1093: lookup surfaces the entry's original `scannedAt` so a cache-hit
		// footer reconcile can stamp `touchedAt` at observation time. #1095: it also
		// surfaces the content `binding`.
		expect(ctx.lookup(filePath, "all|")).toMatchObject({
			diagnostics: [],
			count: 0,
			scannedAt: expect.any(Number),
		});
	});

	// #2300: an end-to-end proof that `record`'s sizeBytes reaches
	// `isEntryFresh` through `lookup` — a same-mtime-bucket external rewrite
	// that changes the file's length must invalidate a real context's cache.
	it("a same-mtime-bucket external rewrite with a different size invalidates the recorded entry", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		// Pin the mtime up front so the rewrite below can be forced back to it.
		// `stat.mtimeMs` below is the round-tripped value, not the nominal one:
		// `mtimeMs` is derived from a nanosecond timestamp, so a whole-ms Date
		// can come back as e.g. 1787865854006.999 on ext4.
		const pinnedMtimeMs = Date.now();
		fs.utimesSync(filePath, new Date(pinnedMtimeMs), new Date(pinnedMtimeMs));
		const ctx = unchangedCacheContext(tmp);
		const stat = fs.statSync(filePath);
		ctx.record(filePath, "all|", [], stat.mtimeMs, undefined, stat.size);
		expect(ctx.lookup(filePath, "all|")).toBeDefined();

		// Rewrite with different-length content, forced back to the SAME mtime
		// the entry was recorded against.
		fs.writeFileSync(filePath, "const a = 22222222222;\n");
		fs.utimesSync(filePath, new Date(pinnedMtimeMs), new Date(pinnedMtimeMs));
		expect(fs.statSync(filePath).mtimeMs).toBe(stat.mtimeMs);
		expect(fs.statSync(filePath).size).not.toBe(stat.size);

		expect(ctx.lookup(filePath, "all|")).toBeUndefined();
	});

	it("does not discard a stamped cache entry when touch changes only mtime", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		const original = fs.statSync(filePath);
		const ctx = unchangedCacheContext(tmp);
		ctx.record(
			filePath,
			"all|",
			[],
			original.mtimeMs,
			hashFileBytes(filePath),
			original.size,
		);

		const touchedAt = original.mtimeMs + 1000;
		fs.utimesSync(filePath, new Date(touchedAt), new Date(touchedAt));

		expect(ctx.lookup(filePath, "all|")).toBeDefined();
	});

	it("a lookup under a DIFFERENT scopeKey never sees an entry recorded under another scope", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		const ctx = unchangedCacheContext(tmp);
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		// Recorded under the workspace-sweep scope (excludes opengrep)...
		ctx.record(filePath, buildScopeKey("all", ["opengrep"]), [], mtimeMs);
		// ...must not satisfy a lookup under the lsp_diagnostics batch scope
		// (no exclusions) — different coverage, must not cross-serve.
		expect(ctx.lookup(filePath, buildScopeKey("all"))).toBeUndefined();
	});

	it("persists across context instances (round-trips through disk)", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const diag = [
			{
				severity: 1 as const,
				message: "boom",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
				serverId: "typescript",
			},
		];

		const first = unchangedCacheContext(tmp);
		first.record(filePath, "all|", diag, mtimeMs);
		first.persist();

		const second = unchangedCacheContext(tmp);
		expect(second.lookup(filePath, "all|")).toMatchObject({
			diagnostics: diag,
			count: 1,
			scannedAt: expect.any(Number),
		});
	});

	// #1095: the lookup surfaces a content binding — a recorded fingerprint lets a
	// later lookup verify against disk beyond the mtime proxy.
	it("lookup binding is 'unknown' for an entry recorded without a contentHash", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		const ctx = unchangedCacheContext(tmp);
		ctx.record(filePath, "all|", [], fs.statSync(filePath).mtimeMs);
		expect(ctx.lookup(filePath, "all|")?.binding.boundToCurrentDisk).toBe(
			"unknown",
		);
	});

	it("lookup binding is 'true' when the recorded contentHash matches current disk bytes", () => {
		const filePath = path.join(tmp, "a.ts");
		const content = "const a = 1;\n";
		fs.writeFileSync(filePath, content);
		const ctx = unchangedCacheContext(tmp);
		ctx.record(
			filePath,
			"all|",
			[],
			fs.statSync(filePath).mtimeMs,
			hashDiagnosticContent(content),
		);
		expect(ctx.lookup(filePath, "all|")?.binding.boundToCurrentDisk).toBe(true);
	});

	it("lookup binding is 'false' when the recorded contentHash does not match current disk (content check beats mtime)", () => {
		const filePath = path.join(tmp, "a.ts");
		const onDisk = "const a = 1;\n";
		fs.writeFileSync(filePath, onDisk);
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		const ctx = unchangedCacheContext(tmp);
		// Record at the CURRENT mtime (so the exact-mtime freshness gate passes) but
		// with a fingerprint of DIFFERENT bytes — modelling a file whose content
		// diverged from what the cached diagnostics were computed against without an
		// mtime bump the freshness gate would otherwise catch. The binding is then
		// the only signal that catches the divergence.
		ctx.record(
			filePath,
			"all|",
			[],
			mtimeMs,
			hashDiagnosticContent("const a = 999;\n"),
		);
		const hit = ctx.lookup(filePath, "all|");
		expect(hit).toBeDefined();
		expect(hit?.binding.boundToCurrentDisk).toBe(false);
	});

	it("persist() is a no-op (never throws, never writes) when nothing was recorded", () => {
		const ctx = unchangedCacheContext(tmp);
		expect(() => ctx.persist()).not.toThrow();
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();
	});

	it("carries over untouched pre-existing entries when a later context only records a different file", () => {
		const fileA = path.join(tmp, "a.ts");
		const fileB = path.join(tmp, "b.ts");
		fs.writeFileSync(fileA, "const a = 1;\n");
		fs.writeFileSync(fileB, "const b = 1;\n");

		const first = unchangedCacheContext(tmp);
		first.record(fileA, "all|", [], fs.statSync(fileA).mtimeMs);
		first.persist();

		const second = unchangedCacheContext(tmp);
		second.record(fileB, "all|", [], fs.statSync(fileB).mtimeMs);
		second.persist();

		const third = unchangedCacheContext(tmp);
		expect(third.lookup(fileA, "all|")).toBeDefined();
		expect(third.lookup(fileB, "all|")).toBeDefined();
	});
});

// #1793: the #1786 review's F4 residual — a CLEAN entry recorded while a
// reverse-dependency index was available replayed on a later, index-less
// session used to fall back to mtime-only with no dependency check at all.
// Persisting whether dependency knowledge was available AT RECORD TIME lets
// `isEntryFresh` refuse to serve such an entry via the weaker check just
// because the CURRENT session happens to be cold.
describe("dependency-index availability persisted on the entry (#1793)", () => {
	// A snapshot with `files[key].imports` defined makes
	// `loadReverseDependencyIndexFromSnapshot` resolve non-null AND puts THIS
	// key into `index.imports` (see `buildReverseDependencyIndexFromSnapshot`)
	// — the file is actually covered by the index, not merely "an index of
	// some kind exists this session".
	function seedProjectSnapshotCoveringFile(
		cwd: string,
		filePath: string,
	): void {
		const key = cacheKeyFor(filePath);
		saveProjectSnapshot(cwd, {
			version: PROJECT_SNAPSHOT_VERSION,
			projectRoot: cwd,
			generatedAt: new Date().toISOString(),
			seq: 1,
			files: {
				[key]: { path: key, mtimeMs: 0, size: 0, imports: [], lastSeq: 0 },
			},
			symbols: {},
			reverseDeps: {},
			cachedExports: [],
		});
	}

	// #1793 review F2: an index exists this session (some OTHER file is
	// covered), but NOT for the file under test — the out-of-snapshot shape
	// the review flagged. `getImports` masks this with `?? []`, so a
	// context-level ("was ANY index loaded") stamp would wrongly claim
	// dependency knowledge for a file the index never actually saw.
	function seedProjectSnapshotNotCoveringFile(cwd: string): void {
		saveProjectSnapshot(cwd, {
			version: PROJECT_SNAPSHOT_VERSION,
			projectRoot: cwd,
			generatedAt: new Date().toISOString(),
			seq: 1,
			files: {
				"/some/other/file.ts": {
					path: "/some/other/file.ts",
					mtimeMs: 0,
					size: 0,
					imports: [],
					lastSeq: 0,
				},
			},
			symbols: {},
			reverseDeps: {},
			cachedExports: [],
		});
	}

	it("record() stamps depIndexAtScan=true when THIS FILE is covered by the reverse-deps index", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		seedProjectSnapshotCoveringFile(tmp, filePath);

		const ctx = unchangedCacheContext(tmp);
		ctx.record(filePath, "all|", [], fs.statSync(filePath).mtimeMs);
		ctx.persist();

		const persisted = loadWorkspaceDiagnosticsCache(tmp);
		expect(persisted?.entries[cacheKeyFor(filePath)]?.depIndexAtScan).toBe(
			true,
		);
	});

	// Red on the context-level-stamp version of the fix (#1793 review F2): a
	// whole-cwd index existing does NOT mean this specific file's clean claim
	// was ever cross-checked against dependencies.
	it("record() stamps depIndexAtScan=false when an index exists but does not cover this file", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		seedProjectSnapshotNotCoveringFile(tmp);

		const ctx = unchangedCacheContext(tmp);
		ctx.record(filePath, "all|", [], fs.statSync(filePath).mtimeMs);
		ctx.persist();

		const persisted = loadWorkspaceDiagnosticsCache(tmp);
		expect(persisted?.entries[cacheKeyFor(filePath)]?.depIndexAtScan).toBe(
			false,
		);
	});

	it("record() stamps depIndexAtScan=false when no reverse-deps index is available this session", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		// No project snapshot seeded: this session is cold, same as today.

		const ctx = unchangedCacheContext(tmp);
		ctx.record(filePath, "all|", [], fs.statSync(filePath).mtimeMs);
		ctx.persist();

		const persisted = loadWorkspaceDiagnosticsCache(tmp);
		expect(persisted?.entries[cacheKeyFor(filePath)]?.depIndexAtScan).toBe(
			false,
		);
	});

	// Red on pre-fix code: a clean entry recorded WITH dependency knowledge
	// used to serve on a later, index-less session via the mtime-only
	// fallback with no dependency check at all.
	it("a CLEAN entry recorded WITH dependency knowledge does not serve on a later dep-index-less session", () => {
		const filePath = path.join(tmp, "clean.ts");
		fs.writeFileSync(filePath, "export const a = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		saveWorkspaceDiagnosticsCache(tmp, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheKeyFor(filePath)]: {
					diagnostics: [],
					count: 0,
					mtimeMs,
					scannedAt: Date.now(),
					scopeKey: "all|",
					diskStamp: "unchanged",
					depIndexAtScan: true,
				},
			},
		});

		// This session has no project snapshot: cold, so getImports() is
		// undefined for every file — the exact state the entry's depIndexAtScan
		// says it should NOT be trusted to serve through.
		const ctx = unchangedCacheContext(tmp);
		expect(ctx.lookup(filePath, "all|")).toBeUndefined();
	});

	it("a CLEAN entry recorded WITHOUT dependency knowledge keeps serving via mtime-only (unchanged residual)", () => {
		const filePath = path.join(tmp, "clean.ts");
		fs.writeFileSync(filePath, "export const a = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		saveWorkspaceDiagnosticsCache(tmp, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheKeyFor(filePath)]: {
					diagnostics: [],
					count: 0,
					mtimeMs,
					scannedAt: Date.now(),
					scopeKey: "all|",
					diskStamp: "unchanged",
					depIndexAtScan: false,
				},
			},
		});

		const ctx = unchangedCacheContext(tmp);
		expect(ctx.lookup(filePath, "all|")).toBeDefined();
	});

	it("emits a bounded record when a dep-index-cold refusal fires", async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		const logLatency = vi.fn();
		vi.doMock("../../../clients/latency-logger.js", async (importOriginal) => ({
			...(await importOriginal<Record<string, unknown>>()),
			logLatency,
		}));
		const cacheModule =
			await import("../../../clients/lsp/workspace-diagnostics-cache.js");

		const filePath = path.join(tmp, "clean.ts");
		fs.writeFileSync(filePath, "export const a = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		cacheModule.saveWorkspaceDiagnosticsCache(tmp, {
			version: cacheModule.WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheModule.cacheKeyFor(filePath)]: {
					diagnostics: [],
					count: 0,
					mtimeMs,
					scannedAt: Date.now(),
					scopeKey: "all|",
					diskStamp: "unchanged",
					depIndexAtScan: true,
				},
			},
		});

		const ctx = cacheModule.createWorkspaceDiagnosticsCacheContext(
			tmp,
			unchangedStamp(tmp),
		);
		ctx.lookup(filePath, "all|");
		ctx.persist();
		// A second persist() must not double-report.
		ctx.persist();

		const records = logLatency.mock.calls
			.map((call) => call[0])
			.filter(
				(record: any) =>
					record?.phase === "lsp_workspace_diagnostics_cache_expiry",
			);
		expect(records).toHaveLength(1);
		expect(records[0].metadata.depIndexColdRefusals).toBe(1);
		vi.doUnmock("../../../clients/latency-logger.js");
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
	});

	// #1793 review F3 (Probe D shape): both `record()` call sites
	// (`clients/lsp/index.ts`, `tools/lsp-diagnostics.ts`) skip recording an
	// UNCONFIRMED (timed-out/errored) touch result. A refusal that only
	// REFUSES without evicting the entry would leave that same stale,
	// depIndexAtScan:true entry sitting in the persisted cache forever, to be
	// refused (and its file force-re-touched) again on every later cold
	// sweep — paying the touch's timeout budget every single time, when
	// pre-fix it served instantly. Simulates that exact caller behavior: look
	// up (refused), then persist WITHOUT ever calling `record()` for the file
	// (the caller's `continue` on `timedOut`/`error`).
	it("deletes a cold-refused entry so an UNCONFIRMED forced re-touch does not leave it to be refused forever", () => {
		const filePath = path.join(tmp, "clean.ts");
		fs.writeFileSync(filePath, "export const a = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		saveWorkspaceDiagnosticsCache(tmp, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheKeyFor(filePath)]: {
					diagnostics: [],
					count: 0,
					mtimeMs,
					scannedAt: Date.now(),
					scopeKey: "all|",
					diskStamp: "unchanged",
					depIndexAtScan: true,
				},
			},
		});

		const first = unchangedCacheContext(tmp);
		expect(first.lookup(filePath, "all|")).toBeUndefined();
		// The caller's forced re-touch "times out": it never calls record()
		// for this file, exactly like the `continue` on `result.timedOut` in
		// both real call sites.
		first.persist();

		const persisted = loadWorkspaceDiagnosticsCache(tmp);
		expect(persisted?.entries[cacheKeyFor(filePath)]).toBeUndefined();

		// A second, later cold sweep sees a plain cache miss (genuinely
		// uncached), not a refusal — same one-touch-per-sweep cost an
		// always-uncached file already pays, not a compounding cost.
		const second = unchangedCacheContext(tmp);
		expect(second.lookup(filePath, "all|")).toBeUndefined();
	});

	it("heals once a re-touch DOES confirm, even under the same cold session", () => {
		const filePath = path.join(tmp, "clean.ts");
		fs.writeFileSync(filePath, "export const a = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;
		saveWorkspaceDiagnosticsCache(tmp, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheKeyFor(filePath)]: {
					diagnostics: [],
					count: 0,
					mtimeMs,
					scannedAt: Date.now(),
					scopeKey: "all|",
					diskStamp: "unchanged",
					depIndexAtScan: true,
				},
			},
		});

		const ctx = unchangedCacheContext(tmp);
		expect(ctx.lookup(filePath, "all|")).toBeUndefined();
		// This time the forced re-touch DOES confirm — the caller calls
		// record() with a fresh result, same as a successful touchFile.
		ctx.record(filePath, "all|", [], mtimeMs);
		ctx.persist();

		const persisted = loadWorkspaceDiagnosticsCache(tmp);
		// Re-recorded under THIS (still cold) session's own knowledge: false,
		// not the stale true it replaced — so the next lookup fails open to
		// mtime-only again instead of refusing, and serves instantly.
		expect(persisted?.entries[cacheKeyFor(filePath)]?.depIndexAtScan).toBe(
			false,
		);
		expect(unchangedCacheContext(tmp).lookup(filePath, "all|")).toBeDefined();
	});
});

// #1814: the #1800/#1793 review's probe F — a narrower, per-file gap
// `isEntryFresh`'s own dependency loop left open, distinct from the
// whole-session-absent case #1793/#1800 closed. `getImports` used to mask
// "this file is absent from an otherwise-present reverse-deps index" with
// `?? []`, so `isEntryFresh`'s loop iterated zero times over the coerced
// empty array and returned fresh — indistinguishable from a file the index
// actually confirmed has zero imports. A session WITH a warm index
// (`hasDepKnowledge` true for SOME file, so #1793's whole-session refusal
// never fires) could still fail-open per-file for a file outside that
// index's own coverage, with no signal at all.
describe("per-file dependency-index coverage in isEntryFresh (#1814)", () => {
	function seedSnapshotCovering(cwd: string, coveredKey: string): void {
		saveProjectSnapshot(cwd, {
			version: PROJECT_SNAPSHOT_VERSION,
			projectRoot: cwd,
			generatedAt: new Date().toISOString(),
			seq: 1,
			files: {
				[coveredKey]: {
					path: coveredKey,
					mtimeMs: 0,
					size: 0,
					imports: [],
					lastSeq: 0,
				},
			},
			symbols: {},
			reverseDeps: {},
			cachedExports: [],
		});
	}

	// Probe F shape: a warm session's index covered g.ts, stamping
	// depIndexAtScan: true. A LATER session's index exists (so
	// `hasDepKnowledge` is true for other.ts and #1793's whole-session
	// refusal doesn't fire) but covers only other.ts, not g.ts.
	it("does not serve a CLEAN entry whose file is absent from an otherwise-present index (probe F)", () => {
		const gPath = path.join(tmp, "g.ts");
		fs.writeFileSync(gPath, "export const g = 1;\n");
		const mtimeMs = fs.statSync(gPath).mtimeMs;
		saveWorkspaceDiagnosticsCache(tmp, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheKeyFor(gPath)]: {
					diagnostics: [],
					count: 0,
					mtimeMs,
					scannedAt: Date.now(),
					scopeKey: "all|",
					diskStamp: "unchanged",
					depIndexAtScan: true,
				},
			},
		});
		seedSnapshotCovering(tmp, cacheKeyFor(path.join(tmp, "other.ts")));

		const ctx = unchangedCacheContext(tmp);
		expect(ctx.lookup(gPath, "all|")).toBeUndefined();
	});

	// Mutation-proof the accepted, unchanged case: a file the CURRENT index
	// actually covers, with zero imports recorded, still serves — the fix
	// must distinguish "uncovered" from "covered, zero imports", not just
	// refuse every depIndexAtScan:true entry outright.
	it("still serves a CLEAN entry whose file the CURRENT index confirms has zero imports", () => {
		const gPath = path.join(tmp, "g.ts");
		fs.writeFileSync(gPath, "export const g = 1;\n");
		const mtimeMs = fs.statSync(gPath).mtimeMs;
		saveWorkspaceDiagnosticsCache(tmp, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheKeyFor(gPath)]: {
					diagnostics: [],
					count: 0,
					mtimeMs,
					scannedAt: Date.now(),
					scopeKey: "all|",
					diskStamp: "unchanged",
					depIndexAtScan: true,
				},
			},
		});
		seedSnapshotCovering(tmp, cacheKeyFor(gPath));

		const ctx = unchangedCacheContext(tmp);
		expect(ctx.lookup(gPath, "all|")).toBeDefined();
	});

	// Mutation-proof the eviction extension: a refusal-without-eviction fix
	// (returning undefined from isEntryFresh alone, without widening the
	// `lookup` eviction condition) leaves the stale entry on disk to be
	// refused — and its file force-re-touched — again on every later cold
	// sweep, exactly the repeat-cost #1793 review F3 flagged for the
	// whole-session case. This proves the SAME idiom applies here.
	it("evicts (not just refuses) a per-file-uncovered depIndexAtScan:true entry", () => {
		const gPath = path.join(tmp, "g.ts");
		fs.writeFileSync(gPath, "export const g = 1;\n");
		const mtimeMs = fs.statSync(gPath).mtimeMs;
		saveWorkspaceDiagnosticsCache(tmp, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheKeyFor(gPath)]: {
					diagnostics: [],
					count: 0,
					mtimeMs,
					scannedAt: Date.now(),
					scopeKey: "all|",
					diskStamp: "unchanged",
					depIndexAtScan: true,
				},
			},
		});
		seedSnapshotCovering(tmp, cacheKeyFor(path.join(tmp, "other.ts")));

		const ctx = unchangedCacheContext(tmp);
		expect(ctx.lookup(gPath, "all|")).toBeUndefined();
		ctx.persist();

		const persisted = loadWorkspaceDiagnosticsCache(tmp);
		expect(persisted?.entries[cacheKeyFor(gPath)]).toBeUndefined();
	});

	// The refusal population widens (same `depIndexColdRefusals` metric,
	// same latency.log record #1800 introduced) to also count the per-file
	// case, not just the whole-session-absent one.
	it("counts a per-file-uncovered refusal in the same depIndexColdRefusals telemetry as a whole-session refusal", async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		const logLatency = vi.fn();
		vi.doMock("../../../clients/latency-logger.js", async (importOriginal) => ({
			...(await importOriginal<Record<string, unknown>>()),
			logLatency,
		}));
		const cacheModule =
			await import("../../../clients/lsp/workspace-diagnostics-cache.js");

		const gPath = path.join(tmp, "g.ts");
		fs.writeFileSync(gPath, "export const g = 1;\n");
		const mtimeMs = fs.statSync(gPath).mtimeMs;
		cacheModule.saveWorkspaceDiagnosticsCache(tmp, {
			version: cacheModule.WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheModule.cacheKeyFor(gPath)]: {
					diagnostics: [],
					count: 0,
					mtimeMs,
					scannedAt: Date.now(),
					scopeKey: "all|",
					diskStamp: "unchanged",
					depIndexAtScan: true,
				},
			},
		});
		seedSnapshotCovering(
			tmp,
			cacheModule.cacheKeyFor(path.join(tmp, "other.ts")),
		);

		const ctx = cacheModule.createWorkspaceDiagnosticsCacheContext(
			tmp,
			unchangedStamp(tmp),
		);
		ctx.lookup(gPath, "all|");
		ctx.persist();

		const records = logLatency.mock.calls
			.map((call) => call[0])
			.filter(
				(record: any) =>
					record?.phase === "lsp_workspace_diagnostics_cache_expiry",
			);
		expect(records).toHaveLength(1);
		expect(records[0].metadata.depIndexColdRefusals).toBe(1);
		vi.doUnmock("../../../clients/latency-logger.js");
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
	});
});

// --- runWorkspaceDiagnostics end-to-end cache behavior ---
// Mirrors tests/clients/lsp/sweep-warmup.test.ts's fixture style: a fake
// single-server client whose `waitForDiagnostics` calls are countable, so a
// second sweep's call count directly proves whether the cache short-circuited
// the per-file touch loop.

const { getServersForFileWithConfig, createLSPClient } = vi.hoisted(() => ({
	getServersForFileWithConfig: vi.fn(),
	createLSPClient: vi.fn(),
}));
vi.mock("../../../clients/lsp/client.js", async (importOriginal) => ({
	...(await importOriginal()),
	createLSPClient,
}));

import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";

function makeTsServer(root: string, id = "typescript", extension = ".ts") {
	return {
		id,
		name: id,
		extensions: [extension],
		idleEviction: "resident",
		root: async () => root,
		spawn: vi.fn(async () => ({ process: {}, source: "test" })),
	};
}

function makeFakeClient(
	root: string,
	serverId = "typescript",
	shutdown: () => Promise<void> = async () => {},
) {
	const waitCalls: Array<{ filePath: string; ms: number }> = [];
	return {
		client: {
			isAlive: () => true,
			isDocumentOpen: () => true,
			shutdown,
			getWorkspaceDiagnosticsSupport: () => ({
				advertised: false,
				mode: "push-only" as const,
				diagnosticProviderKind: "none",
			}),
			getOperationSupport: () => ({}),
			serverId,
			root,
			notify: {
				announceCreated: () => undefined,
				open: vi.fn(async () => {}),
			},
			waitForDiagnostics: vi.fn(async (filePath: string, ms: number) => {
				waitCalls.push({ filePath, ms });
				return undefined;
			}),
			getDiagnostics: vi.fn(() => []),
		},
		waitCalls,
	};
}

describe("runWorkspaceDiagnostics cache integration (#671)", () => {
	let tmpSweep: string;
	const services: LSPService[] = [];
	const shutdownServices = async (): Promise<void> => {
		await Promise.all(services.splice(0).map((service) => service.shutdown()));
	};

	beforeEach(async () => {
		vi.resetModules();
		// Two module instances are live in this describe: the dynamic import
		// below (fresh after the reset) and the static `LSPService` above.
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		_setServersForFileForTests(getServersForFileWithConfig);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		tmpSweep = setupTestEnvironment("pi-lens-lsp-sweep-cache-").tmpDir;
		fs.mkdirSync(path.join(tmpSweep, ".pi-lens"));
	});
	afterEach(async () => {
		await cleanupTestEnvironmentsDrained("pi-lens-lsp-sweep-cache-", {
			beforeDrain: shutdownServices,
		});
	});

	it("a second identical sweep performs zero fresh diagnostics-wait calls (full cache hit)", async () => {
		const names = ["a.ts", "b.ts", "c.ts"];
		for (const n of names) {
			fs.writeFileSync(path.join(tmpSweep, n), "const z = 1;\n");
		}
		const tsServer = makeTsServer(tmpSweep);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".ts") ? [tsServer] : [],
		);
		const { client, waitCalls } = makeFakeClient(tmpSweep);
		createLSPClient.mockResolvedValue(client);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		services.push(service);

		const first = await service.runWorkspaceDiagnostics(tmpSweep, {
			diskStamp: unchangedStamp(tmpSweep),
		});
		expect(first.length).toBe(3);
		const callsAfterFirstSweep = waitCalls.length;
		expect(callsAfterFirstSweep).toBeGreaterThan(0);

		const second = await service.runWorkspaceDiagnostics(tmpSweep, {
			diskStamp: unchangedStamp(tmpSweep),
		});
		expect(second.length).toBe(3);
		// No new diagnostics-wait round trips — every file was served from cache.
		expect(waitCalls.length).toBe(callsAfterFirstSweep);
	});

	it("drain waits for an in-flight LSP shutdown before fixture cleanup", async () => {
		let releaseShutdown!: () => void;
		const shutdownGate = new Promise<void>((resolve) => {
			releaseShutdown = resolve;
		});
		let shutdownSettled = false;
		const tsServer = makeTsServer(tmpSweep);
		getServersForFileWithConfig.mockReturnValue([tsServer]);
		const { client } = makeFakeClient(tmpSweep, "typescript", async () => {
			await shutdownGate;
			shutdownSettled = true;
		});
		createLSPClient.mockResolvedValue(client);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		services.push(service);
		fs.writeFileSync(path.join(tmpSweep, "held.ts"), "const held = 1;\n");
		await service.runWorkspaceDiagnostics(tmpSweep, {
			diskStamp: unchangedStamp(tmpSweep),
		});
		const shutdown = shutdownServices();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(shutdownSettled).toBe(false);
		releaseShutdown();
		await shutdown;
		expect(shutdownSettled).toBe(true);
	});

	it("freshly touches an uncovered language instead of serving its cache entry", async () => {
		const file = path.join(tmpSweep, "main.py");
		fs.writeFileSync(file, "value = 1\n");
		const pythonServer = makeTsServer(tmpSweep, "python", ".py");
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".py") ? [pythonServer] : [],
		);
		const { client, waitCalls } = makeFakeClient(tmpSweep, "python");
		createLSPClient.mockResolvedValue(client);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		services.push(service);
		await service.runWorkspaceDiagnostics(tmpSweep, {
			files: [file],
			diskStamp: unchangedStamp(tmpSweep),
		});
		const callsAfterFirstSweep = waitCalls.length;
		const touchFile = vi.spyOn(service, "touchFile");

		await service.runWorkspaceDiagnostics(tmpSweep, {
			files: [file],
			diskStamp: unchangedStamp(tmpSweep),
		});

		// Python is an LSP-backed language, but this fixture has no import-facts
		// coverage. The scoped cache entry is therefore ineligible on repeat.
		expect(waitCalls.length).toBeGreaterThanOrEqual(callsAfterFirstSweep);
		expect(touchFile).toHaveBeenCalledWith(
			file,
			expect.any(String),
			expect.objectContaining({ source: "lens_diagnostics_full" }),
		);
	});

	// The file changes after the sweep's disk stamp was read (#6547).
	it("a changed file still gets a fresh touch on the second sweep; unchanged siblings stay cached", async () => {
		const names = ["a.ts", "b.ts", "c.ts"];
		for (const n of names) {
			fs.writeFileSync(path.join(tmpSweep, n), "const z = 1;\n");
		}
		const tsServer = makeTsServer(tmpSweep);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".ts") ? [tsServer] : [],
		);
		const { client, waitCalls } = makeFakeClient(tmpSweep);
		createLSPClient.mockResolvedValue(client);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		services.push(service);

		await service.runWorkspaceDiagnostics(tmpSweep, {
			diskStamp: unchangedStamp(tmpSweep),
		});
		const callsAfterFirstSweep = waitCalls.length;

		// Mutate one file — bump its mtime forward so the cache treats it as
		// changed regardless of filesystem mtime-resolution granularity.
		const changed = path.join(tmpSweep, "a.ts");
		fs.writeFileSync(changed, "const z = 2;\n");
		const future = new Date(Date.now() + 60_000);
		fs.utimesSync(changed, future, future);

		await service.runWorkspaceDiagnostics(tmpSweep, {
			diskStamp: unchangedStamp(tmpSweep),
		});
		// Exactly one new wait call (for the single changed file) — the other
		// two unchanged files were served from cache again.
		expect(waitCalls.length).toBe(callsAfterFirstSweep + 1);
		expect(waitCalls[waitCalls.length - 1]?.filePath).toBe(changed);
	});

	it("does not replay a cached result when the scoped dependency touch cap trips (#2817 round 2 F2)", async () => {
		const importer = path.join(tmpSweep, "importer.ts");
		const dependencies = Array.from({ length: 40 }, (_, i) =>
			path.join(tmpSweep, `dep-${i}.ts`),
		);
		fs.writeFileSync(importer, "export const importer = 1;\n");
		for (const dependency of dependencies)
			fs.writeFileSync(dependency, "export const dependency = 1;\n");
		const importerStat = fs.statSync(importer);
		const stale: WorkspaceDiagnosticsCacheEntry["diagnostics"][number] = {
			severity: 1,
			message: "stale cached diagnostic",
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			},
			serverId: "typescript",
		};
		saveProjectSnapshot(tmpSweep, {
			version: PROJECT_SNAPSHOT_VERSION,
			projectRoot: tmpSweep,
			generatedAt: new Date().toISOString(),
			seq: 1,
			files: {
				[cacheKeyFor(importer)]: {
					path: importer,
					mtimeMs: importerStat.mtimeMs,
					size: importerStat.size,
					imports: dependencies,
					lastSeq: 1,
				},
			},
			symbols: {},
			reverseDeps: {},
			cachedExports: [],
		});
		saveWorkspaceDiagnosticsCache(tmpSweep, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheKeyFor(importer)]: {
					diagnostics: [stale],
					count: 1,
					mtimeMs: importerStat.mtimeMs,
					scannedAt: Date.now() + 60_000,
					diskStamp: "unchanged",
					scopeKey: buildScopeKey("all", ["opengrep"]),
					depIndexAtScan: true,
				},
			},
		});
		const tsServer = makeTsServer(tmpSweep);
		getServersForFileWithConfig.mockReturnValue([tsServer]);
		const { client } = makeFakeClient(tmpSweep);
		createLSPClient.mockResolvedValue(client);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		services.push(service);
		for (const dependency of dependencies) {
			await service.touchFile(
				dependency,
				await fs.promises.readFile(dependency, "utf8"),
				{
					diagnostics: "none",
					clientScope: "primary",
					source: "lsp_test_setup",
				},
			);
		}
		const result = await service.runWorkspaceDiagnostics(tmpSweep, {
			diskStamp: unchangedStamp(tmpSweep),
			files: [importer],
		});
		// The requested-file result must not be the stale cached diagnostic.
		expect(result.flatMap((entry) => entry.diagnostics)).not.toEqual(
			expect.arrayContaining([stale]),
		);
	});

	it("freshly scans an admissible cached TypeScript file absent from importer facts (#2817 F3/F6)", async () => {
		const file = path.join(tmpSweep, "uncovered.ts");
		fs.writeFileSync(file, "export const uncovered = 1;\n");
		const stat = fs.statSync(file);
		saveProjectSnapshot(tmpSweep, {
			version: PROJECT_SNAPSHOT_VERSION,
			projectRoot: tmpSweep,
			generatedAt: new Date().toISOString(),
			seq: 1,
			files: {
				[cacheKeyFor(path.join(tmpSweep, "other.ts"))]: {
					path: path.join(tmpSweep, "other.ts"),
					mtimeMs: 0,
					size: 0,
					imports: [],
					lastSeq: 1,
				},
			},
			symbols: {},
			reverseDeps: {},
			cachedExports: [],
		});
		saveWorkspaceDiagnosticsCache(tmpSweep, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheKeyFor(file)]: {
					diagnostics: [
						{
							severity: 1,
							message: "stale uncovered diagnostic",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 1 },
							},
							serverId: "typescript",
						},
					],
					count: 1,
					mtimeMs: stat.mtimeMs,
					scannedAt: Date.now(),
					scopeKey: buildScopeKey("all", ["opengrep"]),
					diskStamp: "unchanged",
					// The cache entry is otherwise admissible. The missing
					// `imports[file]` key is the uncovered-facts condition this
					// guard prevents from being served as a confirmed hit.
					depIndexAtScan: false,
				},
			},
		});
		const tsServer = makeTsServer(tmpSweep);
		getServersForFileWithConfig.mockReturnValue([tsServer]);
		const { client, waitCalls } = makeFakeClient(tmpSweep);
		createLSPClient.mockResolvedValue(client);
		const cacheContext = unchangedCacheContext(tmpSweep);
		expect(
			cacheContext.lookup(file, buildScopeKey("all", ["opengrep"])),
		).toBeDefined();
		expect(cacheContext.importsFor(file)).toBeUndefined();
		const result = await new LSPService().runWorkspaceDiagnostics(tmpSweep, {
			diskStamp: unchangedStamp(tmpSweep),
			files: [file],
		});
		expect(waitCalls.some((call) => call.filePath === file)).toBe(true);
		expect(result.flatMap((entry) => entry.diagnostics)).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({ message: "stale uncovered diagnostic" }),
			]),
		);
	});

	// #1095 (P2-1): the SERVICE sweep must apply the same content-binding gate the
	// tools/lsp-diagnostics.ts sibling site does — both share cache entries under
	// the same scopeKey, so a hash-bearing entry whose bytes diverged WITHOUT an
	// mtime bump (exactly what contentHash exists to catch) must not be replayed as
	// confirmed via mode=full.
	it("does NOT serve a cached entry whose contentHash mismatches disk under a matching mtime (P2-1 binding gate)", async () => {
		const file = path.join(tmpSweep, "a.ts");
		fs.writeFileSync(file, "const z = 1;\n");
		const mtimeMs = fs.statSync(file).mtimeMs;
		// Pre-seed a v2 cache entry under the SERVICE sweep scope with a fingerprint
		// of DIFFERENT bytes but the CURRENT mtime: the exact-mtime freshness gate
		// passes, so only the content binding can catch the divergence.
		const scopeKey = buildScopeKey("all", ["opengrep"]);
		saveWorkspaceDiagnosticsCache(tmpSweep, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheKeyFor(file)]: {
					diagnostics: [],
					count: 0,
					mtimeMs,
					scannedAt: Date.now(),
					scopeKey,
					diskStamp: "unchanged",
					contentHash: hashDiagnosticContent("const z = 999;\n"),
				},
			},
		});

		const tsServer = makeTsServer(tmpSweep);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".ts") ? [tsServer] : [],
		);
		const { client, waitCalls } = makeFakeClient(tmpSweep);
		createLSPClient.mockResolvedValue(client);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		services.push(service);

		await service.runWorkspaceDiagnostics(tmpSweep, {
			diskStamp: unchangedStamp(tmpSweep),
		});
		// The mismatched entry was NOT served — a.ts (the only file) fell through to
		// a fresh touch. A served cache hit would have produced zero wait calls.
		expect(waitCalls.length).toBeGreaterThan(0);
	});

	it("re-collects a provenance-less v2 entry instead of replaying it (#2776)", async () => {
		// First, since it starts the session clock: an older entry is refused for that.
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const file = path.join(tmpSweep, "a.ts");
		fs.writeFileSync(file, "const z = 1;\n");
		const stat = fs.statSync(file);
		saveWorkspaceDiagnosticsCache(tmpSweep, {
			version: 2,
			entries: {
				[cacheKeyFor(file)]: {
					diagnostics: [
						{
							severity: 1,
							message: "old primary finding",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 1 },
							},
						},
					],
					count: 1,
					mtimeMs: stat.mtimeMs,
					scannedAt: Date.now(),
					diskStamp: "unchanged",
					scopeKey: buildScopeKey("all", ["opengrep"]),
				},
			},
		});

		const tsServer = makeTsServer(tmpSweep);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".ts") ? [tsServer] : [],
		);
		const { client, waitCalls } = makeFakeClient(tmpSweep);
		createLSPClient.mockResolvedValue(client);
		const service = new LSPService();
		services.push(service);
		await service.runWorkspaceDiagnostics(tmpSweep, {
			diskStamp: unchangedStamp(tmpSweep),
		});

		expect(waitCalls.length).toBeGreaterThan(0);
		const callsAfterMigration = waitCalls.length;
		expect(loadWorkspaceDiagnosticsCache(tmpSweep)?.version).toBe(
			WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
		);
		await service.runWorkspaceDiagnostics(tmpSweep, {
			diskStamp: unchangedStamp(tmpSweep),
		});
		expect(waitCalls.length).toBe(callsAfterMigration);
	});
});

// #1239: the save path routes through writeFileAtomic. Its bestEffort default
// swallows write failures, which would silently break persist()'s contract
// that a failed write leaves `dirty` set so the NEXT sweep retries — the
// save must pass bestEffort: false so the failure reaches persist()'s catch.
describe("persist() write-failure retry (#1239)", () => {
	it("a failed atomic write keeps the entry dirty and the next persist() retries it", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;

		// Occupy the cache file's target path with a DIRECTORY: the atomic
		// tmp-write-then-rename cannot replace a directory on any OS, so the
		// save deterministically fails without mocks.
		const target = path.join(
			getProjectDataDir(tmp),
			"cache",
			"lsp-workspace-diagnostics.json",
		);
		fs.mkdirSync(target, { recursive: true });

		const ctx = unchangedCacheContext(tmp);
		ctx.record(filePath, "all|", [], mtimeMs);
		// The failure is contained (sweeps never fail on cache writes)...
		expect(() => ctx.persist()).not.toThrow();
		expect(loadWorkspaceDiagnosticsCache(tmp)).toBeUndefined();

		// ...but it must NOT count as success: clear the obstruction and the
		// SAME context's next persist() must still write the entry. Pre-fix,
		// bestEffort swallowed the failure, `dirty` was cleared, and this
		// second persist() was a silent no-op.
		fs.rmdirSync(target);
		ctx.persist();
		const persisted = loadWorkspaceDiagnosticsCache(tmp);
		expect(persisted?.entries[cacheKeyFor(filePath)]).toMatchObject({
			mtimeMs,
			scopeKey: "all|",
			diskStamp: "unchanged",
		});
	});
});

// #1669 review F1: `workspace/diagnostic/refresh` used to clear the cache at
// the per-LSP-server `state.root`, which a monorepo/multi-root project can
// nest BELOW the real sweep cwd — the clear missed the actual cache file.
// `clearAllWorkspaceDiagnosticsCaches` instead drops every cwd this process
// has ever created a `createWorkspaceDiagnosticsCacheContext` for.
describe("clearAllWorkspaceDiagnosticsCaches (#1669 review F1)", () => {
	it("clears every cwd a sweep has registered, not just one", () => {
		const projectA = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-cache-a-"));
		const projectB = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-cache-b-"));
		fs.mkdirSync(path.join(projectA, ".pi-lens"));
		fs.mkdirSync(path.join(projectB, ".pi-lens"));
		try {
			const fileA = path.join(projectA, "a.ts");
			const fileB = path.join(projectB, "b.ts");
			// Two independent sweeps, mirroring two projects a single LSP process
			// might route files through (e.g. two roots resolved by the SAME
			// language server key in a multi-root workspace).
			const ctxA = unchangedCacheContext(projectA);
			ctxA.record(fileA, "all|", [], 1);
			ctxA.persist();
			const ctxB = unchangedCacheContext(projectB);
			ctxB.record(fileB, "all|", [], 1);
			ctxB.persist();

			expect(
				Object.keys(loadWorkspaceDiagnosticsCache(projectA)?.entries ?? {}),
			).toHaveLength(1);
			expect(
				Object.keys(loadWorkspaceDiagnosticsCache(projectB)?.entries ?? {}),
			).toHaveLength(1);

			// A refresh at a THIRD root (e.g. `state.root` for a per-server
			// identity that is neither project's cwd) must still clear both —
			// clearing only `state.root` (the pre-fix behavior) would clear
			// nothing here at all.
			clearAllWorkspaceDiagnosticsCaches();

			expect(
				Object.keys(loadWorkspaceDiagnosticsCache(projectA)?.entries ?? {}),
			).toHaveLength(0);
			expect(
				Object.keys(loadWorkspaceDiagnosticsCache(projectB)?.entries ?? {}),
			).toHaveLength(0);
		} finally {
			removeTempDirSync(projectA);
			removeTempDirSync(projectB);
		}
	});
});

// #1669 review F2: `createWorkspaceDiagnosticsCacheContext` loads the cache
// ONCE at the start of a sweep, and `persist()` blind-overwrites the whole
// map at the end. A `workspace/diagnostic/refresh` landing mid-sweep used to
// be silently undone the moment that sweep's own (now-stale) in-memory copy
// was written back — the exact staleness class #1669 exists to close.
describe("createWorkspaceDiagnosticsCacheContext persist() vs. a mid-sweep clear (#1669 review F2)", () => {
	it("drops a stale persist() once clearWorkspaceDiagnosticsCache raced it, instead of resurrecting the cleared entries", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;

		// A sweep starts and loads the (currently empty) cache.
		const ctx = unchangedCacheContext(tmp);
		// Mid-sweep, a server-initiated refresh clears the on-disk cache —
		// e.g. because a project-wide config change made everything the sweep
		// is about to record stale.
		clearWorkspaceDiagnosticsCache(tmp);
		// The sweep, unaware of the refresh, finishes and writes back what it
		// computed BEFORE the refresh landed.
		ctx.record(filePath, "all|", [], mtimeMs);
		ctx.persist();

		// The refresh's clear must win: nothing from the stale in-memory copy
		// may resurrect on disk. Pre-fix, this assertion would see 1 entry —
		// the sweep's persist() overwrote the clear.
		expect(
			Object.keys(loadWorkspaceDiagnosticsCache(tmp)?.entries ?? {}),
		).toHaveLength(0);
	});

	it("still persists normally when no clear raced the sweep", () => {
		const filePath = path.join(tmp, "a.ts");
		fs.writeFileSync(filePath, "const a = 1;\n");
		const mtimeMs = fs.statSync(filePath).mtimeMs;

		const ctx = unchangedCacheContext(tmp);
		ctx.record(filePath, "all|", [], mtimeMs);
		ctx.persist();

		expect(
			Object.keys(loadWorkspaceDiagnosticsCache(tmp)?.entries ?? {}),
		).toHaveLength(1);
	});
});
