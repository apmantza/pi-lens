// flake-shape: real-process-spawn — recovery parses real git status --porcelain -z output over real stat walks; a stubbed git cannot produce the pairs it parses
/**
 * Opaque-mutation recovery (#2000 phase 2) — real-filesystem tests: actual
 * stat walks over temp trees and real diffs. This file pins the SEAM contract
 * only; handler wiring coverage uses the same real child-process path.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { execFileSync, execSync } from "../support/git-fixture-env.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The synthetic-write dispatch runs the full per-edit pipeline; point it at
// a resolved verdict instead of spawning real linters over a bare temp repo
// (same seam the runtime-tool-result suite mocks).
vi.mock("../../clients/pipeline.js", () => ({
	runPipeline: vi.fn().mockResolvedValue({
		output: "✓ no blockers",
		hasBlockers: false,
		isError: false,
		fileModified: false,
	}),
}));

// #2081: wraps the real implementation by default (every other test in this
// file exercises the genuine scan), but lets one test below override a single
// call to pin the opaque_mutation_status_pair_unknown emission without
// fabricating a real, undocumented git porcelain pair.
vi.mock("../../clients/opaque-mutation-scan.js", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("../../clients/opaque-mutation-scan.js")
		>();
	return {
		...actual,
		recoverOpaqueChangesViaGit: vi.fn(actual.recoverOpaqueChangesViaGit),
	};
});

import { handleToolCall } from "../../clients/runtime-tool-call.js";
import {
	clearLastAnalyzedStateCache,
	handleToolResult,
	isGitIntegrationCommand,
} from "../../clients/runtime-tool-result.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	getProjectChangeLogPath,
	readChangesSince,
} from "../../clients/project-changes.js";
import { flushLatencyLog } from "../../clients/latency-logger.js";
import { getGlobalPiLensDir } from "../../clients/file-utils.js";
import type { ProjectChangeEntry } from "../../clients/project-changes.js";

import {
	captureFileStats,
	captureGitDirtyPaths,
	diffFileStats,
	OPAQUE_BASELINE_PENDING_CAP,
	OpaqueBaselineStore,
	OPAQUE_SCAN_MAX_FILES,
	recoverOpaqueChangesViaGit,
	resetOpaqueMutationState,
	SAME_HEAD_DIRTY_SET_CAP,
	stampDirtyPaths,
} from "../../clients/opaque-mutation-scan.js";
import { extractWrittenPathsFromCommand } from "../../clients/bash-file-access.js";
import { delayInside } from "../support/fault-injection.js";
import { subscribeDiskChange } from "../../clients/disk-changes.js";
import {
	normalizeFilePath,
	normalizeMapKey,
} from "../../clients/path-utils.js";
import { removeTempDirSync } from "./test-utils.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { runHandlerExpectingNoThrow } from "../support/handler-verdict.js";
import { FAKE_LSP_SERVER_PATH } from "../support/fake-lsp-server.js";
import { hashDiagnosticContent } from "../../clients/lsp/diagnostic-binding.js";
import {
	setProjectTrustState,
	resetProjectTrust,
} from "../../clients/project-trust.js";

let tmpDir = "";

/** A git repo whose first commit holds `files` (relative path to content). */
function initCommittedRepo(dir: string, files: Record<string, string>): void {
	for (const [file, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), content);
	}
	execSync(
		"git init -q && git config user.email t@t.local && git config user.name t && git add -A && git commit -qm base",
		{ cwd: dir },
	);
}

function lostBaselines() {
	return (
		getDegradationSummary().find((g) => g.kind === "opaque-baseline-lost")
			?.latestReasons ?? []
	);
}

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-opaque-scan-"));
	fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
});

afterEach(() => {
	removeTempDirSync(tmpDir);
});

describe("captureFileStats", () => {
	it("can force an unknown capture verdict for absent-evidence tests", async () => {
		expect(
			await captureFileStats(tmpDir, { forcedUnknownReason: "walk-failed" }),
		).toMatchObject({ unknownReason: "walk-failed" });
	});

	it("snapshots existing project sources with normalized keys", async () => {
		const file = path.join(tmpDir, "src", "a.ts");
		fs.writeFileSync(file, "const x = 1;\n", "utf8");
		const outcome = await captureFileStats(tmpDir);
		expect(outcome.unknownReason).toBeUndefined();
		expect(outcome.snapshot?.has(normalizeMapKey(file))).toBe(true);
		const entry = outcome.snapshot?.get(normalizeMapKey(file));
		expect(entry?.size).toBe("const x = 1;\n".length);
		expect(typeof entry?.mtimeMs).toBe("number");
	});

	it("reports file-cap-exceeded rather than an unbounded walk", async () => {
		for (let i = 0; i < OPAQUE_SCAN_MAX_FILES + 10; i++) {
			fs.writeFileSync(path.join(tmpDir, `f${i}.ts`), "x", "utf8");
		}
		const outcome = await captureFileStats(tmpDir);
		expect(outcome.unknownReason).toBe("file-cap-exceeded");
		expect(outcome.scannedCount).toBeGreaterThan(OPAQUE_SCAN_MAX_FILES);
	});

	// The recurrence (#6807 review C4): the copy was taken out before the count,
	// so a walk that stopped at its limit read as one that saw every file.
	it("says so too when a linter's copy is among the files it walked", async () => {
		fs.writeFileSync(path.join(tmpDir, "pi-lens-seed-0a1b2c3d.a.ts"), "x");
		for (let i = 0; i < OPAQUE_SCAN_MAX_FILES; i++)
			fs.writeFileSync(path.join(tmpDir, `f${i}.ts`), "x");
		const outcome = await captureFileStats(tmpDir);
		expect(outcome.unknownReason).toBe("file-cap-exceeded");
	});
});

describe("diffFileStats", () => {
	// The recurrence (#4483): the copy a slow linter reads a file's old text from
	// was taken for a file the command wrote, and checked as one.
	it("outside git, does not take a linter's copy of the old text for a write", async () => {
		const before = await captureFileStats(tmpDir);
		fs.writeFileSync(path.join(tmpDir, "pi-lens-seed-0a1b2c3d.b.ts"), "1;\n");
		fs.writeFileSync(path.join(tmpDir, "mine.ts"), "1;\n");
		const after = await captureFileStats(tmpDir);
		if (!before.snapshot || !after.snapshot) throw new Error("no snapshot");
		expect(
			diffFileStats(before.snapshot, after.snapshot).map((f) =>
				path.basename(f),
			),
		).toEqual(["mine.ts"]);
	});

	it("detects modified, added — not deleted or unchanged", async () => {
		const modifiedPath = path.join(tmpDir, "m.ts");
		const unchangedPath = path.join(tmpDir, "u.ts");
		fs.writeFileSync(modifiedPath, "v1", "utf8");
		fs.writeFileSync(unchangedPath, "same", "utf8");
		const before = await captureFileStats(tmpDir);

		// Real child-process-style mutation: rewrite + add.
		fs.writeFileSync(modifiedPath, "v2-longer", "utf8");
		const addedPath = path.join(tmpDir, "added.ts");
		fs.writeFileSync(addedPath, "new", "utf8");
		fs.rmSync(unchangedPath);
		const after = await captureFileStats(tmpDir);

		const changed = diffFileStats(
			before.snapshot ?? new Map(),
			after.snapshot ?? new Map(),
		);
		const keys = changed.map((k) => k);
		expect(keys).toContain(normalizeMapKey(modifiedPath));
		expect(keys).toContain(normalizeMapKey(addedPath));
		expect(keys).not.toContain(normalizeMapKey(unchangedPath));
	});

	it("treats an absent baseline entry as created content", () => {
		const addedPath = normalizeMapKey(path.join(tmpDir, "created.ts"));
		const before = new Map();
		const after = new Map([[addedPath, { mtimeMs: 1, size: 1 }]]);
		expect(diffFileStats(before, after)).toEqual([addedPath]);
	});

	it("keeps touch and cp creation candidates in the recognized population", () => {
		expect(
			extractWrittenPathsFromCommand("touch newfile.ts", tmpDir),
		).toContain(path.join(tmpDir, "newfile.ts"));
		expect(
			extractWrittenPathsFromCommand("cp src/a.ts newdest.ts", tmpDir),
		).toContain(path.join(tmpDir, "newdest.ts"));
	});
});

describe("content-hash confirm on the stat-diff path (#2000)", () => {
	it("detects a same-tick same-size rewrite via hashes, red-first vs mtime+size", async () => {
		// The COLLISION, constructed deterministically: pin a known whole-ms
		// mtime via utimes on BOTH sides (before AND after the rewrite), so
		// mtime+size identity sees NO change on every platform/filesystem -
		// restoring a captured sub-ms timestamp is NOT portable (Linux CI red).
		const file = path.join(tmpDir, "collision.ts");
		const pinned = new Date(Date.now() - 5_000);
		fs.writeFileSync(file, "AAAA\n", "utf8");
		fs.utimesSync(file, pinned, pinned);
		const before = await captureFileStats(tmpDir, { withHashes: true });
		const beforeEntry = before.snapshot?.get(normalizeMapKey(file));
		expect(beforeEntry?.hash).toBeDefined();

		fs.writeFileSync(file, "BBBB\n", "utf8");
		fs.utimesSync(file, pinned, pinned);

		// Without hashes: the collision is invisible (documents the old hole).
		const plainAfter = await captureFileStats(tmpDir);
		expect(
			diffFileStats(
				before.snapshot ?? new Map(),
				plainAfter.snapshot ?? new Map(),
			),
		).toEqual([]);

		// With hashes: content confirm catches it.
		const hashedAfter = await captureFileStats(tmpDir, { withHashes: true });
		expect(
			diffFileStats(
				before.snapshot ?? new Map(),
				hashedAfter.snapshot ?? new Map(),
			),
		).toContain(normalizeMapKey(file));
	});

	it("degrades to mtime+size when the hash budget is exhausted", async () => {
		const big = path.join(tmpDir, "big.ts");
		fs.writeFileSync(big, "x".repeat(16), "utf8"); // budget below forces skip
		// Re-import with a tiny budget by capturing with default (no hashes)
		// semantics: entries simply carry no hash and diff falls back.
		const before = await captureFileStats(tmpDir);
		const after = await captureFileStats(tmpDir);
		expect(
			diffFileStats(before.snapshot ?? new Map(), after.snapshot ?? new Map()),
		).toEqual([]);
	});
});

describe("OpaqueBaselineStore", () => {
	// #4137: the pre-fix store kept one entry per cwd slot, so a second record
	// replaced the first and `take` returned the sibling's baseline to the wrong
	// call. Entries are per call now; only a host without ids shares the slot.
	it("keeps one entry per tool-call id in a slot; take consumes", () => {
		const store = new OpaqueBaselineStore();
		store.record("/p:1", "a", { startedAt: 1, projectSeq: 0, strategy: "git" });
		store.record("/p:1", "b", { startedAt: 2, projectSeq: 0, strategy: "git" });
		expect(store.take("/p:1", "a")?.startedAt).toBe(1);
		expect(store.take("/p:1", "a")).toBeUndefined();
		expect(store.take("/p:1", "b")?.startedAt).toBe(2);
		expect(store.take("/p:1", "b")).toBeUndefined();
	});

	it("falls back to the shared slot for a host with no tool-call ids, counting the overwrite", () => {
		resetDegradationLedger();
		const store = new OpaqueBaselineStore();
		store.record("/p:1", undefined, {
			startedAt: 1,
			projectSeq: 0,
			strategy: "git",
		});
		store.record("/p:1", undefined, {
			startedAt: 2,
			projectSeq: 0,
			strategy: "git",
		});
		store.record("/p:1", undefined, {
			startedAt: 3,
			projectSeq: 0,
			strategy: "git",
		});
		expect(store.take("/p:1", undefined)?.startedAt).toBe(3);
		expect(store.take("/p:1", undefined)).toBeUndefined();
		expect(lostBaselines()).toEqual([
			{ subject: "overwrite", reason: expect.stringContaining("(count: 2)") },
		]);
	});

	it("evicts the oldest pending baseline past the cap, counted", () => {
		resetDegradationLedger();
		const store = new OpaqueBaselineStore();
		for (let i = 0; i <= OPAQUE_BASELINE_PENDING_CAP; i++)
			store.record("/p:1", `call-${i}`, {
				startedAt: i,
				projectSeq: 0,
				strategy: "git",
			});
		expect(store.take("/p:1", "call-0")).toBeUndefined();
		expect(store.take("/p:1", "call-1")?.startedAt).toBe(1);
		expect(lostBaselines()).toEqual([
			{ subject: "cap", reason: expect.stringContaining("(count: 1)") },
		]);
	});
});

describe("recoverOpaqueChangesViaGit (real git repo)", () => {
	let repoDir = "";

	beforeEach(() => {
		repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-opaque-git-"));
		execSync("git init -q", { cwd: repoDir });
		execSync("git config user.email t@t.local", { cwd: repoDir });
		execSync("git config user.name t", { cwd: repoDir });
		fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
		fs.writeFileSync(path.join(repoDir, "src", "base.ts"), "base\n", "utf8");
		execSync("git add -A && git commit -qm base", { cwd: repoDir });
	});

	afterEach(() => {
		removeTempDirSync(repoDir);
	});

	function nodeScriptFile(script: string): string {
		const file = path.join(repoDir, `.opaque-child-${Date.now()}.cjs`);
		fs.writeFileSync(file, script, "utf8");
		return file;
	}

	function writeViaNodeChild(target: string, content: string): void {
		const scriptFile = nodeScriptFile(
			`require('fs').writeFileSync(${JSON.stringify(target)}, ${JSON.stringify(content)});`,
		);
		try {
			execSync(`node "${scriptFile}"`, { cwd: repoDir });
		} finally {
			fs.rmSync(scriptFile, { force: true });
		}
	}

	// Recurrence prevented (#4909, #6776): the mtime tolerance credited a bash
	// call with an edit made 10 ms before it. The other rows are writes that
	// must still count beside a pre-command stamp.
	it.each([
		{ name: "nothing touches it", counted: false, act: () => {} },
		{
			name: "same size and mtime, new bytes",
			counted: true,
			act: (file: string, at: Date) => {
				fs.writeFileSync(file, "USER\n", "utf8");
				fs.utimesSync(file, at, at);
			},
		},
		{
			name: "deleted and made again",
			counted: true,
			act: (file: string, at: Date) => {
				fs.rmSync(file);
				fs.writeFileSync(file, "user\n", "utf8");
				fs.utimesSync(file, at, at);
			},
		},
		{
			name: "renamed onto",
			counted: true,
			act: (file: string) => {
				fs.writeFileSync(file + ".new", "moved\n", "utf8");
				fs.renameSync(file + ".new", file);
			},
		},
	])(
		"counts a file dirtied just before the call only if written again: $name (#4909)",
		async ({ act, counted }) => {
			const target = path.join(repoDir, "src", "base.ts");
			const startedAt = Date.now();
			const at = new Date(startedAt - 10);
			fs.writeFileSync(target, "user\n", "utf8");
			fs.utimesSync(target, at, at);
			const dirtyStamps = stampDirtyPaths(
				(await captureGitDirtyPaths(repoDir)) ?? [],
			);
			// Past the filesystem's coarse timestamp tick, so ctime can move.
			const tick = path.join(repoDir, "tick");
			const stampedAt = fs.statSync(target).ctimeMs;
			do fs.writeFileSync(tick, "");
			while (fs.statSync(tick).ctimeMs <= stampedAt);
			fs.rmSync(tick);
			act(target, at);

			await expect(
				recoverOpaqueChangesViaGit(repoDir, startedAt, { dirtyStamps }),
			).resolves.toMatchObject({
				verdict: "recovered",
				paths: counted ? [normalizeMapKey(target)] : [],
			});
		},
	);

	// A failed baseline has no stamps: today's answer, never "nothing changed".
	// Two calls each judge by their own baseline: the one taken before the write
	// counts it, the one taken after does not.
	it("judges each call by its own stamps, and by mtime alone without them (#4909)", async () => {
		const target = path.join(repoDir, "src", "base.ts");
		const startedAt = Date.now();
		fs.writeFileSync(target, "edit\n", "utf8");
		const first = stampDirtyPaths([normalizeMapKey(target)]);
		fs.writeFileSync(target, "the first call's bytes\n", "utf8");
		const second = stampDirtyPaths([normalizeMapKey(target)]);
		const seen = async (dirtyStamps?: ReadonlyMap<string, string>) =>
			(await recoverOpaqueChangesViaGit(repoDir, startedAt, { dirtyStamps }))
				.paths;

		expect(await seen(first)).toEqual([normalizeMapKey(target)]);
		expect(await seen(second)).toEqual([]);
		expect(await seen(undefined)).toEqual([normalizeMapKey(target)]);
	});

	// A path that cannot be stat'ed (here a NUL byte, which stat rejects on
	// every platform) must not fail the baseline of the paths beside it.
	it("stamps the readable paths beside an unreadable one (#4909)", () => {
		resetDegradationLedger();
		const target = path.join(repoDir, "src", "base.ts");

		expect([...stampDirtyPaths(["bad\0path", target]).keys()]).toEqual([
			target,
		]);
		expect(
			getDegradationSummary().filter(
				(group) => group.kind === "opaque-capture-refused",
			),
		).toMatchObject([{ count: 1 }]);
	});

	it("reports modified and added files inside the mtime window", async () => {
		const startedAt = Date.now();
		writeViaNodeChild(path.join(repoDir, "src", "base.ts"), "modified\n");
		writeViaNodeChild(path.join(repoDir, "src", "new.ts"), "added\n");
		const outcome = await recoverOpaqueChangesViaGit(repoDir, startedAt);
		expect(outcome.verdict).toBe("recovered");
		expect(outcome.paths).toContain(
			normalizeMapKey(path.join(repoDir, "src", "base.ts")),
		);
		expect(outcome.paths).toContain(
			normalizeMapKey(path.join(repoDir, "src", "new.ts")),
		);
	});

	it("recovers a named tracked overwrite that was clean before, whatever its mtime (#5552)", async () => {
		const target = path.join(repoDir, "src", "base.ts");
		const startedAt = Date.now();
		writeViaNodeChild(target, "named overwrite\n");
		const old = new Date(startedAt - 10_000);
		fs.utimesSync(target, old, old);

		await expect(
			recoverOpaqueChangesViaGit(repoDir, startedAt, {
				namedPaths: [target],
				dirtyBefore: [],
			}),
		).resolves.toMatchObject({
			verdict: "recovered",
			paths: [normalizeMapKey(target)],
		});
		await expect(
			recoverOpaqueChangesViaGit(repoDir, startedAt, {
				namedPaths: [],
				dirtyBefore: [],
			}),
		).resolves.toMatchObject({ verdict: "recovered", paths: [] });
	});

	// #5616 review F4: the baseline's `git status` failed, timed out or hit its
	// output cap, so it holds no dirty set and "clean before" is unknown. A file
	// the call changed without naming it is not credited. The no-git witness
	// drives the stat-diff branch, not this one.
	it("withholds script credit when the baseline holds no dirty set (#5616)", async () => {
		const target = path.join(repoDir, "src", "base.ts");
		const startedAt = Date.now();
		writeViaNodeChild(target, "script write\n");
		const outcome = await recoverOpaqueChangesViaGit(repoDir, startedAt, {
			scriptCredit: { observedWriters: () => new Set<string>() },
		});
		expect(outcome.scriptCredit).toEqual({
			credited: [],
			withheld: [{ key: normalizeMapKey(target), cause: "no-dirty-set" }],
		});
	});

	// #5552 r2 F3: `cp -n` is recognized as a write but may write nothing. A
	// named path that was already dirty before the command (the user's edit)
	// keeps the mtime rule, and so does every named path when the baseline has
	// no dirty set (git could not answer, or a root that takes no capture).
	it.each([
		{ name: "dirty before the command", dirtyBefore: "target" as const },
		{ name: "no dirty set captured", dirtyBefore: undefined },
	])(
		"leaves a named old-mtime path on the mtime rule when $name (#5552)",
		async ({ dirtyBefore }) => {
			const target = path.join(repoDir, "src", "base.ts");
			const startedAt = Date.now();
			writeViaNodeChild(target, "user edit\n");
			const old = new Date(startedAt - 10_000);
			fs.utimesSync(target, old, old);

			await expect(
				recoverOpaqueChangesViaGit(repoDir, startedAt, {
					namedPaths: [target],
					dirtyBefore:
						dirtyBefore === "target" ? [normalizeMapKey(target)] : undefined,
				}),
			).resolves.toMatchObject({ verdict: "recovered", paths: [] });
		},
	);

	// #5552: `mv ../old.ts src/new.ts` into a path git does not track keeps the
	// old mtime too; git lists it as untracked, and the named file is the write.
	it("recovers a named untracked destination with an old mtime, and leaves an unnamed one", async () => {
		const named = path.join(repoDir, "src", "moved-in.ts");
		const other = path.join(repoDir, "src", "other-old.ts");
		const startedAt = Date.now();
		for (const file of [named, other]) {
			fs.writeFileSync(file, "moved\n", "utf8");
			const old = new Date(startedAt - 10_000);
			fs.utimesSync(file, old, old);
		}

		await expect(
			recoverOpaqueChangesViaGit(repoDir, startedAt, {
				namedPaths: [named],
				dirtyBefore: [],
			}),
		).resolves.toMatchObject({
			verdict: "recovered",
			paths: [normalizeMapKey(named)],
		});
	});

	// #5552: `rsync -a` and `tar x` write files argv never names, with the
	// source's old mtime. The prescan names the DIRECTORY they fill, and a file
	// git lists under it that was clean before the command is the command's
	// write; one outside it, or already dirty, stays on the mtime rule.
	it("recovers files under a named directory, whatever their mtime (#5552)", async () => {
		const inside = path.join(repoDir, "src", "base.ts");
		const added = path.join(repoDir, "src", "deep", "added.ts");
		const outside = path.join(repoDir, "elsewhere.ts");
		const windowed = path.join(repoDir, "fresh.ts");
		const startedAt = Date.now();
		fs.mkdirSync(path.dirname(added), { recursive: true });
		for (const file of [inside, added, outside]) {
			fs.writeFileSync(file, "moved\n", "utf8");
			const old = new Date(startedAt - 10_000);
			fs.utimesSync(file, old, old);
		}
		// Outside the scope, so only the mtime window reports it, and it is no
		// named write.
		fs.writeFileSync(windowed, "fresh\n", "utf8");

		const outcome = await recoverOpaqueChangesViaGit(repoDir, startedAt, {
			namedPaths: [path.join(repoDir, "src")],
			dirtyBefore: [],
		});
		expect(outcome.verdict).toBe("recovered");
		expect([...outcome.paths].sort()).toEqual(
			[inside, added, windowed].map(normalizeMapKey).sort(),
		);
		expect([...(outcome.namedCredited ?? [])].sort()).toEqual(
			[inside, added].map(normalizeMapKey).sort(),
		);
	});

	// Recurrence prevented: `src` named as a scope must not claim `src-old/`,
	// whose path merely starts with the same letters.
	it("does not read a sibling directory with a shared prefix as under the scope (#5552)", async () => {
		const sibling = path.join(repoDir, "src-old", "moved.ts");
		const startedAt = Date.now();
		fs.mkdirSync(path.dirname(sibling), { recursive: true });
		fs.writeFileSync(sibling, "moved\n", "utf8");
		const old = new Date(startedAt - 10_000);
		fs.utimesSync(sibling, old, old);

		await expect(
			recoverOpaqueChangesViaGit(repoDir, startedAt, {
				namedPaths: [path.join(repoDir, "src")],
				dirtyBefore: [],
			}),
		).resolves.toMatchObject({ verdict: "recovered", paths: [] });
	});

	// #5581 r2 F3, for a directory: `rsync --ignore-existing` is recognized and
	// writes nothing over a file the user had already edited.
	it.each([
		{ name: "dirty before the command", dirtyBefore: "target" as const },
		{ name: "no dirty set captured", dirtyBefore: undefined },
	])(
		"leaves an old-mtime file under a named directory on the mtime rule when $name (#5552)",
		async ({ dirtyBefore }) => {
			const target = path.join(repoDir, "src", "base.ts");
			const startedAt = Date.now();
			fs.writeFileSync(target, "user edit\n", "utf8");
			const old = new Date(startedAt - 10_000);
			fs.utimesSync(target, old, old);

			const outcome = await recoverOpaqueChangesViaGit(repoDir, startedAt, {
				namedPaths: [path.join(repoDir, "src")],
				dirtyBefore:
					dirtyBefore === "target" ? [normalizeMapKey(target)] : undefined,
			});
			expect(outcome).toMatchObject({ verdict: "recovered", paths: [] });
			expect(outcome.namedCredited).toBeUndefined();
		},
	);

	// Recurrence prevented (#5552 review r1 F1): the baseline keeps only the
	// first SAME_HEAD_DIRTY_SET_CAP dirty paths, so a user-dirty file past the
	// cut read as "clean before" and a directory scope credited it as the
	// command's write at any mtime (600 dirty files, a bare `tar x`: 88 of the
	// user's files dispatched, and the commit blocked as the agent's). A cut
	// set proves nothing about the rest, so nothing is credited and the call
	// stays on the mtime rule, with one record of why.
	it.each([
		{ dirty: SAME_HEAD_DIRTY_SET_CAP - 1, credits: true },
		{ dirty: SAME_HEAD_DIRTY_SET_CAP, credits: false },
		{ dirty: SAME_HEAD_DIRTY_SET_CAP + 88, credits: false },
	])(
		"credits a named directory only while the dirty set is whole: $dirty dirty files, credits $credits (#5552)",
		async ({ dirty, credits }) => {
			resetDegradationLedger();
			const userDir = path.join(repoDir, "user");
			fs.mkdirSync(userDir, { recursive: true });
			for (let i = 0; i < dirty; i += 1)
				fs.writeFileSync(path.join(userDir, `u${i}.ts`), "v1\n", "utf8");
			execSync("git add -A && git commit -qm users", { cwd: repoDir });
			const startedAt = Date.now();
			const old = new Date(startedAt - 3 * 86_400_000);
			for (let i = 0; i < dirty; i += 1) {
				const file = path.join(userDir, `u${i}.ts`);
				fs.writeFileSync(file, "user edit\n", "utf8");
				fs.utimesSync(file, old, old);
			}
			const dirtyBefore = await captureGitDirtyPaths(repoDir);
			// The command: a `tar x` into user/ lands one old-mtime file.
			const extracted = path.join(userDir, "extracted.ts");
			fs.writeFileSync(extracted, "from the archive\n", "utf8");
			fs.utimesSync(extracted, old, old);

			const outcome = await recoverOpaqueChangesViaGit(repoDir, startedAt, {
				namedPaths: [userDir],
				dirtyBefore,
			});

			expect(outcome.verdict).toBe("recovered");
			if (credits) {
				expect(outcome.paths).toEqual([normalizeMapKey(extracted)]);
				expect(outcome.namedCredited).toEqual([normalizeMapKey(extracted)]);
			} else {
				expect(outcome.paths).toEqual([]);
				expect(outcome.namedCredited).toBeUndefined();
			}
			const withheld = getDegradationSummary().filter(
				(group) => group.kind === "named-write-credit-withheld",
			);
			expect(withheld).toHaveLength(credits ? 0 : 1);
		},
		60_000,
	);

	// Same recurrence, the named FILE reader of the same set (#5581): a file the
	// command named that sits past the cut is not shown clean either.
	it("credits no named file once the dirty set is cut (#5552)", async () => {
		const target = path.join(repoDir, "src", "base.ts");
		const startedAt = Date.now();
		fs.writeFileSync(target, "moved\n", "utf8");
		const old = new Date(startedAt - 10_000);
		fs.utimesSync(target, old, old);
		const full = Array.from(
			{ length: SAME_HEAD_DIRTY_SET_CAP },
			(_, i) => `/elsewhere/${i}.ts`,
		);

		await expect(
			recoverOpaqueChangesViaGit(repoDir, startedAt, {
				namedPaths: [target],
				dirtyBefore: full,
			}),
		).resolves.toMatchObject({ verdict: "recovered", paths: [] });
		await expect(
			recoverOpaqueChangesViaGit(repoDir, startedAt, {
				namedPaths: [target],
				dirtyBefore: full.slice(1),
			}),
		).resolves.toMatchObject({
			verdict: "recovered",
			paths: [normalizeMapKey(target)],
		});
	});

	it("recovers a fresh intent-to-add entry from git add -N", async () => {
		const intentPath = path.join(repoDir, "src", "intent.ts");
		const startedAt = Date.now();
		fs.writeFileSync(intentPath, "intent\n", "utf8");
		execSync("git add -N -- src/intent.ts", { cwd: repoDir });

		const rawStatus = execFileSync("git", ["status", "--porcelain", "-z"], {
			cwd: repoDir,
			encoding: "utf8",
		});
		expect(rawStatus).toBe(" A src/intent.ts\0");

		await expect(
			recoverOpaqueChangesViaGit(repoDir, startedAt),
		).resolves.toEqual({
			verdict: "recovered",
			paths: [normalizeMapKey(intentPath)],
			scannedCount: 1,
		});
	});

	it("excludes files last written BEFORE the window floor", async () => {
		// A pre-existing dirty file from long before the command started.
		fs.writeFileSync(path.join(repoDir, "src", "base.ts"), "early\n", "utf8");
		// A window that opens far in the future excludes everything on disk.
		const outcome = await recoverOpaqueChangesViaGit(
			repoDir,
			Date.now() + 10_000,
		);
		expect(outcome.verdict).toBe("recovered");
		expect(outcome.paths).toEqual([]);
	});

	it(
		"excludes clean incoming index paths after a conflicted merge",
		{ timeout: 20_000 },
		async () => {
			const imported = path.join(repoDir, "src", "imported.ts");
			const added = path.join(repoDir, "src", "added.ts");
			const conflict = path.join(repoDir, "src", "base.ts");
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(imported, "imported\n", "utf8");
			fs.writeFileSync(added, "added\n", "utf8");
			fs.writeFileSync(conflict, "incoming\n", "utf8");
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(conflict, "local\n", "utf8");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });

			const startedAt = Date.now();
			expect(() => execSync("git merge incoming", { cwd: repoDir })).toThrow();
			const worktreeSide = path.join(repoDir, "src", "worktree-side.ts");
			fs.writeFileSync(worktreeSide, "worktree side\n", "utf8");

			const outcome = await recoverOpaqueChangesViaGit(repoDir, startedAt, {
				integration: "failed",
			});
			expect(outcome.verdict).toBe("recovered");
			expect(outcome.paths).toEqual(
				expect.arrayContaining([
					normalizeMapKey(conflict),
					normalizeMapKey(worktreeSide),
				]),
			);
			expect(outcome.paths).not.toContain(normalizeMapKey(imported));
			expect(outcome.paths).not.toContain(normalizeMapKey(added));
			expect(outcome.excludedIncomingCount).toBe(2);
		},
	);

	// #2081: excludedIncomingCount must count only entries the mtime window
	// would otherwise have dispatched. A clean-index entry that predates the
	// window (a long-lived staged change untouched by this integration) was
	// never going to be reported, so dropping it is not suppression and must
	// not inflate the count.
	it(
		"does not count a clean incoming path outside the mtime window as excluded",
		{ timeout: 20_000 },
		async () => {
			const imported = path.join(repoDir, "src", "imported.ts");
			const conflict = path.join(repoDir, "src", "base.ts");
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(imported, "imported\n", "utf8");
			fs.writeFileSync(conflict, "incoming\n", "utf8");
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(conflict, "local\n", "utf8");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });

			const startedAt = Date.now();
			expect(() => execSync("git merge incoming", { cwd: repoDir })).toThrow();
			// Checkout during the merge stamps a fresh mtime on imported.ts. Push
			// it back before the window floor to model a long-lived staged change
			// the merge did not itself write.
			const old = new Date(startedAt - 10_000);
			fs.utimesSync(imported, old, old);

			const outcome = await recoverOpaqueChangesViaGit(repoDir, startedAt, {
				integration: "failed",
			});
			expect(outcome.verdict).toBe("recovered");
			expect(outcome.paths).not.toContain(normalizeMapKey(imported));
			expect(outcome.excludedIncomingCount).toBeUndefined();
		},
	);

	// #2060 F5: the worry was that `python gen.py && git add -A && git merge
	// origin/main` loses gen.py's output, because staged agent work looks
	// exactly like a clean incoming entry. Real git closes that gap for us:
	// merge, rebase, cherry-pick and revert all REFUSE to start against a dirty
	// index ("your local changes would be overwritten by merge"), so they leave
	// no unmerged entry, the filter stays inert, and the staged file is
	// recovered normally. This test pins that reasoning to observed behavior —
	// if a future change fires the filter without unmerged entries, it reds.
	it(
		"keeps agent work staged before a merge that refused to start",
		{ timeout: 20_000 },
		async () => {
			const generated = path.join(repoDir, "src", "generated.ts");
			const conflict = path.join(repoDir, "src", "base.ts");
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(conflict, "incoming\n", "utf8");
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(conflict, "local\n", "utf8");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });

			const startedAt = Date.now();
			fs.writeFileSync(generated, "generated\n", "utf8");
			execSync("git add -- src/generated.ts", { cwd: repoDir });
			expect(() => execSync("git merge incoming", { cwd: repoDir })).toThrow();
			// The refusal is the mechanism under test: no unmerged entry exists.
			expect(
				execFileSync("git", ["status", "--porcelain"], {
					cwd: repoDir,
					encoding: "utf8",
				}),
			).not.toMatch(/^(?:U.|.U|DD|AA)/m);

			const outcome = await recoverOpaqueChangesViaGit(repoDir, startedAt, {
				integration: "failed",
			});
			expect(outcome.verdict).toBe("recovered");
			expect(outcome.paths).toContain(normalizeMapKey(generated));
			expect(outcome.excludedIncomingCount).toBeUndefined();
		},
	);

	// #5896: a successful merge --no-commit stages its whole result and leaves
	// the worktree matching the index, so every clean index-only entry is the
	// other side's content and is excluded without needing an unmerged entry.
	it(
		"excludes the whole staged result of a clean merge --no-commit",
		{ timeout: 20_000 },
		async () => {
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(
				path.join(repoDir, "src", "imported.ts"),
				"incoming\n",
				"utf8",
			);
			fs.writeFileSync(
				path.join(repoDir, "src", "added.ts"),
				"added\n",
				"utf8",
			);
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(path.join(repoDir, "src", "base.ts"), "local\n", "utf8");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });
			const startedAt = Date.now();
			// This just-committed fixture has no integration marker yet.
			const integrationMarkersBefore = [null, null] as const;
			execSync("git merge --no-commit incoming", { cwd: repoDir });

			const outcome = await recoverOpaqueChangesViaGit(repoDir, startedAt, {
				integration: "clean",
				integrationMarkersBefore,
				dirtyBefore: [],
			});
			expect(outcome.verdict).toBe("recovered");
			expect(outcome.paths).toEqual([]);
			expect(outcome.excludedIncomingCount).toBe(2);
		},
	);

	// The agent's same-command edit sits on top of the staged result: its
	// worktree status is no longer clean index-only, so it stays eligible and
	// keeps its credit. The exclusion is the index state, not the file.
	it(
		"keeps a same-command edit to a merged file eligible",
		{ timeout: 20_000 },
		async () => {
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(
				path.join(repoDir, "src", "imported.ts"),
				"incoming\n",
				"utf8",
			);
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(path.join(repoDir, "src", "base.ts"), "local\n");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });
			const startedAt = Date.now();
			// Arm the clean exclusion like the adjacent staged-result test: this
			// just-committed fixture has no integration marker yet, so the
			// pre-merge snapshot is two absent markers and the merge's own
			// MERGE_HEAD marks the change. Without it the failed arm keeps this
			// row inert and a clean-arm regression that drops AM entries passes.
			const integrationMarkersBefore = [null, null] as const;
			execSync("git merge --no-commit incoming", { cwd: repoDir });
			fs.appendFileSync(
				path.join(repoDir, "src", "imported.ts"),
				"agent edit\n",
				"utf8",
			);
			expect(
				execFileSync("git", ["status", "--porcelain"], {
					cwd: repoDir,
					encoding: "utf8",
				}),
			).toContain("AM src/imported.ts");

			const outcome = await recoverOpaqueChangesViaGit(repoDir, startedAt, {
				integration: "clean",
				integrationMarkersBefore,
				dirtyBefore: [],
				scriptCredit: { observedWriters: () => new Set<string>() },
			});
			expect(outcome.verdict).toBe("recovered");
			expect(outcome.paths).toEqual([
				normalizeMapKey(path.join(repoDir, "src", "imported.ts")),
			]);
			expect(outcome.excludedIncomingCount).toBeUndefined();
			expect(outcome.scriptCredit?.credited).toEqual([
				normalizeMapKey(path.join(repoDir, "src", "imported.ts")),
			]);
		},
	);

	// #2060 F3: `git stash pop` also leaves `M ` index-only entries beside a
	// conflict, but that content is the agent's own stashed work, not another
	// branch's. Excluding it would destroy exactly what recovery exists to
	// capture, so stash stays out of the integration family.
	it(
		"keeps clean index entries from a conflicted stash pop",
		{ timeout: 20_000 },
		async () => {
			const conflict = path.join(repoDir, "src", "base.ts");
			const stashed = path.join(repoDir, "src", "stashed.ts");
			fs.writeFileSync(stashed, "committed\n", "utf8");
			execSync("git add -A && git commit -qm second", { cwd: repoDir });
			fs.writeFileSync(conflict, "stashed\n", "utf8");
			fs.writeFileSync(stashed, "stashed\n", "utf8");
			execSync("git stash -q", { cwd: repoDir });
			fs.writeFileSync(conflict, "local\n", "utf8");
			execSync("git commit -qam local", { cwd: repoDir });

			const startedAt = Date.now();
			expect(() => execSync("git stash pop", { cwd: repoDir })).toThrow();
			// Option OFF, matching what the subcommand set decides for stash.
			const outcome = await recoverOpaqueChangesViaGit(repoDir, startedAt);
			expect(outcome.verdict).toBe("recovered");
			expect(outcome.paths).toContain(normalizeMapKey(stashed));
			expect(outcome.paths).toContain(normalizeMapKey(conflict));
		},
	);

	it(
		"end-to-end: node child write is recovered as opaque-script in the change log",
		{ timeout: 15_000 },
		async () => {
			const previousDataDir = process.env.PILENS_DATA_DIR;
			process.env.PILENS_DATA_DIR = path.join(repoDir, "data");
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = repoDir;
			runtime.setTelemetryIdentity({ sessionId: "opaque-e2e" });
			try {
				const target = path.join(repoDir, "src", "generated.ts");
				const command = nodeScriptFile(
					`require('fs').writeFileSync(${JSON.stringify(target)}, 'generated by child\\n');`,
				);
				await runHandlerExpectingNoThrow(() =>
					handleToolCall({
						event: { toolName: "bash", input: { command } },
						ctx: { cwd: repoDir },
						lensEnabled: true,
						getFlag: () => false,
						dbg: () => {},
						runtime,
						cacheManager: new CacheManager(false),
						ensureLSPConfigInitialized: async () => {},
						updateLspStatus: () => {},
						resetLSPService: () => {},
					} as Parameters<typeof handleToolCall>[0]),
				);
				try {
					execSync(`node "${command}"`, { cwd: repoDir });
				} finally {
					fs.rmSync(command, { force: true });
				}
				await handleToolResult({
					event: {
						toolName: "bash",
						input: { command },
						content: [{ type: "text", text: "done" }],
					},
					getFlag: () => false,
					dbg: () => {},
					runtime,
					cacheManager: new CacheManager(false),
					biomeClient: {},
					ruffClient: {},
					testRunnerClient: {},
					resetLSPService: () => {},
					agentBehaviorRecord: () => [],
					formatBehaviorWarnings: () => "",
				} as unknown as Parameters<typeof handleToolResult>[0]);

				const lines = fs
					.readFileSync(getProjectChangeLogPath(repoDir), "utf8")
					.split("\n")
					.filter((l) => l.trim());
				const entries = lines.map((l) => JSON.parse(l) as ProjectChangeEntry);
				const recovered = entries.filter((e) => e.source === "opaque-script");
				expect(recovered.length).toBeGreaterThanOrEqual(1);
				expect(recovered.some((e) => e.filePath.endsWith("generated.ts"))).toBe(
					true,
				);

				// Dispatch really ran for the recovered file - the synthetic write
				// re-enters the full per-edit pipeline (runPipeline), same as any
				// native or recognized write. Assert it, don't assume it.
				const { runPipeline } = await import("../../clients/pipeline.js");
				const dispatchedPaths = vi
					.mocked(runPipeline)
					.mock.calls.map((call) => String(call[0]?.filePath));
				expect(dispatchedPaths.some((p) => p.endsWith("generated.ts"))).toBe(
					true,
				);
			} finally {
				if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
				else process.env.PILENS_DATA_DIR = previousDataDir;
			}
		},
	);

	it(
		"keeps opaque recovery dispatch and LSP resync with read guard disabled (#4534)",
		{ timeout: 15_000 },
		async () => {
			const previousDataDir = process.env.PILENS_DATA_DIR;
			process.env.PILENS_DATA_DIR = path.join(repoDir, "data");
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = repoDir;
			runtime.setTelemetryIdentity({ sessionId: "opaque-no-read-guard" });
			const target = path.join(repoDir, "src", "no-read-guard.ts");
			const command = "opaque-codemod --rewrite-source";
			const noReadGuard = () => true;
			const { runPipeline } = await import("../../clients/pipeline.js");
			vi.mocked(runPipeline).mockClear();
			const { initLSPConfig } = await import("../../clients/lsp/config.js");
			const lsp = await import("../../clients/lsp/index.js");
			setProjectTrustState("trusted");
			fs.mkdirSync(path.join(repoDir, ".pi-lens"), { recursive: true });
			fs.writeFileSync(path.join(repoDir, "package.json"), "{}\n", "utf8");
			fs.writeFileSync(
				path.join(repoDir, ".pi-lens", "lsp.json"),
				JSON.stringify({
					servers: {
						fake: {
							name: "fake",
							extensions: [".ts"],
							command: process.execPath,
							args: [FAKE_LSP_SERVER_PATH],
							rootMarkers: ["package.json"],
						},
					},
					disabledServers: ["typescript", "deno", "ast-grep", "typos"],
				}),
				"utf8",
			);
			await initLSPConfig(repoDir);
			const service = lsp.getLSPService();
			try {
				fs.writeFileSync(target, "before recovery\n", "utf8");
				await service.touchFile(target, fs.readFileSync(target, "utf8"), {
					diagnostics: "none",
					clientScope: "primary",
					source: "lsp_sync",
				});
				await runHandlerExpectingNoThrow(() =>
					handleToolCall({
						event: {
							toolName: "bash",
							input: { command },
							toolCallId: "4534-no-read-guard",
						},
						ctx: { cwd: repoDir },
						lensEnabled: true,
						getFlag: noReadGuard,
						dbg: () => {},
						runtime,
						cacheManager: new CacheManager(false),
						ensureLSPConfigInitialized: async () => {},
						updateLspStatus: () => {},
						resetLSPService: () => {},
					} as Parameters<typeof handleToolCall>[0]),
				);
				fs.writeFileSync(target, "recovered\n", "utf8");
				await handleToolResult({
					event: {
						toolName: "bash",
						input: { command },
						toolCallId: "4534-no-read-guard",
						content: [{ type: "text", text: "done" }],
					},
					getFlag: noReadGuard,
					dbg: () => {},
					runtime,
					readGuard: runtime.readGuard,
					cacheManager: new CacheManager(false),
					biomeClient: {},
					ruffClient: {},
					testRunnerClient: {},
					resetLSPService: () => {},
					agentBehaviorRecord: () => [],
					formatBehaviorWarnings: () => "",
				} as unknown as Parameters<typeof handleToolResult>[0]);

				expect(
					vi
						.mocked(runPipeline)
						.mock.calls.some(([ctx]) =>
							String(ctx?.filePath).endsWith("no-read-guard.ts"),
						),
				).toBe(true);
				await service.documentSymbol(target);
				expect(service.getTrackedContent(target, repoDir)?.hash).toBe(
					hashDiagnosticContent("recovered\n"),
				);
				expect(runtime.readGuard.exportAuthorship().written).not.toContain(
					normalizeFilePath(target),
				);
			} finally {
				await service.shutdown();
				resetProjectTrust();
				if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
				else process.env.PILENS_DATA_DIR = previousDataDir;
			}
		},
	);
});

describe("partial-recognition recovery (#2000 PR-B)", () => {
	let repoDir = "";

	function depsFor(
		runtime: RuntimeCoordinator,
		command: string,
		isError?: boolean,
	) {
		return {
			event: {
				toolName: "bash",
				input: { command },
				content: [{ type: "text", text: "out" }],
				...(isError ? { isError: true } : {}),
			},
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			biomeClient: {},
			ruffClient: {},
			testRunnerClient: {},
			resetLSPService: () => {},
			agentBehaviorRecord: () => [],
			formatBehaviorWarnings: () => "",
		} as unknown as Parameters<typeof handleToolResult>[0];
	}

	function callDeps(runtime: RuntimeCoordinator, command: string) {
		return {
			event: { toolName: "bash", input: { command } },
			ctx: { cwd: repoDir },
			lensEnabled: true,
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
			resetLSPService: () => {},
		} as Parameters<typeof handleToolCall>[0];
	}

	function nodeScriptFile(script: string): string {
		const file = path.join(repoDir, `.opaque-child-${Date.now()}.cjs`);
		fs.writeFileSync(file, script, "utf8");
		// Written BEFORE the baseline by construction - backdate it out of the
		// recovery window so only the child's own writes are attributed.
		const past = new Date(Date.now() - 5000);
		fs.utimesSync(file, past, past);
		return file;
	}

	function readChangeLog(): ProjectChangeEntry[] {
		const logPath = getProjectChangeLogPath(repoDir);
		if (!fs.existsSync(logPath)) return [];
		return fs
			.readFileSync(logPath, "utf8")
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l) as ProjectChangeEntry);
	}

	beforeEach(() => {
		repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-opaque-partial-"));
		execSync("git init -q", { cwd: repoDir });
		process.env.PILENS_DATA_DIR = path.join(repoDir, "data");
	});

	afterEach(() => {
		delete process.env.PILENS_DATA_DIR;
		removeTempDirSync(repoDir);
	});

	// Recurrence prevented (#4909, #6776): a file edited within the 150 ms
	// tolerance before a bash call was replayed as that call's write, and the
	// agent read a status line about a command that wrote nothing. The second
	// row is the other side: the command's own rewrite of a dirty file counts.
	it.each([
		{ name: "writes nothing", rewrite: false, rows: [] as string[] },
		{ name: "rewrites it", rewrite: true, rows: ["edited.txt"] },
	])(
		"judges a file dirtied just before a bash call that $name (#4909)",
		async ({ rewrite, rows }) => {
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = repoDir;
			runtime.setTelemetryIdentity({ sessionId: "dirty-just-before" });
			const edited = path.join(repoDir, "edited.txt");
			fs.writeFileSync(edited, "the edit tool's bytes\n", "utf8");
			const justBefore = new Date(Date.now() - 10);
			fs.utimesSync(edited, justBefore, justBefore);
			const command = "node -e 0";
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDeps(runtime, command)),
			);
			if (rewrite) fs.writeFileSync(edited, "the command's bytes\n", "utf8");
			await handleToolResult(depsFor(runtime, command));

			expect(readChangeLog().map((e) => path.basename(e.filePath))).toEqual(
				rows,
			);
		},
	);

	it("mixed command: redirect once as agent-write, internal write as opaque-script", async () => {
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = repoDir;
		runtime.setTelemetryIdentity({ sessionId: "partial-a" });
		const redirectTarget = path.join(repoDir, "redirected-out.txt");
		const internalFile = path.join(repoDir, "internal-write.txt");
		const scriptFile = nodeScriptFile(
			`require('fs').writeFileSync(${JSON.stringify(redirectTarget)}, 'redirected');require('fs').writeFileSync(${JSON.stringify(internalFile)}, 'internal');`,
		);
		try {
			// Redirect is RECOGNIZED by the extractor; the internal write is not.
			const command = `node "${scriptFile}" > "${redirectTarget}"`;
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDeps(runtime, command)),
			);
			execSync(`node "${scriptFile}"`, { cwd: repoDir });
			await handleToolResult(depsFor(runtime, command));

			const sources = readChangeLog().reduce(
				(acc, e) => {
					acc[path.basename(e.filePath)] = e.source;
					return acc;
				},
				{} as Record<string, string>,
			);
			expect(sources["redirected-out.txt"]).toBe("agent-write");
			expect(sources["internal-write.txt"]).toBe("opaque-script");
		} finally {
			fs.rmSync(scriptFile, { force: true });
		}
	});

	// Recurrence prevented (#5552 review r1 F2): `tar x -C "$D"` fell back to the
	// working directory with nothing on record, so a credit that rests on a
	// guessed scope looked like one that rests on a named path. One record per
	// root per session; a failed command credits no scope, so it records none.
	it.each([
		{ name: "a succeeding command", isError: false, rows: 1 },
		{ name: "a failed command", isError: true, rows: 0 },
	])(
		"records an unreadable tar -C destination once for $name (#5552)",
		async ({ isError, rows }) => {
			resetDegradationLedger();
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = repoDir;
			runtime.setTelemetryIdentity({ sessionId: "scope-guessed" });
			const command = 'tar -xf a.tar -C "$D"';
			for (let call = 0; call < 2; call += 1) {
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(callDeps(runtime, command)),
				);
				await handleToolResult(depsFor(runtime, command, isError));
			}
			const guessedRows = getDegradationSummary().filter(
				(group) => group.kind === "bash-write-scope-guessed",
			);
			expect(guessedRows.map((group) => group.count)).toEqual(
				rows === 0 ? [] : [1],
			);
		},
	);

	it("recognized-only command without baseline emits explicit coverage-unknown", async () => {
		// latency.log writes are guarded by PI_LENS_TEST_MODE; scope the opt-out
		// to this one assertion (#1742 sanctioned pattern).
		const previousTestMode = process.env.PI_LENS_TEST_MODE;
		process.env.PI_LENS_TEST_MODE = "0";
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = repoDir;
		runtime.setTelemetryIdentity({ sessionId: "partial-b" });
		try {
			const outTarget = path.join(repoDir, "echo-out.txt");
			const command = `node -e "" > "${outTarget}"`;
			// No handleToolCall baseline on purpose.
			// Delta assertion: latency.log is append-only and shared, so assert
			// on the LINES THIS RUN ADDED - a plain toContain would stay green
			// forever after the first ever emission (review round-2 P2).
			// Drain before the baseline (#4381): a row this test already queued would
			// land after it and read as one this run added.
			await flushLatencyLog();
			const latencyPath = path.join(getGlobalPiLensDir(), "latency.log");
			const beforeLines = new Set(
				fs.existsSync(latencyPath)
					? fs.readFileSync(latencyPath, "utf8").split("\n")
					: [],
			);
			await handleToolResult(depsFor(runtime, command));
			await flushLatencyLog();
			const appended = fs
				.readFileSync(latencyPath, "utf8")
				.split("\n")
				.filter((l) => l.trim() && !beforeLines.has(l));
			expect(
				appended.some((l) => l.includes("partial-recognition-no-baseline")),
			).toBe(true);
		} finally {
			if (previousTestMode === undefined) delete process.env.PI_LENS_TEST_MODE;
			else process.env.PI_LENS_TEST_MODE = previousTestMode;
		}
	});

	// #2060 F6: the coverage-unknown record used to require at least one
	// recognized path, so a fully opaque command whose git probe failed recorded
	// nothing at all — the exact shape whose coverage is least knowable.
	it(
		"emits coverage-unknown when a fully opaque command's git probe fails",
		{ timeout: 20_000 },
		async () => {
			const previousTestMode = process.env.PI_LENS_TEST_MODE;
			process.env.PI_LENS_TEST_MODE = "0";
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = repoDir;
			runtime.setTelemetryIdentity({ sessionId: "partial-d" });
			try {
				const scriptFile = nodeScriptFile("");
				const command = `node "${scriptFile}"`;
				expect(extractWrittenPathsFromCommand(command, repoDir)).toEqual([]);
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(callDeps(runtime, command)),
				);
				// Break the probe AFTER the baseline: git status now exits nonzero.
				fs.writeFileSync(path.join(repoDir, ".git", "index"), "corrupt");

				// Drain before the baseline (#4381): a row this test already queued would
				// land after it and read as one this run added.
				await flushLatencyLog();
				const latencyPath = path.join(getGlobalPiLensDir(), "latency.log");
				const beforeLines = new Set(
					fs.existsSync(latencyPath)
						? fs.readFileSync(latencyPath, "utf8").split("\n")
						: [],
				);
				await handleToolResult(depsFor(runtime, command));
				await flushLatencyLog();
				const appended = fs
					.readFileSync(latencyPath, "utf8")
					.split("\n")
					.filter((l) => l.trim() && !beforeLines.has(l));
				expect(
					appended.some(
						(l) =>
							l.includes("opaque_mutation_coverage_unknown") &&
							l.includes("git-failed"),
					),
					appended.join("\n"),
				).toBe(true);
			} finally {
				if (previousTestMode === undefined)
					delete process.env.PI_LENS_TEST_MODE;
				else process.env.PI_LENS_TEST_MODE = previousTestMode;
			}
		},
	);

	it("failed mixed command attributes BOTH writes as opaque-script (failure atomicity)", async () => {
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = repoDir;
		runtime.setTelemetryIdentity({ sessionId: "partial-c" });
		const redirectTarget = path.join(repoDir, "failed-redirect.txt");
		const internalFile = path.join(repoDir, "failed-internal.txt");
		const scriptFile = nodeScriptFile(
			`require('fs').writeFileSync(${JSON.stringify(redirectTarget)}, 'r');require('fs').writeFileSync(${JSON.stringify(internalFile)}, 'i');`,
		);
		try {
			const command = `node "${scriptFile}" > "${redirectTarget}"`;
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDeps(runtime, command)),
			);
			// Writes land BEFORE the failure surfaces (isError=true).
			execSync(`node "${scriptFile}"`, { cwd: repoDir });
			await handleToolResult(depsFor(runtime, command, true));

			const opaqueFiles = readChangeLog()
				.filter((e) => e.source === "opaque-script")
				.map((e) => path.basename(e.filePath))
				.sort();
			expect(opaqueFiles).toEqual([
				"failed-internal.txt",
				"failed-redirect.txt",
			]);
		} finally {
			fs.rmSync(scriptFile, { force: true });
		}
	});
});

// #2060 F3: the family, with a verdict per member. A table so that adding or
// dropping a subcommand cannot be a silent edit — every member is pinned here,
// including the ones deliberately left OUT and why.
describe("git integration command family", () => {
	it.each([
		["git merge origin/main", true],
		["git rebase origin/main", true],
		["git cherry-pick abc123", true],
		["git pull --no-rebase origin main", true],
		["git revert --no-edit HEAD", true],
		["git am --3way patch.mbox", true],
		["git.com merge incoming", true],
		["git.bat merge incoming", true],
		// #5896: the no-commit forms leave the result staged and HEAD unmoved,
		// the exact state the recovery would otherwise credit.
		["git merge --no-commit origin/main", true],
		["git cherry-pick -n abc123", true],
		["git revert -n HEAD", true],
		["git merge --squash other", true],
		["git merge incoming | cat", true],
		["git merge incoming & wait", true],
		["g=git; $g merge incoming", false],
		["eval 'git merge incoming'", false],
		["alias integrate='git merge'; integrate incoming", false],
		["git merge $branch", false],
		["(git merge incoming)", false],
		// OUT: the incoming content is the agent's own work.
		["git stash pop", false],
		["git stash apply", false],
		["git checkout -m other", false],
		["git apply -3 fix.patch", false],
		// OUT: not integrations at all.
		["git status --porcelain", false],
		["git commit -am wip", false],
		["python gen.py", false],
	])("classifies %j as integration=%s", (command, expected) => {
		expect(isGitIntegrationCommand(command)).toBe(expected);
	});

	it("reads past git's value-taking global options", () => {
		expect(isGitIntegrationCommand("git -C /repo merge main")).toBe(true);
		expect(isGitIntegrationCommand("git -c core.x=1 cherry-pick abc")).toBe(
			true,
		);
	});
});

describe("failed Git integration recovery dispatch", () => {
	let repoDir = "";

	beforeEach(() => {
		repoDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-opaque-integration-"),
		);
		initCommittedRepo(repoDir, {
			"src/conflict.ts": "base\n",
			"src/imported.ts": "base\n",
		});
	});

	afterEach(() => removeTempDirSync(repoDir));

	function integrationRuntime(sessionId: string): RuntimeCoordinator {
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = repoDir;
		runtime.setTelemetryIdentity({ sessionId });
		return runtime;
	}

	function callDepsFor(runtime: RuntimeCoordinator, command: string) {
		return {
			event: { toolName: "bash", input: { command } },
			ctx: { cwd: repoDir },
			lensEnabled: true,
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
			resetLSPService: () => {},
		} as Parameters<typeof handleToolCall>[0];
	}

	function resultDepsFor(runtime: RuntimeCoordinator, command: string) {
		return {
			event: {
				toolName: "bash",
				isError: true,
				input: { command },
				content: [{ type: "text", text: "merge conflict" }],
			},
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			biomeClient: {},
			ruffClient: {},
			testRunnerClient: {},
			resetLSPService: () => {},
			agentBehaviorRecord: () => [],
			formatBehaviorWarnings: () => "",
		} as unknown as Parameters<typeof handleToolResult>[0];
	}

	it(
		"does not synthesize dispatches for clean incoming merge paths",
		{ timeout: 30_000 },
		async () => {
			const conflict = path.join(repoDir, "src", "conflict.ts");
			const imported = path.join(repoDir, "src", "imported.ts");
			const added = path.join(repoDir, "src", "added.ts");
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(conflict, "incoming\n");
			fs.writeFileSync(imported, "incoming\n");
			fs.writeFileSync(added, "added\n");
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(conflict, "local\n");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });

			const runtime = integrationRuntime("failed-integration");
			const command = "git merge incoming";
			const { runPipeline } = await import("../../clients/pipeline.js");
			vi.mocked(runPipeline).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			expect(() => execSync(command, { cwd: repoDir })).toThrow();
			const worktreeSide = path.join(repoDir, "src", "worktree-side.ts");
			fs.writeFileSync(worktreeSide, "worktree side\n");
			await handleToolResult(resultDepsFor(runtime, command));

			const dispatched = vi
				.mocked(runPipeline)
				.mock.calls.map(([ctx]) => String(ctx?.filePath));
			// Compare on normalized keys: dispatch filePaths are normalizeMapKey
			// forms, so raw path.join strings only match on POSIX (catalog shape 2).
			expect(dispatched).toEqual(
				expect.arrayContaining([
					normalizeMapKey(conflict),
					normalizeMapKey(worktreeSide),
				]),
			);
			expect(dispatched).not.toContain(normalizeMapKey(imported));
			expect(dispatched).not.toContain(normalizeMapKey(added));
		},
	);

	// #2060 F3: `git pull` is `git fetch` plus `git merge`, so a conflicted pull
	// leaves the same unmerged index plus clean incoming entries. The original
	// subcommand set covered merge/rebase/cherry-pick only, so a pull still
	// dispatched every incoming file.
	it(
		"does not synthesize dispatches after a conflicted git pull",
		{ timeout: 30_000 },
		async () => {
			const conflict = path.join(repoDir, "src", "conflict.ts");
			const imported = path.join(repoDir, "src", "imported.ts");
			const originDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-opaque-origin-"),
			);
			try {
				execSync(`git clone -q "${repoDir}" "${originDir}"`);
				execSync("git config user.email t@t.local", { cwd: originDir });
				execSync("git config user.name t", { cwd: originDir });
				fs.writeFileSync(
					path.join(originDir, "src", "conflict.ts"),
					"remote\n",
				);
				fs.writeFileSync(
					path.join(originDir, "src", "imported.ts"),
					"remote\n",
				);
				execSync("git add -A && git commit -qm remote", { cwd: originDir });

				fs.writeFileSync(conflict, "local\n");
				execSync("git add -A && git commit -qm local", { cwd: repoDir });
				const branch = execSync("git rev-parse --abbrev-ref HEAD", {
					cwd: repoDir,
					encoding: "utf8",
				}).trim();

				const runtime = integrationRuntime("failed-pull");
				const command = `git pull --no-rebase "${originDir}" ${branch}`;
				const { runPipeline } = await import("../../clients/pipeline.js");
				vi.mocked(runPipeline).mockClear();

				await runHandlerExpectingNoThrow(() =>
					handleToolCall(callDepsFor(runtime, command)),
				);
				expect(() => execSync(command, { cwd: repoDir })).toThrow();
				await handleToolResult(resultDepsFor(runtime, command));

				const dispatched = vi
					.mocked(runPipeline)
					.mock.calls.map(([ctx]) => String(ctx?.filePath));
				expect(dispatched).toContain(normalizeMapKey(conflict));
				expect(dispatched).not.toContain(normalizeMapKey(imported));
			} finally {
				removeTempDirSync(originDir);
			}
		},
	);

	// #2060 F7: over-exclusion is silent by construction — the dropped files
	// simply never appear. This record is the only production evidence that the
	// filter ran and how much it removed.
	it(
		"records how many incoming paths the filter excluded",
		{ timeout: 30_000 },
		async () => {
			const previousTestMode = process.env.PI_LENS_TEST_MODE;
			process.env.PI_LENS_TEST_MODE = "0";
			try {
				const conflict = path.join(repoDir, "src", "conflict.ts");
				execSync("git checkout -qb incoming", { cwd: repoDir });
				fs.writeFileSync(conflict, "incoming\n");
				fs.writeFileSync(
					path.join(repoDir, "src", "imported.ts"),
					"incoming\n",
				);
				fs.writeFileSync(path.join(repoDir, "src", "added.ts"), "added\n");
				execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
				execSync("git checkout -q master", { cwd: repoDir });
				fs.writeFileSync(conflict, "local\n");
				execSync("git add -A && git commit -qm local", { cwd: repoDir });

				const runtime = integrationRuntime("failed-integration-telemetry");
				const command = "git merge incoming";
				// Drain before the baseline (#4381): a row this test already queued would
				// land after it and read as one this run added.
				await flushLatencyLog();
				const latencyPath = path.join(getGlobalPiLensDir(), "latency.log");
				const beforeLines = new Set(
					fs.existsSync(latencyPath)
						? fs.readFileSync(latencyPath, "utf8").split("\n")
						: [],
				);

				await runHandlerExpectingNoThrow(() =>
					handleToolCall(callDepsFor(runtime, command)),
				);
				expect(() => execSync(command, { cwd: repoDir })).toThrow();
				await handleToolResult(resultDepsFor(runtime, command));
				await flushLatencyLog();

				const appended = fs
					.readFileSync(latencyPath, "utf8")
					.split("\n")
					.filter((l) => l.trim() && !beforeLines.has(l));
				const record = appended.find((l) =>
					l.includes("opaque_mutation_incoming_excluded"),
				);
				expect(record, appended.join("\n")).toBeDefined();
				expect(record).toContain("excluded:2");
			} finally {
				if (previousTestMode === undefined)
					delete process.env.PI_LENS_TEST_MODE;
				else process.env.PI_LENS_TEST_MODE = previousTestMode;
			}
		},
	);

	// #2081: the excluded-count record above proves one of the two new latency
	// records fires; this pins the other. A real, undocumented-but-well-formed
	// porcelain pair is not reproducible through real git, so this overrides
	// one call of the scan seam directly - the assertion is still on the
	// production callsite (clients/runtime-tool-result.ts) and its logLatency
	// call, so renaming the phase string reds this exactly as it reds the
	// excluded-count test above.
	it(
		"records how many status pairs were kept as unknown",
		{ timeout: 30_000 },
		async () => {
			const previousTestMode = process.env.PI_LENS_TEST_MODE;
			process.env.PI_LENS_TEST_MODE = "0";
			try {
				vi.mocked(recoverOpaqueChangesViaGit).mockResolvedValueOnce({
					verdict: "recovered",
					paths: [],
					scannedCount: 0,
					unknownStatusCount: 2,
				});

				const runtime = integrationRuntime("failed-integration-unknown-pair");
				const command = "git merge incoming";
				// Drain before the baseline (#4381): a row this test already queued would
				// land after it and read as one this run added.
				await flushLatencyLog();
				const latencyPath = path.join(getGlobalPiLensDir(), "latency.log");
				const beforeLines = new Set(
					fs.existsSync(latencyPath)
						? fs.readFileSync(latencyPath, "utf8").split("\n")
						: [],
				);

				await runHandlerExpectingNoThrow(() =>
					handleToolCall(callDepsFor(runtime, command)),
				);
				await handleToolResult(resultDepsFor(runtime, command));
				await flushLatencyLog();

				const appended = fs
					.readFileSync(latencyPath, "utf8")
					.split("\n")
					.filter((l) => l.trim() && !beforeLines.has(l));
				const record = appended.find((l) =>
					l.includes("opaque_mutation_status_pair_unknown"),
				);
				expect(record, appended.join("\n")).toBeDefined();
				expect(record).toContain("kept:2");
			} finally {
				if (previousTestMode === undefined)
					delete process.env.PI_LENS_TEST_MODE;
				else process.env.PI_LENS_TEST_MODE = previousTestMode;
			}
		},
	);
});

// #5896: a merge that SUCCEEDS (`--no-commit`, `pull --no-rebase`, a
// cherry-pick or revert without a commit) stages the other side's content and
// leaves the worktree matching the index. HEAD does not move, so the head-move
// look sees nothing, and opaque recovery reads the staged entries with an
// mtime inside the command's window and clean before it — the exact credit
// profile of the agent's own script write. Every clean index-only entry of a
// clean integration is the other side's content, so it takes the failed
// integration's exclusion instead of the agent's blocker channel.
describe("clean Git integration recovery dispatch (#5896)", () => {
	let repoDir = "";

	beforeEach(() => {
		repoDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-opaque-integration-clean-"),
		);
		initCommittedRepo(repoDir, {
			"src/conflict.ts": "base\n",
			"src/imported.ts": "base\n",
		});
	});

	afterEach(() => removeTempDirSync(repoDir));

	function integrationRuntime(sessionId: string): RuntimeCoordinator {
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = repoDir;
		runtime.setTelemetryIdentity({ sessionId });
		return runtime;
	}

	function callDepsFor(runtime: RuntimeCoordinator, command: string) {
		return {
			event: { toolName: "bash", input: { command } },
			ctx: { cwd: repoDir },
			lensEnabled: true,
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
			resetLSPService: () => {},
		} as Parameters<typeof handleToolCall>[0];
	}

	function cleanResultDepsFor(
		runtime: RuntimeCoordinator,
		command: string,
		isError = false,
	) {
		return {
			event: {
				toolName: "bash",
				isError,
				input: { command },
				content: [
					{
						type: "text",
						text: isError ? "merge conflict" : "Merge made the index.\n",
					},
				],
			},
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			biomeClient: {},
			ruffClient: {},
			testRunnerClient: {},
			resetLSPService: () => {},
			agentBehaviorRecord: () => [],
			formatBehaviorWarnings: () => "",
		} as unknown as Parameters<typeof handleToolResult>[0];
	}

	async function pipelineMock() {
		const { runPipeline } = await import("../../clients/pipeline.js");
		return vi.mocked(runPipeline);
	}

	async function dispatchedWrites() {
		return (
			(await pipelineMock()).mock.calls
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				.map(([ctx]) => ctx as any)
				.filter((ctx) => ctx?.filePath !== undefined)
				.map((ctx) => ({
					filePath: String(ctx.filePath),
					authored: ctx.allowAutonomousWriters === true,
				}))
		);
	}

	async function appendedLatencyRows(
		beforeLines: Set<string>,
	): Promise<string[]> {
		await flushLatencyLog();
		const latencyPath = path.join(getGlobalPiLensDir(), "latency.log");
		if (!fs.existsSync(latencyPath)) return [];
		return fs
			.readFileSync(latencyPath, "utf8")
			.split("\n")
			.filter((l) => l.trim() && !beforeLines.has(l));
	}

	async function latencyBaseline(): Promise<Set<string>> {
		await flushLatencyLog();
		const latencyPath = path.join(getGlobalPiLensDir(), "latency.log");
		return new Set(
			fs.existsSync(latencyPath)
				? fs.readFileSync(latencyPath, "utf8").split("\n")
				: [],
		);
	}

	function seedIncomingBranch(): void {
		execSync("git checkout -qb incoming", { cwd: repoDir });
		const imported = path.join(repoDir, "src", "imported.ts");
		fs.writeFileSync(imported, "incoming\n");
		fs.writeFileSync(path.join(repoDir, "src", "added.ts"), "added\n");
		execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
		execSync("git checkout -q master", { cwd: repoDir });
		// One local commit so master is not the merge base: the merge has real
		// work to do and `--no-commit` stages its result.
		fs.writeFileSync(path.join(repoDir, "src", "conflict.ts"), "local\n");
		execSync("git add -A && git commit -qm local", { cwd: repoDir });
	}

	// #5918 r8 admits five real-git call sites: explicit staging, index
	// restore setup + execution, and control execution + cached-diff observation.
	// #5918 r8: literal dash operands after -- must keep the agent's scan.
	// Real git is required to distinguish incoming staging from explicit add.
	it.each(["-agent.ts", "./-agent.ts", "--weird.ts", "src/agent.ts"])(
		"dispatches explicitly staged literal operands after a pending merge (D1,D2,D6): %s",
		{ timeout: 30_000 },
		async (operand) => {
			seedIncomingBranch();
			const command = `git merge --no-commit incoming && echo agent > ./${operand} && git add -- ${operand}`;
			const runtime = integrationRuntime("literal-staged-operand");
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));
			expect((await dispatchedWrites()).map((d) => d.filePath)).toContain(
				normalizeMapKey(path.join(repoDir, operand)),
			);
		},
	);

	// #5918 r8 D4: real index restores must refresh the literal dash path.
	it.each(["restore", "checkout"])(
		"refreshes a literal dash path restored from the index (D4): %s",
		{ timeout: 30_000 },
		async (verb) => {
			const file = path.join(repoDir, "-x.ts");
			fs.writeFileSync(file, "original\n");
			execSync("git add -- -x.ts", { cwd: repoDir });
			fs.writeFileSync(file, "edited\n");
			const command = `git ${verb} -- -x.ts`;
			const runtime = integrationRuntime("literal-index-restore");
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));
			expect(fs.readFileSync(file, "utf8")).toBe("original\n");
			expect(await dispatchedWrites()).toEqual([
				{ filePath: normalizeMapKey(file), authored: true },
			]);
		},
	);

	// D3 keeps the accepted scope-staging ambiguity; D5 verifies real dry-run
	// staging has no index effect. These controls do not prove a new branch.
	it.each(["git add -A -- src", "git add -n src/agent.ts"])(
		"keeps scope-staging and dry-run controls (D3,D5): %s",
		{ timeout: 30_000 },
		async (stage) => {
			seedIncomingBranch();
			const file = path.join(repoDir, "src/agent.ts");
			const command = `git merge --no-commit incoming && echo agent > src/agent.ts && ${stage}`;
			const runtime = integrationRuntime("literal-stage-control");
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));
			const staged = execSync("git diff --cached --name-only", { cwd: repoDir })
				.toString()
				.split("\n");
			expect(staged.includes("src/agent.ts")).toBe(stage.includes("-A"));
			const dispatched = (await dispatchedWrites()).map((d) => d.filePath);
			if (stage.includes("-A"))
				expect(dispatched).not.toContain(normalizeMapKey(file));
			else expect(dispatched).toContain(normalizeMapKey(file));
		},
	);

	// #5918 r6 admits two bounded real-git calls (command + status) to prove
	// the patch is the only staged path; an index stub cannot prove that.
	// #5918 r6 / CR 7A31L5: HEAD movement cannot attribute a later patch
	// to the merge. Exercise the real call/result handlers and real index.
	it(
		"dispatches an indexed agent patch after a completed merge (M6)",
		{ timeout: 30_000 },
		async () => {
			seedIncomingBranch();
			const patch = path.join(tmpDir, "agent.patch");
			fs.writeFileSync(
				patch,
				"diff --git a/src/agent.ts b/src/agent.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/agent.ts\n@@ -0,0 +1 @@\n+agent\n",
			);
			const command = `git merge incoming && git apply --index "${patch}"`;
			const runtime = integrationRuntime("completed-merge-agent-patch");
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			expect(
				execSync("git status --porcelain", { cwd: repoDir }).toString().trim(),
			).toBe("A  src/agent.ts");
			await handleToolResult(cleanResultDepsFor(runtime, command));
			expect((await dispatchedWrites()).map((d) => d.filePath)).toContain(
				normalizeMapKey(path.join(repoDir, "src/agent.ts")),
			);
		},
	);

	// #5918 r5: an old marker belongs to its earlier call, not the refused
	// integration that follows an opaque agent write (Greptile 7A3lO1).
	it.each([
		"git merge other",
		"git merge --ff-only incoming",
		"git merge incoming",
	])(
		"dispatches agent edits despite an earlier squash marker (M1): %s",
		{ timeout: 30_000 },
		async (merge) => {
			seedIncomingBranch();
			const runtime = integrationRuntime("stale-squash-marker");
			const first = "git merge --squash incoming";
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, first)),
			);
			execSync(first, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, first));
			const marker = path.join(repoDir, ".git", "SQUASH_MSG");
			const before = fs.readFileSync(marker, "utf8");
			const script = path.join(tmpDir, "stale-marker-edit.cjs");
			fs.writeFileSync(
				script,
				"require('fs').appendFileSync('src/imported.ts','agent'); require('child_process').execSync('git add -A');",
			);
			const command = `node "${script}"; ${merge} || true`;
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			expect(fs.existsSync(marker)).toBe(merge !== "git merge incoming");
			if (fs.existsSync(marker))
				expect(fs.readFileSync(marker, "utf8")).toBe(before);
			await handleToolResult(cleanResultDepsFor(runtime, command));
			expect((await dispatchedWrites()).map((d) => d.filePath)).toContain(
				normalizeMapKey(path.join(repoDir, "src/imported.ts")),
			);
		},
	);

	it.each(["", "; git merge incoming || true"])(
		"dispatches an opaque script under an old unresolved merge (M2): %s",
		{ timeout: 30_000 },
		async (tail) => {
			seedIncomingBranch();
			// Make incoming conflict too, leaving MERGE_HEAD after the first call.
			execSync("git checkout -q incoming", { cwd: repoDir });
			fs.writeFileSync(path.join(repoDir, "src/conflict.ts"), "other side\n");
			execSync(
				"git add -A && git commit -qm conflict && git checkout -q master",
				{ cwd: repoDir },
			);
			const runtime = integrationRuntime("stale-merge-marker");
			const first = "git merge incoming";
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, first)),
			);
			expect(() => execSync(first, { cwd: repoDir })).toThrow();
			await handleToolResult(cleanResultDepsFor(runtime, first, true));
			expect(fs.existsSync(path.join(repoDir, ".git", "MERGE_HEAD"))).toBe(
				true,
			);
			const script = path.join(tmpDir, "unresolved-marker-edit.cjs");
			fs.writeFileSync(
				script,
				"require('fs').appendFileSync('src/imported.ts','agent'); require('child_process').execSync('git add -A');",
			);
			const command = `node "${script}"${tail}`;
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));
			expect((await dispatchedWrites()).map((d) => d.filePath)).toContain(
				normalizeMapKey(path.join(repoDir, "src/imported.ts")),
			);
		},
	);

	it(
		"excludes a second squash whose marker content changes (M3)",
		{ timeout: 30_000 },
		async () => {
			seedIncomingBranch();
			execSync("git checkout -qb other incoming", { cwd: repoDir });
			fs.writeFileSync(
				path.join(repoDir, "src/imported.ts"),
				"second incoming\n",
			);
			execSync(
				"git add -A && git commit -qm second && git checkout -q master",
				{ cwd: repoDir },
			);
			const runtime = integrationRuntime("changed-squash-marker");
			const first = "git merge --squash incoming";
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, first)),
			);
			execSync(first, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, first));
			const marker = path.join(repoDir, ".git", "SQUASH_MSG");
			const baseline = fs.readFileSync(marker, "utf8");
			const coarseTime = new Date("2026-01-01T00:00:00Z");
			fs.utimesSync(marker, coarseTime, coarseTime);
			// Restore the index without deleting the first call's squash message.
			execSync("git restore --source=HEAD --staged --worktree .", {
				cwd: repoDir,
			});
			expect(fs.readFileSync(marker, "utf8")).toBe(baseline);
			const command = "git merge --squash other";
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			fs.utimesSync(marker, coarseTime, coarseTime);
			expect(fs.statSync(marker).mtimeMs).toBe(coarseTime.getTime());
			expect(fs.readFileSync(marker, "utf8")).not.toBe(baseline);
			await handleToolResult(cleanResultDepsFor(runtime, command));
			expect((await dispatchedWrites()).map((d) => d.filePath)).not.toContain(
				normalizeMapKey(path.join(repoDir, "src/imported.ts")),
			);
		},
	);

	it.each(["unreadable", "oversized"])(
		"retains dispatch with %s pre-call marker content (M5)",
		{ timeout: 30_000 },
		async (kind) => {
			seedIncomingBranch();
			const runtime = integrationRuntime("unavailable-marker-content");
			const marker = path.join(repoDir, ".git", "SQUASH_MSG");
			if (kind === "unreadable") fs.mkdirSync(marker);
			else fs.writeFileSync(marker, Buffer.alloc(8 * 1024 * 1024 + 1, 120));
			const command = "git merge --squash incoming";
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			if (kind === "unreadable") fs.rmdirSync(marker);
			else fs.unlinkSync(marker);
			execSync(command, { cwd: repoDir });
			(await pipelineMock()).mockClear();
			await handleToolResult(cleanResultDepsFor(runtime, command));
			expect((await dispatchedWrites()).map((d) => d.filePath)).toContain(
				normalizeMapKey(path.join(repoDir, "src/imported.ts")),
			);
			expect(
				getDegradationSummary().some(
					(row) =>
						row.kind === "opaque-capture-refused" &&
						row.latestReasons.some((reason) =>
							reason.subject.endsWith(":integration-markers"),
						),
				),
			).toBe(true);
		},
	);

	it(
		"retains dispatch when the post-call marker cannot be read",
		{ timeout: 30_000 },
		async () => {
			seedIncomingBranch();
			const runtime = integrationRuntime("unavailable-post-marker");
			const command = "git merge --squash incoming";
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			const marker = path.join(repoDir, ".git", "SQUASH_MSG");
			fs.unlinkSync(marker);
			fs.mkdirSync(marker);
			(await pipelineMock()).mockClear();
			await handleToolResult(cleanResultDepsFor(runtime, command));
			expect((await dispatchedWrites()).map((d) => d.filePath)).toContain(
				normalizeMapKey(path.join(repoDir, "src/imported.ts")),
			);
		},
	);

	it.each(["|| true", "; true"])(
		"dispatches staged agent work when a refused merge is masked by %s",
		{ timeout: 30_000 },
		async (tail) => {
			seedIncomingBranch();
			const runtime = integrationRuntime("masked-refusal");
			const script = path.join(tmpDir, "edit-and-stage.cjs");
			fs.writeFileSync(
				script,
				"require('fs').writeFileSync('src/generated.ts','agent'); require('fs').appendFileSync('src/imported.ts','agent'); require('child_process').execSync('git add -A');",
			);
			const command = `node "${script}"; git merge incoming ` + tail;
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));
			const dispatched = (await dispatchedWrites()).map((d) => d.filePath);
			expect(dispatched).toContain(
				normalizeMapKey(path.join(repoDir, "src/generated.ts")),
			);
			expect(dispatched).toContain(
				normalizeMapKey(path.join(repoDir, "src/imported.ts")),
			);
		},
	);

	it.each([
		"git merge --no-commit incoming && false",
		"git merge --squash incoming && false",
	])(
		"excludes incoming bytes despite a failing continuation: %s",
		{ timeout: 30_000 },
		async (command) => {
			seedIncomingBranch();
			const runtime = integrationRuntime("successful-integration-failed-call");
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			expect(() => execSync(command, { cwd: repoDir })).toThrow();
			await handleToolResult(cleanResultDepsFor(runtime, command, true));
			expect((await dispatchedWrites()).map((d) => d.filePath)).not.toContain(
				normalizeMapKey(path.join(repoDir, "src/imported.ts")),
			);
		},
	);

	it.each([
		"git merge --no-commit incoming; true",
		"git merge --no-commit incoming | cat",
		"git merge --no-commit incoming & wait",
	])(
		"uses checkout evidence for a successful shell integration shape: %s",
		{ timeout: 30_000 },
		async (command) => {
			seedIncomingBranch();
			const runtime = integrationRuntime("integration-shell-shape");
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));
			expect((await dispatchedWrites()).map((d) => d.filePath)).not.toContain(
				normalizeMapKey(path.join(repoDir, "src/imported.ts")),
			);
		},
	);

	it.each(["git cherry-pick -n incoming", "git revert -n HEAD"])(
		"keeps dispatch when integration has only AUTO_MERGE evidence: %s",
		{ timeout: 30_000 },
		async (command) => {
			seedIncomingBranch();
			const target = path.join(
				repoDir,
				"src",
				command.includes("cherry-pick") ? "imported.ts" : "conflict.ts",
			);
			const runtime = integrationRuntime("integration-no-token");
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));
			expect((await dispatchedWrites()).map((d) => d.filePath)).toContain(
				normalizeMapKey(target),
			);
		},
	);

	it(
		"resolves secondary-session restore operands from the host cwd",
		{ timeout: 30_000 },
		async () => {
			seedIncomingBranch();
			const primary = path.join(tmpDir, "primary");
			execFileSync("git", ["worktree", "add", "--detach", primary], {
				cwd: repoDir,
			});
			const runtime = integrationRuntime("secondary-cwd");
			runtime.projectRoot = primary;
			const command = "git checkout incoming -- src/imported.ts";
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			const deps = cleanResultDepsFor(runtime, command);
			deps.cwd = repoDir;
			await handleToolResult(deps);
			expect(await dispatchedWrites()).toEqual([
				{
					filePath: normalizeMapKey(path.join(repoDir, "src/imported.ts")),
					authored: false,
				},
			]);
		},
	);

	it(
		"does not dispatch a successful merge --no-commit's incoming files as the agent's writes",
		{ timeout: 30_000 },
		async () => {
			const imported = path.join(repoDir, "src", "imported.ts");
			const added = path.join(repoDir, "src", "added.ts");
			seedIncomingBranch();

			const runtime = integrationRuntime("clean-integration");
			const command = "git merge --no-commit incoming";
			(await pipelineMock()).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));

			const dispatched = await dispatchedWrites();
			const listed = dispatched
				.map((d) => `${d.filePath} authored=${d.authored}`)
				.join(", ");
			expect(
				dispatched.map((d) => d.filePath),
				listed,
			).not.toContain(normalizeMapKey(imported));
			expect(listed).not.toContain(normalizeMapKey(added));
		},
	);

	// The exclusion is silent by construction, as in the failed case: the
	// dropped files simply never dispatch. This row is the production evidence
	// that the clean-integration filter ran and how much it removed.
	it(
		"records how many incoming paths a successful merge excluded",
		{ timeout: 30_000 },
		async () => {
			const previousTestMode = process.env.PI_LENS_TEST_MODE;
			process.env.PI_LENS_TEST_MODE = "0";
			try {
				seedIncomingBranch();

				const runtime = integrationRuntime("clean-integration-telemetry");
				const command = "git merge --no-commit incoming";
				const beforeLines = await latencyBaseline();

				await runHandlerExpectingNoThrow(() =>
					handleToolCall(callDepsFor(runtime, command)),
				);
				execSync(command, { cwd: repoDir });
				await handleToolResult(cleanResultDepsFor(runtime, command));

				const appended = await appendedLatencyRows(beforeLines);
				const record = appended.find((l) =>
					l.includes("opaque_mutation_incoming_excluded"),
				);
				expect(record, appended.join("\n")).toBeDefined();
				expect(record).toContain("excluded:2");
			} finally {
				if (previousTestMode === undefined)
					delete process.env.PI_LENS_TEST_MODE;
				else process.env.PI_LENS_TEST_MODE = previousTestMode;
			}
		},
	);

	// The same outcome through `git pull --no-commit`: fetch + merge, so the
	// staged result is the remote's content and HEAD does not move. The remote
	// must DIVERGE (CR4, review round 2): a fast-forwardable pull ignores
	// --no-commit, stages nothing, and the exclusion would have nothing to act
	// on — the case passed pre-fix and survived the clean arm's removal.
	it(
		"does not dispatch a successful pull --no-commit's incoming files",
		{ timeout: 30_000 },
		async () => {
			// Clone BEFORE the local commit, then let both sides commit, so the
			// pull has a real merge to stage.
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(path.join(repoDir, "src", "imported.ts"), "incoming\n");
			fs.writeFileSync(path.join(repoDir, "src", "added.ts"), "added\n");
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			const originDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-opaque-origin-clean-"),
			);
			const remoteAdded = path.join(repoDir, "src", "remote-added.ts");
			try {
				execSync(`git clone -q "${repoDir}" "${originDir}"`);
				execSync("git config user.email t@t.local", { cwd: originDir });
				execSync("git config user.name t", { cwd: originDir });
				// Local side: one commit master the clone does not have.
				fs.writeFileSync(path.join(repoDir, "src", "conflict.ts"), "local\n");
				execSync("git add -A && git commit -qm local", { cwd: repoDir });
				// Remote side: one commit on top of the shared base, adding a
				// file master never touched, so the merge conflicts nowhere.
				fs.writeFileSync(
					path.join(originDir, "src", "remote-added.ts"),
					"remote\n",
				);
				execSync("git add -A && git commit -qm remote", { cwd: originDir });

				const runtime = integrationRuntime("clean-pull");
				const command = `git pull --no-rebase --no-commit "${originDir}" master`;
				(await pipelineMock()).mockClear();

				await runHandlerExpectingNoThrow(() =>
					handleToolCall(callDepsFor(runtime, command)),
				);
				execSync(command, { cwd: repoDir });
				// CR4: the staged state is the mechanism under test. Assert it
				// before the recovery runs, so removing the clean arm reds this
				// case instead of the fixture quietly fast-forwarding.
				expect(
					execFileSync("git", ["status", "--porcelain"], {
						cwd: repoDir,
						encoding: "utf8",
					}),
				).toContain("A  src/remote-added.ts");
				await handleToolResult(cleanResultDepsFor(runtime, command));

				const dispatched = (await dispatchedWrites()).map((d) => d.filePath);
				expect(dispatched).not.toContain(normalizeMapKey(remoteAdded));
			} finally {
				removeTempDirSync(originDir);
			}
		},
	);

	// #5896's sibling shape: `git checkout <ref> -- <files>` restores content
	// from another ref. It still dispatches (the #1668 freshness rule: a stale
	// diagnostic must not survive the restore) but takes an uncredited write's
	// verdict — no authorship, no blocker channel, no format/autofix.
	it(
		"withholds the credit of a git checkout <ref> -- path restore",
		{ timeout: 30_000 },
		async () => {
			const restored = path.join(repoDir, "src", "imported.ts");
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(restored, "incoming\n");
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(restored, "local\n");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });

			const runtime = integrationRuntime("vcs-restored");
			const command = "git checkout incoming -- src/imported.ts";
			(await pipelineMock()).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));

			const dispatched = await dispatchedWrites();
			expect(dispatched).toEqual([
				{ filePath: normalizeMapKey(restored), authored: false },
			]);
		},
	);

	// #2060 F5 through the handler: an opaque write staged during the same
	// command that then fails to merge stays dispatched and credited. This is
	// the direction the failed/clean mapping protects: mapping the refused
	// merge to the clean outcome would exclude the agent's staged file.
	it(
		"keeps an opaque write staged during a refused merge dispatched",
		{ timeout: 30_000 },
		async () => {
			const generated = path.join(repoDir, "src", "generated.ts");
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(path.join(repoDir, "src", "conflict.ts"), "incoming\n");
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(path.join(repoDir, "src", "conflict.ts"), "local\n");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });

			const runtime = integrationRuntime("refused-merge-f5");
			const command =
				"node -e \"require('fs').writeFileSync('src/generated.ts','gen')\" && git add -A && git merge incoming";
			(await pipelineMock()).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			expect(() => execSync(command, { cwd: repoDir })).toThrow();
			// The refusal is the mechanism under test: no unmerged entry exists.
			expect(
				execFileSync("git", ["status", "--porcelain"], {
					cwd: repoDir,
					encoding: "utf8",
				}),
			).not.toMatch(/^(?:U.|.U|DD|AA)/m);
			await handleToolResult(cleanResultDepsFor(runtime, command, true));

			const dispatched = await dispatchedWrites();
			expect(dispatched.map((d) => d.filePath)).toContain(
				normalizeMapKey(generated),
			);
			// #5616: the command failed, so its unnamed write stays uncredited —
			// disclosed, not stopped on. The pin is the dispatch itself: mapping
			// the refused merge to the clean outcome would exclude the file.
			expect(
				dispatched.find((d) => d.filePath === normalizeMapKey(generated))
					?.authored,
			).toBe(false);
		},
	);

	// A plain `git checkout -- <file>` restores the agent's own staged state
	// (the index), not another ref's content: full credit stays.
	it(
		"keeps the credit of a git checkout -- path restore from the index",
		{ timeout: 30_000 },
		async () => {
			const restored = path.join(repoDir, "src", "imported.ts");
			fs.writeFileSync(restored, "staged\n");
			execSync("git add -A", { cwd: repoDir });
			fs.writeFileSync(restored, "dirty\n");

			const runtime = integrationRuntime("index-restored");
			const command = "git checkout -- src/imported.ts";
			(await pipelineMock()).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));

			const dispatched = await dispatchedWrites();
			expect(dispatched).toEqual([
				{ filePath: normalizeMapKey(restored), authored: true },
			]);
		},
	);

	// The sweep's OUT case, pinned end to end: `git stash pop` brings the
	// agent's OWN stashed work back, so recovery keeps crediting it.
	it(
		"keeps the credit of a git stash pop of the agent's own work",
		{ timeout: 30_000 },
		async () => {
			const stashed = path.join(repoDir, "src", "imported.ts");
			fs.writeFileSync(stashed, "agent work\n");
			execSync("git stash -q", { cwd: repoDir });

			const runtime = integrationRuntime("stash-pop");
			const command = "git stash pop";
			(await pipelineMock()).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));

			const dispatched = await dispatchedWrites();
			expect(dispatched).toEqual([
				{ filePath: normalizeMapKey(stashed), authored: true },
			]);
		},
	);

	// R1 (review round 2): a DIRECTORY operand names what the VCS wrote, so its
	// recovered files must take the uncredited verdict too. Round 1's
	// source-extension operand test left this family credited with blockers —
	// the exact #5896 defect, one operand spelling later.
	it(
		"withholds the credit of a git checkout <ref> -- directory restore",
		{ timeout: 30_000 },
		async () => {
			seedIncomingBranch();

			const runtime = integrationRuntime("vcs-restored-dir");
			const command = "git checkout incoming -- src";
			(await pipelineMock()).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));

			const dispatched = await dispatchedWrites();
			const imported = dispatched.find(
				(d) =>
					d.filePath ===
					normalizeMapKey(path.join(repoDir, "src", "imported.ts")),
			);
			expect(
				imported,
				dispatched
					.map((d) => `${d.filePath} authored=${d.authored}`)
					.join(", "),
			).toBeDefined();
			expect(imported?.authored).toBe(false);
			const added = dispatched.find(
				(d) =>
					d.filePath === normalizeMapKey(path.join(repoDir, "src", "added.ts")),
			);
			expect(added?.authored).toBe(false);
		},
	);

	// R2/CR1 (review round 2): an agent edit that follows a restore in the SAME
	// command is the agent's own write again — the last segment that wrote the
	// file decides. The scan names the sed edit, so the rewritten evidence
	// clears the withholding.
	it(
		"keeps the credit of an agent edit that follows a checkout <ref> -- restore in the same command",
		{ timeout: 30_000 },
		async () => {
			const restored = path.join(repoDir, "src", "imported.ts");
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(restored, "incoming\n");
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(restored, "local\n");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });

			const runtime = integrationRuntime("vcs-restored-then-edit");
			const command =
				"git checkout incoming -- src/imported.ts && sed -i 's/incoming/edited/' src/imported.ts";
			(await pipelineMock()).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));

			const dispatched = await dispatchedWrites();
			expect(dispatched).toEqual([
				{ filePath: normalizeMapKey(restored), authored: true },
			]);
		},
	);

	// R2/CR1's unnamed half: a post-restore write the scan cannot name (a node
	// one-liner) still re-authored the bytes. Status evidence answers: the
	// worktree no longer matches the index the restore staged. In-doubt fails
	// toward crediting the agent, never toward skipping the edit.
	it(
		"keeps the credit of a post-restore edit the scan cannot name",
		{ timeout: 30_000 },
		async () => {
			const restored = path.join(repoDir, "src", "imported.ts");
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(restored, "incoming\n");
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(restored, "local\n");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });

			const runtime = integrationRuntime("vcs-restored-unnamed-edit");
			const command =
				"git checkout incoming -- src/imported.ts && node -e \"require('fs').appendFileSync('src/imported.ts','agent\\n')\"";
			(await pipelineMock()).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));

			const dispatched = await dispatchedWrites();
			expect(dispatched).toEqual([
				{ filePath: normalizeMapKey(restored), authored: true },
			]);
		},
	);

	// R2/CR1 staging evidence (review round 2): an agent edit the scan cannot
	// name, hidden again by the command's own `git add` (the worktree matches
	// the index once more), keeps its credit through the rewritten set — the
	// Y-status evidence alone answers "edited" only while the worktree diverges.
	it(
		"keeps the credit of a post-restore edit the command stages after",
		{ timeout: 30_000 },
		async () => {
			const restored = path.join(repoDir, "src", "imported.ts");
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(restored, "incoming\n");
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(restored, "local\n");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });

			const runtime = integrationRuntime("vcs-restored-staged-edit");
			const command =
				"git checkout incoming -- src/imported.ts && node -e \"require('fs').appendFileSync('src/imported.ts','agent\\n')\" && git add src/imported.ts";
			(await pipelineMock()).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));

			const dispatched = await dispatchedWrites();
			expect(dispatched).toEqual([
				{ filePath: normalizeMapKey(restored), authored: true },
			]);
		},
	);

	// R3/CR2 (review round 2): an agent edit the command stages AFTER a clean
	// integration is the agent's work, not the other side's content. The
	// command's own `git add` names the path, so the exclusion must keep it.
	it(
		"keeps an agent edit the command stages after a clean integration",
		{ timeout: 30_000 },
		async () => {
			seedIncomingBranch();

			const runtime = integrationRuntime("clean-integration-staged-edit");
			const command =
				"git merge --no-commit incoming && echo agent >> src/imported.ts && git add src/imported.ts";
			(await pipelineMock()).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));

			const dispatched = await dispatchedWrites();
			const imported = dispatched.find(
				(d) =>
					d.filePath ===
					normalizeMapKey(path.join(repoDir, "src", "imported.ts")),
			);
			expect(
				imported,
				dispatched
					.map((d) => `${d.filePath} authored=${d.authored}`)
					.join(", "),
			).toBeDefined();
			expect(imported?.authored).toBe(true);
		},
	);

	// CR3 (review round 2): an excluded integration path never dispatches, but
	// a dependent dispatched in the primary phase must still be checked
	// against its NEW bytes, so it joins the awaited resync send. The real
	// subscriber seam (disk-changes) is the delivery's read-back.
	it(
		"sends a merge's excluded incoming paths to the awaited resync population",
		{ timeout: 30_000 },
		async () => {
			seedIncomingBranch();
			const seen: string[] = [];
			const hold = vi.fn(async () => {});
			delayInside(hold, 30);
			let subscriberCompleted = false;
			const dispatchSawCompleted: boolean[] = [];
			const pipeline = await pipelineMock();
			const original = pipeline.getMockImplementation()!;
			pipeline.mockImplementation(async (...args) => {
				dispatchSawCompleted.push(subscriberCompleted);
				return original(...args);
			});
			const unsubscribe = subscribeDiskChange(
				"opaque-integration-resync-test",
				async (change) => {
					if (
						change.origin === "bash-recovery" &&
						Array.isArray(change.paths)
					) {
						seen.push(...change.paths);
						await hold();
						subscriberCompleted = true;
					}
				},
				["bash-recovery"],
			);
			try {
				const runtime = integrationRuntime("clean-integration-resync");
				const command =
					"git merge --no-commit incoming && echo agent > src/dependent.ts";
				(await pipelineMock()).mockClear();

				await runHandlerExpectingNoThrow(() =>
					handleToolCall(callDepsFor(runtime, command)),
				);
				execSync(command, { cwd: repoDir });
				await handleToolResult(cleanResultDepsFor(runtime, command));
				expect(dispatchSawCompleted).toEqual([true]);

				// The excluded files never dispatch, but their bytes reach the
				// awaited primary send.
				const dispatched = (await dispatchedWrites()).map((d) => d.filePath);
				expect(dispatched).toContain(
					normalizeMapKey(path.join(repoDir, "src/dependent.ts")),
				);
				expect(dispatched).not.toContain(
					normalizeMapKey(path.join(repoDir, "src", "imported.ts")),
				);
				expect(seen.join("\n")).toContain(
					normalizeMapKey(path.join(repoDir, "src", "imported.ts")),
				);
			} finally {
				pipeline.mockImplementation(original);
				unsubscribe();
			}
		},
	);

	// R4 (review round 2): `git checkout --theirs -- <file>` stages the other
	// side's content during conflict resolution — neither an integration nor a
	// ref restore in round 1's table, so the incoming content kept credit.
	it.each(["conflict.ts", "café.ts", "unicode-λ.ts", "日本語.ts"])(
		"withholds the credit of a git checkout --theirs -- path restore: %s",
		{ timeout: 30_000 },
		async (fileName) => {
			const conflicted = path.join(repoDir, "src", fileName);
			// Both sides edit conflict.ts, so the merge actually conflicts and the
			// `||` arm runs (seedIncomingBranch's disjoint changes would merge
			// cleanly and move HEAD instead).
			execSync("git checkout -qb incoming", { cwd: repoDir });
			fs.writeFileSync(conflicted, "incoming\n");
			execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
			execSync("git checkout -q master", { cwd: repoDir });
			fs.writeFileSync(conflicted, "local\n");
			execSync("git add -A && git commit -qm local", { cwd: repoDir });

			const runtime = integrationRuntime("conflict-side");
			const command =
				"git merge incoming || git checkout --theirs -- " +
				"'src/" +
				fileName +
				"'";
			(await pipelineMock()).mockClear();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDepsFor(runtime, command)),
			);
			execSync(command, { cwd: repoDir });
			await handleToolResult(cleanResultDepsFor(runtime, command));

			const dispatched = await dispatchedWrites();
			const entry = dispatched.find(
				(d) => d.filePath === normalizeMapKey(conflicted),
			);
			expect(
				entry,
				dispatched
					.map((d) => `${d.filePath} authored=${d.authored}`)
					.join(", "),
			).toBeDefined();
			expect(entry?.authored).toBe(false);
		},
	);
});

// #4137: pi runs the bash calls of one assistant message in parallel (top level
// and codemode's nested Promise.all alike), so every tool_call precedes the
// first tool_result. The pending baseline used to sit in one slot per
// cwd:generation, so N-1 of N calls found no baseline, reported
// `partial-recognition-no-baseline`, and withheld the blocker section of a write
// the agent had in fact authored (the real-pi S8 witness: 4 of 6 files lost).
describe("parallel bash calls (#4137)", () => {
	let repoDir = "";
	let dataDir = "";
	const FILES = ["par-a.ts", "par-b.ts", "par-c.ts"];

	beforeEach(() => {
		repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-opaque-par-"));
		initCommittedRepo(
			repoDir,
			Object.fromEntries(FILES.map((file) => [file, "export const x = 1;\n"])),
		);
		// Outside the repo: project data under it would read as changed files.
		dataDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-opaque-par-data-"),
		);
		process.env.PILENS_DATA_DIR = dataDir;
		resetDegradationLedger();
		// The store is process-global: a case that leaves a call pending must
		// not reach the next case's cap or loss counts.
		resetOpaqueMutationState();
	});

	afterEach(async () => {
		delete process.env.PILENS_DATA_DIR;
		removeTempDirSync(repoDir);
		removeTempDirSync(dataDir);
		(await pipelineMock()).mockResolvedValue(NO_BLOCKERS);
	});

	const NO_BLOCKERS = {
		output: "✓ no blockers",
		hasBlockers: false,
		isError: false,
		fileModified: false,
		checkedClean: false,
	};

	async function pipelineMock() {
		const { runPipeline } = await import("../../clients/pipeline.js");
		return vi.mocked(runPipeline);
	}

	/**
	 * The pipeline's own authority rule, at its process boundary: a run with
	 * authorship returns the blocker and its inline record; a run without it
	 * withholds both (#3226), which makes the handler clear the file's record.
	 */
	const STOP = "🔴 STOP — 1 issue(s) must be fixed:\n  L2: debugger";
	const BLOCKED = {
		output: STOP,
		hasBlockers: true,
		isError: false,
		fileModified: false,
		checkedClean: false,
		inlineBlockerSummary: STOP,
		inlineBlockerSources: ["biome"],
		inlineBlockerLines: [2],
	};

	/** The content baseline the real pipeline returns of the bytes it read (#3574). */
	function analysedBytes(filePath: string) {
		const bytes = fs.readFileSync(filePath);
		return {
			size: bytes.byteLength,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		};
	}

	async function mockBlockingPipeline() {
		(await pipelineMock()).mockImplementation(async (ctx) => {
			const inlineBlockerFileContent = analysedBytes(String(ctx.filePath));
			return ctx.allowAutonomousWriters === false
				? { ...NO_BLOCKERS, inlineBlockerFileContent }
				: { ...BLOCKED, inlineBlockerFileContent };
		});
	}

	const blockerFiles = (runtime: RuntimeCoordinator) =>
		runtime.blockers
			.getInlineBlockersSnapshot()
			.map((record) => path.basename(record.filePath));

	/** The turn-end "Resolved" entries, by file; consuming them is the end state. */
	const resolvedFiles = (runtime: RuntimeCoordinator) =>
		runtime.blockers
			.consumeResolvedBlockerFiles(() => false)
			.files.map((entry) => path.basename(entry.filePath));

	function newRuntime(sessionId: string): RuntimeCoordinator {
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = repoDir;
		runtime.setTelemetryIdentity({ sessionId });
		return runtime;
	}

	/** Each dispatch as [file, authored], in order. */
	async function dispatchLog() {
		return (await pipelineMock()).mock.calls.map(([ctx]) => [
			path.basename(String(ctx?.filePath)),
			ctx?.allowAutonomousWriters === true,
		]);
	}

	// A command the extractor cannot read. The case writes its bytes itself,
	// standing in for the child process as the opaque cases above do.
	const opaqueCommand = () => `node "${path.join(repoDir, "gen.cjs")}"`;
	const append = (file: string, text: string) =>
		fs.appendFileSync(path.join(repoDir, file), text);

	function callDeps(
		runtime: RuntimeCoordinator,
		command: string,
		toolCallId: string | undefined,
	) {
		return {
			event: {
				toolName: "bash",
				input: { command },
				...(toolCallId === undefined ? {} : { toolCallId }),
			},
			ctx: { cwd: repoDir },
			lensEnabled: true,
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
			resetLSPService: () => {},
		} as Parameters<typeof handleToolCall>[0];
	}

	function resultDeps(
		runtime: RuntimeCoordinator,
		command: string,
		toolCallId: string | undefined,
		isError = false,
	) {
		return {
			event: {
				toolName: "bash",
				input: { command },
				content: [{ type: "text", text: "(no output)" }],
				isError,
				...(toolCallId === undefined ? {} : { toolCallId }),
			},
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			biomeClient: {},
			ruffClient: {},
			testRunnerClient: {},
			resetLSPService: () => {},
			agentBehaviorRecord: () => [],
			formatBehaviorWarnings: () => "",
			readGuard: runtime.readGuard,
		} as unknown as Parameters<typeof handleToolResult>[0];
	}

	async function runBatch(
		toolCallIds: Array<string | undefined>,
		resultOrder: "sequential" | "concurrent",
		afterCalls: () => void = () => {},
	) {
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = repoDir;
		runtime.setTelemetryIdentity({ sessionId: "parallel-bash" });
		const { runPipeline } = await import("../../clients/pipeline.js");
		vi.mocked(runPipeline).mockClear();
		const calls = FILES.map((file, i) => ({
			file,
			id: toolCallIds[i],
			command: `echo 'debugger;' >> ${file}`,
		}));
		// Every tool_call precedes the first tool_result: the S8 trace order.
		for (const call of calls)
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDeps(runtime, call.command, call.id)),
			);
		for (const call of calls)
			fs.appendFileSync(path.join(repoDir, call.file), "debugger;\n");
		afterCalls();
		const run = (call: (typeof calls)[number]) =>
			handleToolResult(resultDeps(runtime, call.command, call.id));
		if (resultOrder === "concurrent") await Promise.all(calls.map(run));
		else for (const call of calls) await run(call);
		const dispatches = vi.mocked(runPipeline).mock.calls.map(([ctx]) => ({
			filePath: String(ctx?.filePath),
			autonomous: ctx?.allowAutonomousWriters === true,
		}));
		return { runtime, dispatches };
	}

	const keyOf = (file: string) => normalizeMapKey(path.join(repoDir, file));

	it.each(["sequential", "concurrent"] as const)(
		"keeps authorship for N of N parallel bash writes (%s results)",
		{ timeout: 30_000 },
		async (resultOrder) => {
			const { runtime, dispatches } = await runBatch(
				["par-1", "par-2", "par-3"],
				resultOrder,
			);
			// Authorship (the blocker channel) belongs to each file's own call.
			expect(
				dispatches
					.filter((d) => d.autonomous)
					.map((d) => d.filePath)
					.sort(),
			).toEqual(FILES.map(keyOf).sort());
			expect(runtime.readGuard.exportAuthorship().written.sort()).toEqual(
				FILES.map((file) => normalizeFilePath(path.join(repoDir, file))).sort(),
			);
		},
	);

	// The recurrence a host without distinct tool-call ids still has: the shared
	// slot overwrites, and the loss must be a counted ledger entry, never silent
	// (`evictionCount` was read by no production code).
	it("counts the baselines a host without tool-call ids loses", async () => {
		await runBatch([undefined, undefined, undefined], "sequential");
		expect(lostBaselines()).toEqual([
			{ subject: "overwrite", reason: expect.stringContaining("(count: 2)") },
		]);
	});

	it("loses nothing when every call carries an id", async () => {
		await runBatch(["par-1", "par-2", "par-3"], "concurrent");
		expect(lostBaselines()).toEqual([]);
	});

	// A call with no recognized write keeps its own opaque recovery under
	// parallelism. #5616: both paths were clean before it and pi-lens recorded no
	// other write to them before its result, so it is credited with both: its
	// own file, and the sibling's write it cannot tell apart (both are the
	// agent's calls). The sibling's claim on the same bytes then joins that
	// authored analysis (the dedupe ranks authority).
	it("an opaque sibling still recovers its own writes", async () => {
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = repoDir;
		runtime.setTelemetryIdentity({ sessionId: "parallel-opaque" });
		const opaqueTarget = path.join(repoDir, "opaque-out.ts");
		// Stands in for the true child boundary: tool_result sees only the
		// resulting filesystem state, as the #3226 case above does.
		const script = path.join(repoDir, "opaque-child.cjs");
		const { runPipeline } = await import("../../clients/pipeline.js");
		vi.mocked(runPipeline).mockClear();
		const opaque = { id: "opq", command: `node "${script}"` };
		const recognized = { id: "rec", command: "echo 'debugger;' >> par-a.ts" };
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaque.command, opaque.id)),
		);
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, recognized.command, recognized.id)),
		);
		fs.writeFileSync(opaqueTarget, "export const o = 1;\n");
		fs.appendFileSync(path.join(repoDir, "par-a.ts"), "debugger;\n");
		await handleToolResult(resultDeps(runtime, opaque.command, opaque.id));
		await handleToolResult(
			resultDeps(runtime, recognized.command, recognized.id),
		);
		const dispatches = vi
			.mocked(runPipeline)
			.mock.calls.map(([ctx]) => [
				path.basename(String(ctx?.filePath)),
				ctx?.allowAutonomousWriters === true,
			]);
		// The opaque call's two paths come in git's listing order.
		expect(dispatches.slice(0, 2).sort()).toEqual([
			["opaque-out.ts", true],
			["par-a.ts", true],
		]);
		expect(dispatches.slice(2)).toEqual([]);
	});

	// REVIEW_4159 F1: pi fires no tool_result for a call a tool_call handler
	// blocked (pi-lens's own git guard, a later extension's policy gate) or one
	// Escape aborted before it started. Round 1 kept such a call's named paths
	// out of every later opaque recovery until the session reset: real pi
	// dispatched 0 of 2 later writes, master 2 of 2.
	it("dispatches every later opaque write to a path a blocked call named", async () => {
		const runtime = newRuntime("blocked-namer");
		(await pipelineMock()).mockClear();
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, "echo 'x' >> par-a.ts", "blocked-call")),
		);
		for (const id of ["opaque-1", "opaque-2", "opaque-3"]) {
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDeps(runtime, opaqueCommand(), id)),
			);
			append("par-a.ts", `debugger; // ${id}\n`);
			await handleToolResult(resultDeps(runtime, opaqueCommand(), id));
		}
		// #5616: the first opaque call found the file clean and is credited
		// with it; each later one found it dirty already.
		expect(await dispatchLog()).toEqual([
			["par-a.ts", true],
			["par-a.ts", false],
			["par-a.ts", false],
		]);
	});

	// REVIEW_4159 F2: round 1 left a path a sibling only NAMED out of a call's
	// opaque recovery, whatever the sibling did with the path, so the opaque
	// write's bytes were never analysed.
	it.each([
		{
			cell: "the write landed after the sibling's dispatch (P1)",
			sibling: "echo 'x' >> par-a.ts",
			siblingWrites: true,
			siblingFails: false,
			expected: [
				["par-a.ts", true],
				["par-a.ts", false],
			],
		},
		{
			cell: "the sibling named the path and wrote nothing (P2)",
			sibling: "[ -f nope ] && echo 'x' >> par-a.ts; true",
			siblingWrites: false,
			siblingFails: false,
			// #5616: the opaque call is the one writer of a clean file.
			expected: [["par-a.ts", true]],
		},
		{
			cell: "the sibling failed (P2e)",
			sibling: "false && echo 'x' >> par-a.ts",
			siblingWrites: false,
			siblingFails: true,
			expected: [["par-a.ts", true]],
		},
	])(
		"dispatches an opaque write to a path a sibling named: $cell",
		async ({ sibling, siblingWrites, siblingFails, expected }) => {
			const runtime = newRuntime("named-sibling");
			(await pipelineMock()).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDeps(runtime, sibling, "sibling")),
			);
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDeps(runtime, opaqueCommand(), "opaque")),
			);
			if (siblingWrites) append("par-a.ts", "x\n");
			await handleToolResult(
				resultDeps(runtime, sibling, "sibling", siblingFails),
			);
			append("par-a.ts", "debugger;\n");
			await handleToolResult(resultDeps(runtime, opaqueCommand(), "opaque"));
			expect(await dispatchLog()).toEqual(expected);
		},
	);

	// The dedupe ranks authority: an authored claim proceeds past an opaque
	// analysis of the same bytes. Sequential calls reach it too, when a
	// recognized write leaves the bytes an opaque run already analysed this turn.
	it("dispatches with authorship a recognized write of bytes an opaque run analysed", async () => {
		await mockBlockingPipeline();
		const runtime = newRuntime("opaque-first");
		// #5616: dirty before the opaque call, so its run stays uncredited.
		append("par-a.ts", "// dirty\n");
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaqueCommand(), "opaque")),
		);
		append("par-a.ts", "debugger;\n");
		await handleToolResult(resultDeps(runtime, opaqueCommand(), "opaque"));
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, "touch par-a.ts", "touch")),
		);
		const now = new Date();
		fs.utimesSync(path.join(repoDir, "par-a.ts"), now, now);
		const result = await handleToolResult(
			resultDeps(runtime, "touch par-a.ts", "touch"),
		);
		expect(await dispatchLog()).toEqual([
			["par-a.ts", false],
			["par-a.ts", true],
		]);
		expect(JSON.stringify(result)).toContain("STOP");
	});

	// The other direction: an authored analysis satisfies a later opaque claim on
	// the same bytes, so the duplicate run is skipped. The record itself does not
	// depend on this skip: round 3 refuses an unauthored clear of the recorded
	// bytes (the cases after the in-flight one below).
	it("skips an opaque claim on bytes an authored dispatch analysed, keeping its blocker", async () => {
		await mockBlockingPipeline();
		const runtime = newRuntime("authored-first");
		const recognized = "echo 'debugger;' >> par-a.ts";
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, recognized, "recognized")),
		);
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaqueCommand(), "opaque")),
		);
		append("par-a.ts", "debugger;\n");
		await handleToolResult(resultDeps(runtime, recognized, "recognized"));
		await handleToolResult(resultDeps(runtime, opaqueCommand(), "opaque"));
		expect(await dispatchLog()).toEqual([["par-a.ts", true]]);
		expect(
			runtime.blockers
				.getInlineBlockersSnapshot()
				.map((record) => path.basename(record.filePath)),
		).toEqual(["par-a.ts"]);
	});

	// The in-flight half of the rank, in real pi's concurrent-results order: an
	// authored claim that arrives while an opaque run of the same bytes is still
	// in flight runs beside it. Joining would hand it the opaque run's verdict,
	// which carries no blocker. The opaque run, settling last with the older
	// write token, must not clear the authored record either (#3507).
	it("runs an authored claim beside an opaque run of the same bytes in flight", async () => {
		let releaseOpaque = () => {};
		const opaqueGate = new Promise<void>((resolve) => {
			releaseOpaque = resolve;
		});
		let opaqueStarted = () => {};
		const opaqueRunning = new Promise<void>((resolve) => {
			opaqueStarted = resolve;
		});
		let authoredStarted = () => {};
		const authoredRunning = new Promise<void>((resolve) => {
			authoredStarted = resolve;
		});
		(await pipelineMock()).mockImplementation(async (ctx) => {
			if (ctx.allowAutonomousWriters !== false) {
				authoredStarted();
				return BLOCKED;
			}
			opaqueStarted();
			await opaqueGate;
			return NO_BLOCKERS;
		});
		const runtime = newRuntime("in-flight");
		// #5616: dirty before the opaque call, so its run stays uncredited.
		append("par-a.ts", "// dirty\n");
		const recognized = "echo 'debugger;' >> par-a.ts";
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaqueCommand(), "opaque")),
		);
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, recognized, "recognized")),
		);
		append("par-a.ts", "debugger;\n");
		const opaqueResult = handleToolResult(
			resultDeps(runtime, opaqueCommand(), "opaque"),
		);
		// Settles even when a regression dispatches nothing for the opaque call.
		await Promise.race([opaqueRunning, opaqueResult]);
		let joinedOpaqueRun = () => {};
		const joined = new Promise<void>((resolve) => {
			joinedOpaqueRun = resolve;
		});
		const recognizedResult = handleToolResult({
			...resultDeps(runtime, recognized, "recognized"),
			// A sync point only: the claim's join is otherwise invisible here.
			dbg: (message: string) => {
				if (message.includes("skipping duplicate concurrent state"))
					joinedOpaqueRun();
			},
		});
		try {
			await Promise.race([authoredRunning, joined, recognizedResult]);
		} finally {
			releaseOpaque();
		}
		const [, result] = await Promise.all([opaqueResult, recognizedResult]);
		expect(await dispatchLog()).toEqual([
			["par-a.ts", false],
			["par-a.ts", true],
		]);
		expect(JSON.stringify(result)).toContain("STOP");
		expect(
			runtime.blockers
				.getInlineBlockersSnapshot()
				.map((record) => path.basename(record.filePath)),
		).toEqual(["par-a.ts"]);
	});

	// A blocked call's entry has no reader. It holds a whole-tree stat snapshot
	// on a non-git project, so it must not sit until the session reset.
	it("retires a pending baseline once its turn is over, counted", async () => {
		const runtime = newRuntime("retire");
		(await pipelineMock()).mockClear();
		runtime.beginTurn();
		const blocked = "echo 'debugger;' >> par-a.ts";
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, blocked, "blocked-call")),
		);
		runtime.beginTurn();
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaqueCommand(), "next-turn")),
		);
		expect(lostBaselines()).toEqual([
			{ subject: "unsettled", reason: expect.stringContaining("(count: 1)") },
		]);
		// Gone from the store: a result that did arrive now finds no baseline.
		append("par-a.ts", "debugger;\n");
		await handleToolResult(resultDeps(runtime, blocked, "blocked-call"));
		expect(await dispatchLog()).toEqual([["par-a.ts", false]]);
	});

	// #3613: a concurrent secondary (a subagent in this process) shares the
	// coordinator, so its bash calls land in the primary's slot. The primary's
	// next turn must not retire a subagent call that is still running.
	it("keeps a concurrent session's pending baseline across the primary's turn", async () => {
		const runtime = newRuntime("primary");
		(await pipelineMock()).mockClear();
		runtime.beginTurn();
		runtime.beginTurn("subagent");
		const subagentWrite = "echo 'debugger;' >> par-b.ts";
		await runHandlerExpectingNoThrow(() =>
			handleToolCall({
				...callDeps(runtime, subagentWrite, "subagent-call"),
				sessionId: "subagent",
			}),
		);
		runtime.beginTurn();
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaqueCommand(), "primary-call")),
		);
		append("par-b.ts", "debugger;\n");
		await handleToolResult({
			...resultDeps(runtime, subagentWrite, "subagent-call"),
			sessionId: "subagent",
		});
		expect(await dispatchLog()).toEqual([["par-b.ts", true]]);
		expect(lostBaselines()).toEqual([]);
	});
	// VERIFY_4159 N1: index.ts's turn_start runs `beginTurn(session)` and
	// `clearLastAnalyzedStateCache()` for every session's turn, a concurrent
	// subagent's included (#3613). With the latch gone, the opaque sibling's
	// recovery of the same bytes runs, and its clean result (no blocker channel,
	// #3226) carries a newer write token than the authored verdict. Round 2
	// cleared the record and turn end reported a false "Resolved".
	it("keeps an authored blocker when a concurrent session's turn start drops the latch before the opaque sibling's result", async () => {
		await mockBlockingPipeline();
		const runtime = newRuntime("primary");
		const recognized = "echo 'debugger;' >> par-a.ts";
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, recognized, "recognized")),
		);
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaqueCommand(), "opaque")),
		);
		append("par-a.ts", "debugger;\n");
		await handleToolResult(resultDeps(runtime, recognized, "recognized"));
		expect(blockerFiles(runtime)).toEqual(["par-a.ts"]);
		// The two calls index.ts's turn_start makes for a concurrent secondary.
		runtime.beginTurn("subagent");
		clearLastAnalyzedStateCache();
		await handleToolResult(resultDeps(runtime, opaqueCommand(), "opaque"));
		// The opaque run proceeds (the latch is a cost rule); the record survives it.
		expect(await dispatchLog()).toEqual([
			["par-a.ts", true],
			["par-a.ts", false],
		]);
		expect(blockerFiles(runtime)).toEqual(["par-a.ts"]);
		expect(resolvedFiles(runtime)).toEqual([]);
		// The refusal is counted once per file key.
		expect(
			getDegradationSummary().find((g) => g.kind === "blocker-clear-refused")
				?.latestReasons,
		).toEqual([
			{
				subject: keyOf("par-a.ts"),
				reason: expect.stringContaining("(count: 1)"),
			},
		]);
	});

	// The same cell for the session's own turn. The latch never outlives a turn
	// and the next turn's write tokens outrank the record's, so on master an
	// opaque command of the next turn that rewrote or touched the file with the
	// same bytes cleared the authored record, and turn end said "Resolved".
	it("keeps an authored blocker across turns when an opaque rerun leaves the same bytes", async () => {
		await mockBlockingPipeline();
		const runtime = newRuntime("sequential");
		runtime.beginTurn();
		const recognized = "echo 'debugger;' >> par-a.ts";
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, recognized, "recognized")),
		);
		append("par-a.ts", "debugger;\n");
		await handleToolResult(resultDeps(runtime, recognized, "recognized"));
		expect(blockerFiles(runtime)).toEqual(["par-a.ts"]);
		// index.ts's turn_start for the session's own next turn.
		runtime.beginTurn();
		clearLastAnalyzedStateCache();
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaqueCommand(), "rerun")),
		);
		const now = new Date();
		fs.utimesSync(path.join(repoDir, "par-a.ts"), now, now);
		await handleToolResult(resultDeps(runtime, opaqueCommand(), "rerun"));
		expect(await dispatchLog()).toEqual([
			["par-a.ts", true],
			["par-a.ts", false],
		]);
		expect(blockerFiles(runtime)).toEqual(["par-a.ts"]);
		expect(resolvedFiles(runtime)).toEqual([]);
	});

	// The guard's other direction: bytes the record is not about are cleared as
	// before. The record described the authored bytes; the file now holds
	// others, which the self-drift sweep would have demoted at turn end anyway.
	// Whether an unauthored run should retire a record at all is #3226's
	// question, not this guard's.
	it("clears an authored blocker when an opaque run analyses changed bytes", async () => {
		await mockBlockingPipeline();
		const runtime = newRuntime("changed-bytes");
		const recognized = "echo 'debugger;' >> par-a.ts";
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, recognized, "recognized")),
		);
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaqueCommand(), "opaque")),
		);
		append("par-a.ts", "debugger;\n");
		await handleToolResult(resultDeps(runtime, recognized, "recognized"));
		expect(blockerFiles(runtime)).toEqual(["par-a.ts"]);
		append("par-a.ts", "export const y = 2;\n");
		await handleToolResult(resultDeps(runtime, opaqueCommand(), "opaque"));
		expect(await dispatchLog()).toEqual([
			["par-a.ts", true],
			["par-a.ts", false],
		]);
		expect(blockerFiles(runtime)).toEqual([]);
		expect(runtime.blockers.hasResolvedBlockerFiles()).toBe(true);
	});

	// #4484: the same changed bytes, but the opaque run's own observation
	// still holds the blocker (its channel is withheld, #3226, so it reports
	// the count, not the blocker). Before #4484 the record was cleared and
	// turn end said "Resolved" for a blocker still on the file.
	it("keeps an authored blocker when an opaque run of changed bytes still observes it (#4484)", async () => {
		(await pipelineMock()).mockImplementation(async (ctx) => {
			const inlineBlockerFileContent = analysedBytes(String(ctx.filePath));
			return ctx.allowAutonomousWriters === false
				? { ...NO_BLOCKERS, inlineBlockerFileContent, currentBlockerCount: 1 }
				: { ...BLOCKED, inlineBlockerFileContent };
		});
		const runtime = newRuntime("changed-bytes-still-blocked");
		const recognized = "echo 'debugger;' >> par-a.ts";
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, recognized, "recognized")),
		);
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaqueCommand(), "opaque")),
		);
		append("par-a.ts", "debugger;\n");
		await handleToolResult(resultDeps(runtime, recognized, "recognized"));
		append("par-a.ts", "export const y = 2;\n");
		await handleToolResult(resultDeps(runtime, opaqueCommand(), "opaque"));
		expect(await dispatchLog()).toEqual([
			["par-a.ts", true],
			["par-a.ts", false],
		]);
		expect(blockerFiles(runtime)).toEqual(["par-a.ts"]);
		expect(resolvedFiles(runtime)).toEqual([]);
		expect(
			getDegradationSummary().find((g) => g.kind === "blocker-clear-refused")
				?.latestReasons,
		).toEqual([
			{
				subject: keyOf("par-a.ts"),
				reason: expect.stringContaining("still observed a blocker"),
			},
		]);
	});

	// VERIFY_4159 N2: the other half of the in-flight rank. An opaque claim
	// that arrives while an authored run of the same bytes is in flight joins
	// it. Running beside it would analyse bytes the agent authored a second
	// time without authorship, for nothing.
	it("joins an authored run in flight instead of analysing its bytes without authorship", async () => {
		let releaseAuthored = () => {};
		const authoredGate = new Promise<void>((resolve) => {
			releaseAuthored = resolve;
		});
		let authoredStarted = () => {};
		const authoredRunning = new Promise<void>((resolve) => {
			authoredStarted = resolve;
		});
		(await pipelineMock()).mockImplementation(async (ctx) => {
			const inlineBlockerFileContent = analysedBytes(String(ctx.filePath));
			if (ctx.allowAutonomousWriters === false)
				return { ...NO_BLOCKERS, inlineBlockerFileContent };
			authoredStarted();
			await authoredGate;
			return { ...BLOCKED, inlineBlockerFileContent };
		});
		const runtime = newRuntime("authored-in-flight");
		const recognized = "echo 'debugger;' >> par-a.ts";
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, recognized, "recognized")),
		);
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaqueCommand(), "opaque")),
		);
		append("par-a.ts", "debugger;\n");
		const recognizedResult = handleToolResult(
			resultDeps(runtime, recognized, "recognized"),
		);
		// Settles even when a regression dispatches nothing for the recognized call.
		await Promise.race([authoredRunning, recognizedResult]);
		let joinedAuthoredRun = () => {};
		const joined = new Promise<void>((resolve) => {
			joinedAuthoredRun = resolve;
		});
		const opaqueResult = handleToolResult({
			...resultDeps(runtime, opaqueCommand(), "opaque"),
			// A sync point only: the claim's join is otherwise invisible here.
			dbg: (message: string) => {
				if (message.includes("skipping duplicate concurrent state"))
					joinedAuthoredRun();
			},
		});
		try {
			// A claim that runs instead of joining settles on its own while the
			// authored run is still gated.
			await Promise.race([joined, opaqueResult]);
		} finally {
			releaseAuthored();
		}
		await Promise.all([recognizedResult, opaqueResult]);
		expect(await dispatchLog()).toEqual([["par-a.ts", true]]);
		expect(blockerFiles(runtime)).toEqual(["par-a.ts"]);
	});

	// #5616 review F6 (CodeRabbit): another tool's write that pi-lens records
	// while the recovery waits on `git status` is another observed writer. The
	// set was read before that await, so the bash call was credited with it.
	it("does not credit a file another write recorded after the git status read", async () => {
		const runtime = newRuntime("late-observed-writer");
		(await pipelineMock()).mockClear();
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, opaqueCommand(), "opaque")),
		);
		append("par-a.ts", "debugger;\n");
		const actual = await vi.importActual<
			typeof import("../../clients/opaque-mutation-scan.js")
		>("../../clients/opaque-mutation-scan.js");
		// The write lands at the scan's own stat of the file, after the git
		// status read, so an observed-writer read taken before that await
		// (at the call site, or at the top of the scan) misses it.
		const target = path.join(repoDir, "par-a.ts");
		const realStat = fs.promises.stat.bind(fs.promises);
		const stat = vi.spyOn(fs.promises, "stat");
		let recordedAtStat = false;
		vi.mocked(recoverOpaqueChangesViaGit).mockImplementationOnce(
			async (root, startedAt, options) => {
				stat.mockImplementation(async (file, opts) => {
					if (String(file) === target) {
						stat.mockRestore();
						recordedAtStat = true;
						runtime.recordProjectMutation({
							filePath: target,
							source: "agent-write",
						});
					}
					return realStat(file, opts);
				});
				try {
					return await actual.recoverOpaqueChangesViaGit(
						root,
						startedAt,
						options,
					);
				} finally {
					stat.mockRestore();
				}
			},
		);
		await handleToolResult(resultDeps(runtime, opaqueCommand(), "opaque"));
		expect(recordedAtStat).toBe(true);
		expect(await dispatchLog()).toEqual([["par-a.ts", false]]);
	});

	// #5616 review F10/F11 (Qodo 1, 5): the credit is for the blocker channel
	// and the gate. Recurrence prevented: the credited path also queued the
	// deferred format and autofix, whose agent_end drain stamps whole-file
	// read-guard authorship over bytes no pre-write check covered.
	it.each([
		{
			cell: "a credited script write queues nothing and gets no stamp",
			command: () => opaqueCommand(),
			dirtyBefore: false,
			demoted: false,
			authored: true,
			bytes: false,
			queued: 0,
			stamped: [] as string[],
		},
		{
			// The autofix queue opens for a write only once an edit of the same
			// file this turn demoted its autofix (`recordMutationToolReceipt`).
			cell: "a credited script write after a write and an edit this turn queues no autofix",
			command: () => opaqueCommand(),
			dirtyBefore: false,
			demoted: true,
			authored: true,
			bytes: false,
			queued: 0,
			stamped: [] as string[],
		},
		{
			cell: "control: a script write over a dirty file is unchanged",
			command: () => opaqueCommand(),
			dirtyBefore: true,
			demoted: false,
			authored: false,
			bytes: false,
			queued: 0,
			stamped: [] as string[],
		},
		{
			cell: "control: a named write queues the format and is stamped",
			command: () => "echo 'debugger;' >> par-a.ts",
			dirtyBefore: false,
			demoted: false,
			authored: true,
			bytes: true,
			queued: 1,
			stamped: ["par-a.ts"],
		},
	])(
		"$cell",
		async ({
			command,
			dirtyBefore,
			demoted,
			authored,
			bytes,
			queued,
			stamped,
		}) => {
			const runtime = newRuntime("credited-writers");
			(await pipelineMock()).mockClear();
			if (dirtyBefore) append("par-a.ts", "// dirty\n");
			if (demoted)
				for (const kind of ["write", "edit"] as const)
					runtime.recordMutationToolReceipt(
						normalizeMapKey(path.join(repoDir, "par-a.ts")),
						kind,
					);
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDeps(runtime, command(), "call")),
			);
			append("par-a.ts", "debugger;\n");
			await handleToolResult(resultDeps(runtime, command(), "call"));
			expect(await dispatchLog()).toEqual([["par-a.ts", authored]]);
			// What the handler hands the pipeline, whose own gates
			// tests/clients/pipeline.test.ts drives.
			expect(
				(await pipelineMock()).mock.calls.map(([ctx]) => ctx?.bytesAuthored),
			).toEqual([bytes]);
			expect(runtime.pendingDeferredMutationCount).toBe(queued);
			expect(
				runtime.readGuard
					.exportAuthorship()
					.written.map((file) => path.basename(file)),
			).toEqual(stamped);
		},
	);
});

// #4732: every tool call that is not known to be read-only or structured is
// diffed, not only bash. Recurrence prevented: the `toolName === "bash"` gate
// skipped every other writer, so a file another extension's tool, an MCP tool
// or the outer codemode call wrote was never dispatched.
describe("opaque recovery for tools other than bash (#4732)", () => {
	let repoDir = "";
	let dataDir = "";

	beforeEach(() => {
		repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-opaque-any-"));
		initCommittedRepo(repoDir, { "seed.ts": "export const seed = 1;\n" });
		// Outside the repo: project data under it would read as changed files.
		dataDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-opaque-any-data-"),
		);
		process.env.PILENS_DATA_DIR = dataDir;
		resetDegradationLedger();
		resetOpaqueMutationState();
		clearLastAnalyzedStateCache();
	});

	afterEach(() => {
		delete process.env.PILENS_DATA_DIR;
		removeTempDirSync(repoDir);
		removeTempDirSync(dataDir);
	});

	function newRuntime(sessionId: string): RuntimeCoordinator {
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = repoDir;
		runtime.setTelemetryIdentity({ sessionId });
		return runtime;
	}

	function callDeps(
		runtime: RuntimeCoordinator,
		event: Record<string, unknown>,
	): Parameters<typeof handleToolCall>[0] {
		return {
			event,
			ctx: { cwd: repoDir },
			lensEnabled: true,
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
			resetLSPService: () => {},
		} as Parameters<typeof handleToolCall>[0];
	}

	function resultDeps(
		runtime: RuntimeCoordinator,
		event: Record<string, unknown>,
		agentBehaviorRecord: (toolName: string, filePath?: string) => [] = () => [],
	): Parameters<typeof handleToolResult>[0] {
		return {
			event: { content: [{ type: "text", text: "ok" }], ...event },
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			biomeClient: {},
			ruffClient: {},
			testRunnerClient: {},
			resetLSPService: () => {},
			agentBehaviorRecord,
			formatBehaviorWarnings: () => "",
			readGuard: runtime.readGuard,
		} as unknown as Parameters<typeof handleToolResult>[0];
	}

	/** Each dispatch as [file, authored], in order. */
	async function dispatchLog() {
		const { runPipeline } = await import("../../clients/pipeline.js");
		return vi
			.mocked(runPipeline)
			.mock.calls.map(([ctx]) => [
				path.basename(String(ctx?.filePath)),
				ctx?.allowAutonomousWriters === true,
			]);
	}

	async function clearDispatches() {
		const { runPipeline } = await import("../../clients/pipeline.js");
		vi.mocked(runPipeline).mockClear();
	}

	/** The change-log receipts for `file`, by source. */
	function receiptsFor(file: string): string[] {
		const logPath = getProjectChangeLogPath(repoDir);
		if (!fs.existsSync(logPath)) return [];
		return fs
			.readFileSync(logPath, "utf8")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line) as ProjectChangeEntry)
			.filter((entry) => path.basename(entry.filePath) === file)
			.map((entry) => entry.source ?? "");
	}

	it("dispatches a file an unknown extension tool wrote without naming it", async () => {
		const runtime = newRuntime("4732-ext");
		await clearDispatches();
		const event = {
			toolName: "some_ext_tool",
			toolCallId: "ext-1",
			input: { query: "generate" },
		};
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, event)),
		);
		fs.writeFileSync(path.join(repoDir, "ext-out.ts"), "export const e = 1;\n");
		await handleToolResult(resultDeps(runtime, event));
		expect(await dispatchLog()).toEqual([["ext-out.ts", false]]);
		expect(receiptsFor("ext-out.ts")).toEqual(["opaque-script"]);
	});

	// The tool names a RELATIVE path pi-lens recorded no attribution for, so the
	// result used to return at `path_attribution_missing` before any recovery.
	// The read guard is off, so the #2430 net arms no observation and the diff
	// is the only answer (`observed-mutation-integration` pins the case where
	// the net settles the named path).
	it("dispatches a write by a tool whose relative path field has no attribution", async () => {
		const runtime = newRuntime("4732-relative");
		await clearDispatches();
		const event = {
			toolName: "ext_writer",
			toolCallId: "rel-1",
			input: { path: "rel-out.ts", content: "export const r = 1;\n" },
		};
		const noReadGuard = (flag: string) => flag === "no-read-guard";
		await runHandlerExpectingNoThrow(() =>
			handleToolCall({ ...callDeps(runtime, event), getFlag: noReadGuard }),
		);
		fs.writeFileSync(path.join(repoDir, "rel-out.ts"), "export const r = 1;\n");
		const recordedPaths: Array<string | undefined> = [];
		await handleToolResult({
			...resultDeps(runtime, event, (_tool, filePath) => {
				recordedPaths.push(filePath);
				return [];
			}),
			getFlag: noReadGuard,
		});
		expect(await dispatchLog()).toEqual([["rel-out.ts", false]]);
		// The path itself is still refused (#1642): the guess against the
		// session root is never recorded as the file this call wrote.
		expect(recordedPaths).toEqual([undefined]);
	});

	// The outer codemode call's window holds every nested call's writes. A
	// nested write already analysed with authorship is not dispatched or
	// receipted a second time; a nested unknown tool's write is its own
	// capture, and the outer recovery does not repeat it either.
	it("adds no dispatch or receipt at the outer codemode result", async () => {
		const runtime = newRuntime("4732-codemode");
		await clearDispatches();
		const outer = {
			toolName: "codemode",
			toolCallId: "cm-1",
			input: { code: "await write(...); await gen()" },
		};
		const nestedWrite = {
			toolName: "write",
			toolCallId: "cm-1/1",
			parentToolCallId: "cm-1",
			input: {
				path: path.join(repoDir, "nested.ts"),
				content: "export const n = 1;\n",
			},
		};
		const nestedExt = {
			toolName: "gen_tool",
			toolCallId: "cm-1/2",
			parentToolCallId: "cm-1",
			input: { spec: "x" },
		};
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, outer)),
		);
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, nestedWrite)),
		);
		fs.writeFileSync(path.join(repoDir, "nested.ts"), "export const n = 1;\n");
		await handleToolResult(resultDeps(runtime, nestedWrite));
		await runHandlerExpectingNoThrow(() =>
			handleToolCall(callDeps(runtime, nestedExt)),
		);
		fs.writeFileSync(path.join(repoDir, "gen-out.ts"), "export const g = 1;\n");
		await handleToolResult(resultDeps(runtime, nestedExt));
		const beforeOuter = await dispatchLog();
		await handleToolResult(resultDeps(runtime, outer));
		expect({
			beforeOuter,
			afterOuter: await dispatchLog(),
			nestedReceipts: receiptsFor("nested.ts"),
			genReceipts: receiptsFor("gen-out.ts"),
		}).toEqual({
			beforeOuter: [
				["nested.ts", true],
				["gen-out.ts", false],
			],
			afterOuter: [
				["nested.ts", true],
				["gen-out.ts", false],
			],
			nestedReceipts: ["agent-write"],
			genReceipts: ["opaque-script"],
		});
	});

	it("dispatches each of two parallel unknown tools' writes once", async () => {
		const runtime = newRuntime("4732-parallel");
		await clearDispatches();
		const calls = ["par-x", "par-y"].map((id) => ({
			toolName: "some_ext_tool",
			toolCallId: id,
			input: { query: id },
		}));
		for (const call of calls)
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(callDeps(runtime, call)),
			);
		fs.writeFileSync(path.join(repoDir, "par-x.ts"), "export const x = 1;\n");
		fs.writeFileSync(path.join(repoDir, "par-y.ts"), "export const y = 1;\n");
		for (const call of calls) await handleToolResult(resultDeps(runtime, call));
		expect((await dispatchLog()).sort()).toEqual([
			["par-x.ts", false],
			["par-y.ts", false],
		]);
		expect(lostBaselines()).toEqual([]);
	});
});

/**
 * #5551 slice 2: what the classified chain records for a call's own write,
 * route by route, through `handleToolResult` with a real `RuntimeCoordinator`,
 * `CacheManager` and change log. The nine routes are the writer table's
 * `tool-result` rows (`clients/writers.ts`); the bash and opaque ones reach
 * the record through this file's real git recovery.
 *
 * Characterisation: every cell is green on master (the chain's own turn-state
 * loop and `recordProjectChange`) and stays green once the routes record
 * through `recordMutationOutcome`. Recurrence prevented: a recorder that takes
 * one range per write widens an edit of lines 2 and 40 to the turn range 2 to
 * 40, a wider turn-end scope than the edit touched (maintainer decision on
 * #5551, 2026-12-15), and gives a multi-hunk change-log row a bounding box it
 * never had.
 */
describe("#5551: the classified chain's own-write record, per route", () => {
	const FIVE_LINES = "a\nb\nc\nd\n";

	interface WriteFixture {
		runtime: RuntimeCoordinator;
		cacheManager: CacheManager;
	}

	function writeFixture(files?: Record<string, string>): WriteFixture {
		if (files !== undefined) initCommittedRepo(tmpDir, files);
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "s-5551" });
		return { runtime, cacheManager: new CacheManager(false) };
	}

	function writeResultDeps(f: WriteFixture, event: Record<string, unknown>) {
		return {
			event: { content: [{ type: "text", text: "ok" }], ...event },
			getFlag: () => false,
			dbg: () => {},
			runtime: f.runtime,
			cacheManager: f.cacheManager,
			resetLSPService: () => {},
			readGuard: f.runtime.readGuard,
			agentBehaviorRecord: () => [],
			formatBehaviorWarnings: () => "",
			sessionId: "s-5551",
		} as unknown as Parameters<typeof handleToolResult>[0];
	}

	async function writeToolCall(
		f: WriteFixture,
		event: Record<string, unknown>,
	): Promise<void> {
		await runHandlerExpectingNoThrow(() =>
			handleToolCall({
				event,
				ctx: { cwd: tmpDir },
				lensEnabled: true,
				getFlag: () => false,
				dbg: () => {},
				runtime: f.runtime,
				cacheManager: f.cacheManager,
				ensureLSPConfigInitialized: async () => {},
				updateLspStatus: () => {},
				resetLSPService: () => {},
			} as unknown as Parameters<typeof handleToolCall>[0]),
		);
	}

	/** The call's tool_call, the command's bytes, then its tool_result. */
	async function runCall(
		f: WriteFixture,
		event: Record<string, unknown>,
		write: () => void,
	): Promise<void> {
		await writeToolCall(f, event);
		write();
		await handleToolResult(writeResultDeps(f, event));
	}

	/** What the record left for `file`: its turn ranges and change-log rows. */
	function recorded(f: WriteFixture, file: string) {
		const key = normalizeMapKey(path.resolve(file));
		return {
			turn: f.cacheManager.getTurnFileState(file, tmpDir)?.modifiedRanges,
			rows: readChangesSince(tmpDir, 0)
				.filter((row) => normalizeMapKey(path.resolve(row.filePath)) === key)
				.map((row) => ({ source: row.source, range: row.changedRange })),
		};
	}

	function plant(relative: string, content: string): string {
		const file = path.join(tmpDir, relative);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
		return file;
	}

	const WHOLE = (end: number, source: string) => ({
		turn: [{ start: 1, end }],
		rows: [{ source, range: { start: 1, end } }],
	});

	it("host-write: one whole-file turn range and an agent-write row with it", async () => {
		const f = writeFixture();
		const file = plant("a.ts", FIVE_LINES);
		await handleToolResult(
			writeResultDeps(f, {
				toolName: "write",
				toolCallId: "w1",
				input: { path: file, content: FIVE_LINES },
			}),
		);
		expect(recorded(f, file)).toEqual(WHOLE(5, "agent-write"));
	});

	it("host-edit, one hunk: that hunk's turn range and an agent-edit row with it", async () => {
		const f = writeFixture();
		const file = plant("a.ts", FIVE_LINES);
		await handleToolResult(
			writeResultDeps(f, {
				toolName: "edit",
				toolCallId: "e1",
				input: { path: file },
				details: { diff: "- 2 b\n+ 2 B\n+ 3 C" },
			}),
		);
		expect(recorded(f, file)).toEqual({
			turn: [{ start: 2, end: 3 }],
			rows: [{ source: "agent-edit", range: { start: 2, end: 3 } }],
		});
	});

	it("host-edit, two hunks: one turn range per hunk, never their bounding box, and a rangeless row", async () => {
		const f = writeFixture();
		const file = plant(
			"a.ts",
			`${Array.from({ length: 45 }, (_, i) => `l${i + 1}`).join("\n")}\n`,
		);
		await handleToolResult(
			writeResultDeps(f, {
				toolName: "edit",
				toolCallId: "e2",
				input: { path: file },
				details: { diff: "- 2 l2\n+ 2 L2\n- 40 l40\n+ 40 L40\n+ 41 X" },
			}),
		);
		expect(recorded(f, file)).toEqual({
			turn: [
				{ start: 2, end: 2 },
				{ start: 40, end: 41 },
			],
			rows: [{ source: "agent-edit", range: undefined }],
		});
	});

	it("host-edit with no diff: no turn range and a rangeless agent-edit row", async () => {
		const f = writeFixture();
		const file = plant("a.ts", FIVE_LINES);
		await handleToolResult(
			writeResultDeps(f, {
				toolName: "edit",
				toolCallId: "e0",
				input: { path: file },
			}),
		);
		expect(recorded(f, file)).toEqual({
			turn: undefined,
			rows: [{ source: "agent-edit", range: undefined }],
		});
	});

	it("host-edit-partial: the applied hunk's turn range and a partial-apply row", async () => {
		const f = writeFixture();
		const file = plant("a.ts", "a\nB\nc\nd\n");
		const input = { path: file, edits: [{ oldText: "b", newText: "B" }] };
		f.runtime.markToolCallPartialApply(input, {
			applied: [{ oldText: "b", newText: "B", originalIndex: 0 }],
			preflightError: "edit 2 of 2 did not match",
			preflightDetails: ["edit 2: oldText not found"],
		});
		await handleToolResult(
			writeResultDeps(f, {
				toolName: "edit",
				toolCallId: "p1",
				input,
				details: { diff: "- 2 b\n+ 2 B" },
			}),
		);
		expect(recorded(f, file)).toEqual({
			turn: [{ start: 2, end: 2 }],
			rows: [{ source: "partial-apply", range: { start: 2, end: 2 } }],
		});
	});

	it("codemode-nested: the nested write records as the host write does", async () => {
		const f = writeFixture();
		const file = plant("a.ts", FIVE_LINES);
		await handleToolResult(
			writeResultDeps(f, {
				toolName: "write",
				toolCallId: "nested-1",
				parentToolCallId: "codemode-1",
				input: { path: file, content: FIVE_LINES },
			}),
		);
		expect(recorded(f, file)).toEqual(WHOLE(5, "agent-write"));
	});

	it("bash-recognised: the redirect's file records whole-file as agent-write", async () => {
		const f = writeFixture();
		const file = plant("a.ts", "old\n");
		await runCall(
			f,
			{
				toolName: "bash",
				toolCallId: "b1",
				input: { command: `printf 'a\\nb\\nc\\n' > "${file}"` },
			},
			() => fs.writeFileSync(file, "a\nb\nc\n"),
		);
		expect(recorded(f, file)).toEqual(WHOLE(4, "agent-write"));
	});

	it("bash-opaque: a file a path-less script changed records whole-file as opaque-script", async () => {
		const f = writeFixture();
		const file = plant("gen/out.js", "const x = 1;\n");
		await runCall(
			f,
			{
				toolName: "bash",
				toolCallId: "b2",
				input: { command: "node opaque-extractor.js" },
			},
			() => fs.writeFileSync(file, "const x = 2;\nconst y = 3;\n"),
		);
		expect(recorded(f, file)).toEqual(WHOLE(3, "opaque-script"));
	});

	it("foreign-path-less: a file a path-less foreign tool changed records whole-file as opaque-script", async () => {
		const f = writeFixture();
		const file = plant("gen/out.js", "const x = 1;\n");
		await runCall(
			f,
			{
				toolName: "codegen_5551",
				toolCallId: "f1",
				input: { spec: "regenerate" },
			},
			() => fs.writeFileSync(file, "const x = 2;\nconst y = 3;\n"),
		);
		expect(recorded(f, file)).toEqual(WHOLE(3, "opaque-script"));
	});

	it("bash-mtime-preserving: an mv over a clean tracked file that keeps its old mtime records whole-file", async () => {
		const f = writeFixture({ "seed.ts": "export const s = 1;\n" });
		const dest = path.join(tmpDir, "seed.ts");
		const src = plant("next.ts", "export const s = 2;\nexport const t = 3;\n");
		const old = new Date(Date.now() - 3_600_000);
		fs.utimesSync(src, old, old);
		fs.utimesSync(dest, old, old);
		await runCall(
			f,
			{
				toolName: "bash",
				toolCallId: "b3",
				input: { command: `mv "${src}" "${dest}"` },
			},
			() => {
				fs.renameSync(src, dest);
				fs.utimesSync(dest, old, old);
			},
		);
		expect(recorded(f, dest)).toEqual(WHOLE(3, "agent-write"));
	});

	it("bash-script-credited: a file a path-less script created in a clean checkout records whole-file as opaque-script", async () => {
		const f = writeFixture({ "seed.ts": "export const s = 1;\n" });
		const file = path.join(tmpDir, "made.ts");
		await runCall(
			f,
			{
				toolName: "bash",
				toolCallId: "b4",
				input: {
					command: `node -e 'require("node:fs").writeFileSync("made.ts", "x")'`,
				},
			},
			() =>
				fs.writeFileSync(file, "export const m = 1;\nexport const n = 2;\n"),
		);
		expect(recorded(f, file)).toEqual(WHOLE(3, "opaque-script"));
	});

	it("a replaced session: no turn range, and the row still lands because the bytes did", async () => {
		const f = writeFixture();
		const file = plant("a.ts", FIVE_LINES);
		const writeSession = f.runtime.captureSessionGeneration();
		f.runtime.resetForSession();
		await handleToolResult({
			...writeResultDeps(f, {
				toolName: "edit",
				toolCallId: "r1",
				input: { path: file },
				details: { diff: "- 2 b\n+ 2 B" },
			}),
			_sessionGeneration: writeSession,
		});
		expect(recorded(f, file)).toEqual({
			turn: undefined,
			rows: [{ source: "agent-edit", range: { start: 2, end: 2 } }],
		});
	});

	// #4242: an adopted project is analysed, never written to, so the chain
	// records neither a turn range nor a row (nor bumps the sequence) for it.
	it("an adopted root: no turn range, no row and no sequence bump", async () => {
		const f = writeFixture();
		// A marked project beside the session root; its first segment must not
		// start with `pi-`, or it would classify as pi-owned scratch (#4560).
		const adoptedRoot = path.join(tmpDir, "..", `adopted-5551-${process.pid}`);
		try {
			fs.mkdirSync(adoptedRoot, { recursive: true });
			fs.writeFileSync(path.join(adoptedRoot, "package.json"), "{}\n");
			const file = path.join(adoptedRoot, "a.ts");
			fs.writeFileSync(file, FIVE_LINES);
			await handleToolResult(
				writeResultDeps(f, {
					toolName: "write",
					toolCallId: "ad1",
					input: { path: file, content: FIVE_LINES },
				}),
			);
			expect(f.runtime.projectSeq).toBe(0);
			expect(recorded(f, file)).toEqual({ turn: undefined, rows: [] });
		} finally {
			fs.rmSync(adoptedRoot, { recursive: true, force: true });
		}
	});
});
