import * as path from "node:path";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fileUtils from "../../clients/file-utils.js";
import {
	_resetTrackedFilesCacheForTests,
	_resetUntrackedIgnoredCacheForTests,
	collectTrackedFiles,
	collectUntrackedIgnoredIds,
	parseTrackedFilesOutput,
	parseUntrackedIgnoredOutput,
} from "../../clients/git-tracked-ignore.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	normalizeEphemeralMapKey,
	normalizeMapKey,
} from "../../clients/path-utils.js";
import * as safeSpawn from "../../clients/safe-spawn.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";
import { gitExecFileSync } from "../support/git-fixture-env.js";
import {
	capThenAbortedSpawnResult,
	capThenTimedOutSpawnResult,
} from "../support/spawn-shapes.js";

describe("Git directory exclusions", () => {
	afterEach(() => vi.restoreAllMocks());

	it("keeps joined tracked IDs for ordinary and unusual Git spellings", async () => {
		// Reusing a root prefix must not double a separator or skip dot folding.
		const component = fc.constantFrom(
			"src",
			"ABC",
			"é",
			".env",
			"",
			".",
			"..",
			"a\\b",
		);
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(process.cwd(), path.parse(process.cwd()).root, "."),
				fc.array(component, { maxLength: 6 }),
				(cwd, parts) => {
					const rel = [...parts, "File.ts"].join("/");
					const joined = path.join(normalizeMapKey(cwd), rel);
					expect([...parseTrackedFilesOutput(rel, cwd)]).toEqual([
						normalizeEphemeralMapKey(joined),
					]);
				},
			),
		);
	});

	it.each([
		["tracked", parseTrackedFilesOutput],
		["untracked-ignored", parseUntrackedIgnoredOutput],
	] as const)("checks a run of %s siblings once per parent", (_site, parse) => {
		// A shared leaf directory name does not imply a shared ancestor verdict.
		const cwd = process.cwd();
		const check = vi.spyOn(fileUtils, "isExcludedDirName");
		const ids = parse(
			[
				"src/data/a.ts",
				"src/data/b.py",
				"dist/data/c.ts",
				"dist/data/d.py",
				"",
				"build",
				"distx",
				"lib/data/dist",
				"src/data/e.ts",
			].join("\0"),
			cwd,
		);
		expect([...ids].map((id) => path.basename(id))).toEqual([
			"a.ts",
			"b.py",
			"build",
			"distx",
			"dist",
			"e.ts",
		]);
		expect(check.mock.calls.filter(([name]) => name === "dist")).toHaveLength(
			1,
		);
		expect(check.mock.calls.filter(([name]) => name === "src")).toHaveLength(2);
	});
});

describe("parseUntrackedIgnoredOutput", () => {
	it("parses NUL-separated names into normalized ids, skipping blanks", () => {
		const cwd = process.cwd();
		const ids = parseUntrackedIgnoredOutput(
			["clients/orphan.js", "", "scripts/tmp.mjs"].join("\0"),
			cwd,
		);
		expect(ids.size).toBe(2);
	});
});

describe("collectUntrackedIgnoredIds (#694)", () => {
	beforeEach(() => {
		_resetUntrackedIgnoredCacheForTests();
		_resetTrackedFilesCacheForTests();
		resetDegradationLedger();
	});
	afterEach(() => {
		_resetUntrackedIgnoredCacheForTests();
		_resetTrackedFilesCacheForTests();
		vi.restoreAllMocks();
	});

	function initGitRepo(cwd: string): void {
		gitExecFileSync("git", ["init", "-q"], { cwd });
		gitExecFileSync("git", ["config", "user.email", "test@example.com"], {
			cwd,
		});
		gitExecFileSync("git", ["config", "user.name", "Test"], { cwd });
	}

	it("returns the untracked-AND-ignored set, excluding tracked files that merely match the pattern", async () => {
		const env = setupTestEnvironment("pi-lens-git-tracked-ignore-");
		try {
			initGitRepo(env.tmpDir);
			const vendorPath = createTempFile(
				env.tmpDir,
				"src/vendor.js",
				"exports.vendor = 1;\n",
			);
			gitExecFileSync("git", ["add", "src/vendor.js"], { cwd: env.tmpDir });
			gitExecFileSync("git", ["commit", "-q", "-m", "vendor"], {
				cwd: env.tmpDir,
			});
			createTempFile(env.tmpDir, ".gitignore", "*.js\n");
			const genPath = createTempFile(
				env.tmpDir,
				"src/gen.js",
				"exports.gen = 1;\n",
			);

			const ids = await collectUntrackedIgnoredIds(env.tmpDir);
			expect(ids).toBeDefined();
			expect(ids?.has(normalizeMapKey(genPath))).toBe(true);
			expect(ids?.has(normalizeMapKey(vendorPath))).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it.each([
		["untracked-ignored", collectUntrackedIgnoredIds],
		["tracked", collectTrackedFiles],
	] as const)(
		"fails closed when %s git ls-files output is truncated",
		async (site, collect) => {
			vi.spyOn(safeSpawn, "safeSpawnAsync").mockResolvedValue({
				stdout: "partial/path.ts\n",
				stderr: "",
				status: 1,
				outputTruncated: true,
			});

			expect(await collect(process.cwd())).toBeUndefined();
			expect(getDegradationSummary()).toEqual([
				{
					kind: "git-tracked-ignore-truncated",
					count: 1,
					droppedCount: 0,
					latestReasons: [
						{
							subject: `git-ls-files:${site}`,
							reason: "safeSpawnAsync capped git ls-files stdout",
						},
					],
				},
			]);
		},
	);

	it.each([
		{
			site: "untracked-ignored",
			collect: collectUntrackedIgnoredIds,
			resultFactory: capThenTimedOutSpawnResult,
		},
		{
			site: "tracked",
			collect: collectTrackedFiles,
			resultFactory: capThenTimedOutSpawnResult,
		},
		{
			site: "untracked-ignored",
			collect: collectUntrackedIgnoredIds,
			resultFactory: capThenAbortedSpawnResult,
		},
		{
			site: "tracked",
			collect: collectTrackedFiles,
			resultFactory: capThenAbortedSpawnResult,
		},
	])(
		"does not label a capped $site listing as truncated after timeout or abort",
		async ({ collect, resultFactory }) => {
			vi.spyOn(safeSpawn, "safeSpawnAsync").mockResolvedValue(
				resultFactory({ stdout: "partial/path.ts\n" }),
			);

			expect(await collect(process.cwd())).toBeUndefined();
			expect(getDegradationSummary()).toEqual([]);
		},
	);

	it.each([
		["untracked-ignored", collectUntrackedIgnoredIds],
		["tracked", collectTrackedFiles],
	] as const)("caps %s git ls-files stdout", async (_site, collect) => {
		const spawn = vi.spyOn(safeSpawn, "safeSpawnAsync").mockResolvedValue({
			stdout: "tracked/path.ts\n",
			stderr: "",
			status: 0,
		});

		await collect(process.cwd());

		expect(spawn).toHaveBeenCalledWith(
			"git",
			expect.any(Array),
			expect.objectContaining({ maxOutputBytes: 16 * 1024 * 1024 }),
		);
	});

	// Recurrence (#6375): without `-z` git quotes a non-ASCII or quoted name and
	// a line trim ate its blanks, so the id named no file.
	it("ids every name git lists as the file on disk", async () => {
		const env = setupTestEnvironment("pi-lens-git-tracked-ignore-names-");
		try {
			initGitRepo(env.tmpDir);
			const names = ["caf\u00e9.ts", "sp ace.ts", " lead.ts"];
			if (process.platform !== "win32") names.push('q"uote.ts', "trail.ts ");
			createTempFile(env.tmpDir, ".gitignore", "ignored/\n");
			const tracked = names.map((name) =>
				createTempFile(env.tmpDir, `src/${name}`, "1;\n"),
			);
			const ignored = names.map((name) =>
				createTempFile(env.tmpDir, `ignored/${name}`, "1;\n"),
			);
			gitExecFileSync("git", ["add", "src"], { cwd: env.tmpDir });

			const ids = await collectUntrackedIgnoredIds(env.tmpDir);
			expect([...(ids ?? [])].sort()).toEqual(
				ignored.map((file) => normalizeMapKey(file)).sort(),
			);
			const listed = await collectTrackedFiles(env.tmpDir);
			expect([...(listed ?? [])].sort()).toEqual(
				tracked
					.map((file) => normalizeEphemeralMapKey(normalizeMapKey(file)))
					.sort(),
			);
		} finally {
			env.cleanup();
		}
	});

	it("degrades to undefined (no throw) outside a git repo", async () => {
		const env = setupTestEnvironment("pi-lens-git-tracked-ignore-nogit-");
		try {
			const ids = await collectUntrackedIgnoredIds(env.tmpDir);
			expect(ids).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});

	it("memoizes within the TTL window: a file created after the first call is not yet reflected", async () => {
		const env = setupTestEnvironment("pi-lens-git-tracked-ignore-ttl-");
		try {
			initGitRepo(env.tmpDir);
			createTempFile(env.tmpDir, ".gitignore", "*.js\n");
			gitExecFileSync("git", ["add", ".gitignore"], { cwd: env.tmpDir });
			gitExecFileSync("git", ["commit", "-q", "-m", "init"], {
				cwd: env.tmpDir,
			});

			const first = await collectUntrackedIgnoredIds(env.tmpDir);
			expect(first?.size ?? 0).toBe(0);

			const laterPath = createTempFile(
				env.tmpDir,
				"src/later.js",
				"exports.later = 1;\n",
			);
			// Same process, within the TTL window: the cached (stale) result is
			// reused rather than re-spawning git — this is the whole point of the
			// memoization (a hot per-edit rebuild loop must not spawn per file).
			const second = await collectUntrackedIgnoredIds(env.tmpDir);
			expect(second).toBe(first);
			expect(second?.has(normalizeMapKey(laterPath))).toBe(false);

			// After an explicit reset (simulating TTL expiry), the fresh file is seen.
			_resetUntrackedIgnoredCacheForTests();
			const third = await collectUntrackedIgnoredIds(env.tmpDir);
			expect(third?.has(normalizeMapKey(laterPath))).toBe(true);
		} finally {
			env.cleanup();
		}
	});
});
// flake-shape: real-process-spawn — real git children decide tracked-versus-ignored files from index state no stub reproduces
