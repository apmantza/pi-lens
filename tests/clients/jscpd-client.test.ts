import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fileUtils from "../../clients/file-utils.js";
import { gatedPromise } from "../support/fault-injection.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "./test-utils.js";

// #4133: record the report-directory cleanup the scan-setup guard must reach.
// The `node:fs` namespace is not spy-writable, so the seam is a delegating
// `rmSync` mock that still performs the real removal.
const { trackedRmSync } = vi.hoisted(() => ({
	trackedRmSync: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	trackedRmSync.mockImplementation(actual.rmSync);
	return { ...actual, rmSync: trackedRmSync };
});

const ensureTool = vi.fn();
const findNodeToolBinary = vi.fn();

vi.mock("../../clients/installer/index.js", async (importOriginal) => ({
	// #5410 D9: `shouldAutoInstallTool` reads the opt-in off the real `TOOLS`.
	TOOLS: (
		await importOriginal<typeof import("../../clients/installer/index.js")>()
	).TOOLS,
	// #2140: the probe resolver asks the installer for a release-managed
	// binary (`~/.pi-lens/bin`) before falling back to PATH. Undefined is
	// "no managed install", which is what these tests already assumed.
	findManagedToolBinary: vi.fn(async () => undefined),
	ensureTool,
	// #1612: resolveAvailableOrInstallUnshared reads these on the install-
	// success path to derive honest evidence rather than asserting "succeeded".
	getInstallAttempt: vi.fn(() => undefined),
	// #1636: read alongside getInstallAttempt for the compensating row's
	// `resolved` tag. Undefined falls back to "cache".
	getLastEnsureResolutionSource: vi.fn(() => undefined),
	getToolInstallStrategy: vi.fn(() => undefined),
	resetPathWalkMemo: vi.fn(),
	// Seam probes route through this on cached hits (#1203); default spawnable.
	isSpawnableCommand: vi.fn(async () => true),
}));
vi.mock("../../clients/package-manager.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../clients/package-manager.js")
	>()),
	findNodeToolBinary,
}));

vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	safeSpawnAsync: vi.fn(async () => ({
		error: undefined,
		status: 0,
		stdout: "",
		stderr: "",
	})),
}));

describe("jscpd-client", () => {
	beforeEach(async () => {
		const safeSpawnMod = await import("../../clients/safe-spawn.js");
		vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();
		vi.mocked(safeSpawnMod.safeSpawnAsync).mockResolvedValue({
			error: undefined,
			status: 0,
			stdout: "",
			stderr: "",
		});
		ensureTool.mockReset();
		findNodeToolBinary.mockReset();
		const helpers =
			await import("../../clients/dispatch/runners/utils/runner-helpers.js");
		helpers.resetDispatchAvailabilityState();
		findNodeToolBinary.mockResolvedValue(null);
	});

	it("uses the managed executable after PATH installation", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");
		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-managed-");
		// Must be fully qualified under the HOST's semantics (`isFullyQualified`
		// in clients/path-utils.ts), not just POSIX-absolute — on win32 a
		// leading "/" alone is ambient-drive-relative, not fully qualified, so
		// a bare "/fake/managed/jscpd" silently fails the client's
		// `isFullyQualified(resolved)` gate and the client falls through to
		// npx instead of the managed path (#1491).
		const managed =
			process.platform === "win32"
				? String.raw`C:\fake\managed\jscpd.exe`
				: "/fake/managed/jscpd";
		try {
			fs.writeFileSync(path.join(tmpDir, "src.ts"), "const x = 1;\n");
			ensureTool.mockResolvedValue(managed);
			vi.mocked(safeSpawnMod.safeSpawnAsync)
				.mockResolvedValueOnce({
					error: Object.assign(new Error("not found"), { code: "ENOENT" }),
					failure: "spawn",
					spawnFailure: { kind: "tool-not-found" } as never,
					status: 1,
					stdout: "",
					stderr: "",
				})
				.mockResolvedValue({
					error: undefined,
					status: 0,
					stdout: "",
					stderr: "",
				});
			const result = await new JscpdClient().scan(tmpDir);
			expect(result.success).toBe(true);
			expect(vi.mocked(safeSpawnMod.safeSpawnAsync).mock.calls[1]?.[0]).toBe(
				managed,
			);
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	it("does not repeat a failed install inside its cooldown, and re-arms on a session reset", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");
		vi.mocked(safeSpawnMod.safeSpawnAsync).mockResolvedValue({
			error: Object.assign(new Error("not found"), { code: "ENOENT" }),
			failure: "spawn",
			spawnFailure: { kind: "tool-not-found" } as never,
			status: 1,
			stdout: "",
			stderr: "",
		});
		const client = new JscpdClient();
		expect(await client.ensureAvailable(process.cwd())).toBe(false);
		expect(ensureTool).toHaveBeenCalledTimes(1);
		await client.ensureAvailable(process.cwd());
		expect(ensureTool).toHaveBeenCalledTimes(1);
		const helpers =
			await import("../../clients/dispatch/runners/utils/runner-helpers.js");
		helpers.resetDispatchAvailabilityState();
		ensureTool.mockResolvedValue("jscpd");
		expect(await client.ensureAvailable(process.cwd())).toBe(true);
		expect(ensureTool).toHaveBeenCalledTimes(2);
	});

	it("scans when source exists in nested directories", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");

		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
		try {
			const srcFile = path.join(tmpDir, "src", "feature", "index.ts");
			fs.mkdirSync(path.dirname(srcFile), { recursive: true });
			fs.writeFileSync(srcFile, "export const x = 1;\n");

			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<unknown>;
				ensureAvailable: (cwd?: string) => Promise<boolean>;
			};
			await client.ensureAvailable(tmpDir);
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockResolvedValue({
				error: undefined,
				status: 0,
				stdout: "",
				stderr: "",
			});

			await client.scan(tmpDir, 5, 50, true);

			expect(safeSpawnMod.safeSpawnAsync).toHaveBeenCalled();
			const args =
				vi.mocked(safeSpawnMod.safeSpawnAsync).mock.calls[0]?.[1] ?? [];
			const ignoreIndex = args.indexOf("--ignore");
			expect(ignoreIndex).toBeGreaterThan(-1);
			const ignorePattern = String(args[ignoreIndex + 1] ?? "");
			expect(ignorePattern).toContain("**/.turbo/**");
			expect(ignorePattern).toContain("**/.cache/**");
			expect(ignorePattern).toContain("**/*.js");
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	it("reports a nonzero exit with no report file as errored, never clean (#1736 sweep)", async () => {
		// jscpd (verified live, 3.5.10) writes NO report file both when it's
		// genuinely clean (exit 0) and when it crashes (nonzero exit, uncaught
		// exception). The missing-file check alone can't tell those apart --
		// the fix must also look at the exit status.
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");

		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-crash-");
		try {
			const srcFile = path.join(tmpDir, "src", "feature", "index.ts");
			fs.mkdirSync(path.dirname(srcFile), { recursive: true });
			fs.writeFileSync(srcFile, "export const x = 1;\n");

			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<{ success: boolean; clones: unknown[] }>;
				ensureAvailable: (cwd: string) => Promise<boolean>;
			};
			await client.ensureAvailable(process.cwd());
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockResolvedValue({
				error: undefined,
				status: 1,
				stdout: "",
				stderr: "Error: ENOENT: no such file or directory\n",
			});

			const result = await client.scan(tmpDir, 5, 50, true);

			expect(result.success).toBe(false);
			expect(result.clones).toHaveLength(0);
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	it("does not scan when only excluded directories contain source files", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");

		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
		try {
			const excludedFile = path.join(tmpDir, "node_modules", "pkg", "index.ts");
			fs.mkdirSync(path.dirname(excludedFile), { recursive: true });
			fs.writeFileSync(excludedFile, "export const x = 1;\n");

			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<{
					success: boolean;
					clones: unknown[];
				}>;
				ensureAvailable: (cwd: string) => Promise<boolean>;
			};
			await client.ensureAvailable(process.cwd());
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();

			const result = await client.scan(tmpDir, 5, 50, true);

			expect(result.success).toBe(true);
			expect(result.clones).toEqual([]);
			expect(safeSpawnMod.safeSpawnAsync).not.toHaveBeenCalled();
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	it("does not scan when no source files exist", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");

		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
		try {
			fs.writeFileSync(path.join(tmpDir, "README.md"), "hello\n");

			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<{
					success: boolean;
					clones: unknown[];
				}>;
				ensureAvailable: (cwd: string) => Promise<boolean>;
			};
			await client.ensureAvailable(process.cwd());
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();

			const result = await client.scan(tmpDir, 5, 50, true);

			expect(result.success).toBe(true);
			expect(result.clones).toEqual([]);
			expect(safeSpawnMod.safeSpawnAsync).not.toHaveBeenCalled();
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	// #747/#250 — internal root contract: belt-and-braces refusal so a future
	// caller that doesn't guard the root can't spawn a whole-$HOME jscpd walk.
	it("refuses to scan a root at/above the home directory without spawning (#747)", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");

		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
		try {
			const srcFile = path.join(tmpDir, "src", "index.ts");
			fs.mkdirSync(path.dirname(srcFile), { recursive: true });
			fs.writeFileSync(srcFile, "export const x = 1;\n");

			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
					options?: { homeDir?: string },
				) => Promise<{ success: boolean; clones: unknown[] }>;
				ensureAvailable: (cwd: string) => Promise<boolean>;
			};
			await client.ensureAvailable(process.cwd());
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();

			// cwd IS the home directory.
			const result = await client.scan(tmpDir, 5, 50, true, {
				homeDir: tmpDir,
			});

			expect(result.success).toBe(false);
			expect(result.clones).toEqual([]);
			expect(safeSpawnMod.safeSpawnAsync).not.toHaveBeenCalled();
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	// RECURRENCE GUARDED: #4911. The refusal compared spellings, so a HOME or a
	// root spelled through a link spawned jscpd over the whole home tree. Both
	// directions, each with a real directory link.
	it.each([["home-link"], ["root-link"]] as const)(
		"refuses to scan the home directory when the %s spelling names it (#4911)",
		async (kind) => {
			const { JscpdClient } = await import("../../clients/jscpd-client.js");
			const safeSpawnMod = await import("../../clients/safe-spawn.js");

			const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
			try {
				const home = path.join(tmpDir, "home");
				fs.mkdirSync(path.join(home, "src"), { recursive: true });
				fs.writeFileSync(
					path.join(home, "src", "index.ts"),
					"export const x = 1;\n",
				);
				const link = path.join(tmpDir, "link");
				fs.symlinkSync(home, link, "junction");

				const client = new JscpdClient(false);
				await client.ensureAvailable(process.cwd());
				vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();

				const result = await client.scan(
					kind === "root-link" ? link : home,
					5,
					50,
					true,
					{ homeDir: kind === "home-link" ? link : home },
				);

				expect(result.success).toBe(false);
				expect(safeSpawnMod.safeSpawnAsync).not.toHaveBeenCalled();
			} finally {
				await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
			}
		},
	);

	// #126 — language gate expanded beyond JS/TS

	for (const lang of [
		{ name: "Python", file: "main.py", body: "x = 1\n" },
		{ name: "Python stub", file: "main.pyi", body: "x: int = 1\n" },
		{ name: "Ruby Rake", file: "main.rake", body: "task :x do\nend\n" },
		{ name: "Dart", file: "main.dart", body: "void main() {}\n" },
		{ name: "Go", file: "main.go", body: "package main\n" },
		{ name: "Rust", file: "lib.rs", body: "pub fn x() {}\n" },
		{ name: "Java", file: "App.java", body: "class App {}\n" },
		{ name: "Ruby", file: "main.rb", body: "x = 1\n" },
		{ name: "PHP", file: "main.php", body: "<?php $x = 1;\n" },
		{ name: "Kotlin", file: "App.kt", body: "fun main() {}\n" },
		{ name: "Swift", file: "App.swift", body: "let x = 1\n" },
		{ name: "C++", file: "main.cpp", body: "int main() {}\n" },
		{ name: "C#", file: "App.cs", body: "class App {}\n" },
	]) {
		it(`scans when only ${lang.name} source files exist (#126)`, async () => {
			const { JscpdClient } = await import("../../clients/jscpd-client.js");
			const safeSpawnMod = await import("../../clients/safe-spawn.js");

			const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
			try {
				const srcFile = path.join(tmpDir, "src", lang.file);
				fs.mkdirSync(path.dirname(srcFile), { recursive: true });
				fs.writeFileSync(srcFile, lang.body);

				const client = new JscpdClient(false) as unknown as {
					scan: (
						cwd: string,
						minLines: number,
						minTokens: number,
						isTsProject: boolean,
					) => Promise<unknown>;
					ensureAvailable: (cwd: string) => Promise<boolean>;
				};
				await client.ensureAvailable(process.cwd());
				vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();

				await client.scan(tmpDir, 5, 50, false);

				// Pre-#126 these projects bailed at `hasSourceFilesRecursive`
				// without ever invoking jscpd. Confirm the spawn now happens.
				expect(safeSpawnMod.safeSpawnAsync).toHaveBeenCalled();
			} finally {
				await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
			}
		});
	}

	it("does NOT scan non-program names (.json/.md/.css/.vue/Makefile/Dockerfile) (#6384)", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");
		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
		try {
			for (const name of [
				"a.json",
				"a.md",
				"a.css",
				"a.vue",
				"Makefile",
				"Dockerfile",
			]) {
				fs.writeFileSync(path.join(tmpDir, name), "x\n");
			}
			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<{ success: boolean; clones: unknown[] }>;
				ensureAvailable: (cwd: string) => Promise<boolean>;
			};
			await client.ensureAvailable(process.cwd());
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();
			const result = await client.scan(tmpDir, 5, 50, false);
			expect(result.success).toBe(true);
			expect(result.clones).toEqual([]);
			expect(safeSpawnMod.safeSpawnAsync).not.toHaveBeenCalled();
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	it("does NOT scan languages without a jscpd tokenizer (e.g. Gleam, Zig, Fish)", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");

		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
		try {
			// Three deliberately unsupported extensions — extension regex must
			// keep these out so we never spawn jscpd on a project it can't
			// tokenize. If this test starts failing, the regex was widened
			// past what jscpd supports.
			fs.writeFileSync(path.join(tmpDir, "main.gleam"), "pub fn main() {}\n");
			fs.writeFileSync(path.join(tmpDir, "main.zig"), "const x = 1;\n");
			fs.writeFileSync(path.join(tmpDir, "main.fish"), "echo hi\n");

			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<{ success: boolean; clones: unknown[] }>;
				ensureAvailable: (cwd: string) => Promise<boolean>;
			};
			await client.ensureAvailable(process.cwd());
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();

			const result = await client.scan(tmpDir, 5, 50, false);

			expect(result.success).toBe(true);
			expect(result.clones).toEqual([]);
			expect(safeSpawnMod.safeSpawnAsync).not.toHaveBeenCalled();
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	it("excludes **/*.js and **/*.jsx from the ignore pattern when isTsProject=true (closes dist/-as-duplicate latent bug, #126)", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");

		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
		try {
			const tsFile = path.join(tmpDir, "src", "feature.ts");
			fs.mkdirSync(path.dirname(tsFile), { recursive: true });
			fs.writeFileSync(tsFile, "export const x = 1;\n");
			// Simulate a compiled artifact under dist/
			const compiledFile = path.join(tmpDir, "dist", "feature.js");
			fs.mkdirSync(path.dirname(compiledFile), { recursive: true });
			fs.writeFileSync(compiledFile, "exports.x = 1;\n");

			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<unknown>;
				ensureAvailable: (cwd?: string) => Promise<boolean>;
			};
			await client.ensureAvailable(tmpDir);
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();

			await client.scan(tmpDir, 5, 50, true);

			const args =
				vi.mocked(safeSpawnMod.safeSpawnAsync).mock.calls[0]?.[1] ?? [];
			const ignoreIndex = args.indexOf("--ignore");
			// Split the comma-separated pattern list and check exact membership
			// so e.g. `**/*.json` doesn't false-positive a `**/*.js` substring
			// search.
			const patterns = String(args[ignoreIndex + 1] ?? "").split(",");
			expect(patterns).toContain("**/*.js");
			expect(patterns).toContain("**/*.jsx");
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	// #1731 discipline A: jscpd discovers `.jscpd.json` unaided, but
	// `--min-lines`/`--min-tokens`/`--ignore` on the CLI override whatever it
	// sets — passing them unconditionally silently discarded a project's own
	// thresholds and ignore list.
	it("omits --min-lines/--min-tokens/--ignore when the project ships .jscpd.json (#1731)", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");

		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-config-");
		try {
			const srcFile = path.join(tmpDir, "src", "feature.ts");
			fs.mkdirSync(path.dirname(srcFile), { recursive: true });
			fs.writeFileSync(srcFile, "export const x = 1;\n");
			fs.writeFileSync(
				path.join(tmpDir, ".jscpd.json"),
				JSON.stringify({
					minLines: 10,
					minTokens: 100,
					ignore: ["**/vendor/**"],
				}),
			);

			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<unknown>;
				ensureAvailable: (cwd: string) => Promise<boolean>;
			};
			await client.ensureAvailable(process.cwd());
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();

			await client.scan(tmpDir, 5, 50, true);

			const args =
				vi.mocked(safeSpawnMod.safeSpawnAsync).mock.calls[0]?.[1] ?? [];
			expect(args).not.toContain("--min-lines");
			expect(args).not.toContain("--min-tokens");
			expect(args).not.toContain("--ignore");
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	it("does NOT exclude **/*.js when isTsProject=false (preserves pre-#126 behaviour for non-TS repos)", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");

		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
		try {
			const srcFile = path.join(tmpDir, "src", "lib.js");
			fs.mkdirSync(path.dirname(srcFile), { recursive: true });
			fs.writeFileSync(srcFile, "exports.x = 1;\n");

			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<unknown>;
				ensureAvailable: (cwd: string) => Promise<boolean>;
			};
			await client.ensureAvailable(process.cwd());
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();

			await client.scan(tmpDir, 5, 50, false);

			const args =
				vi.mocked(safeSpawnMod.safeSpawnAsync).mock.calls[0]?.[1] ?? [];
			const ignoreIndex = args.indexOf("--ignore");
			const patterns = String(args[ignoreIndex + 1] ?? "").split(",");
			expect(patterns).not.toContain("**/*.js");
			expect(patterns).not.toContain("**/*.jsx");
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	// #3600: the widget's stale gate judges a folded jscpd row against the time
	// the scan READ its bytes. The stamp is taken at the top of `runScan`, before
	// the spawn reads; the spawn mock advances the faked clock, so a stamp moved
	// to the parse/return site would carry the later time.
	it("stamps scannedAt at the run body, before jscpd reads its files (#3600)", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");
		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-stamp-");
		const T0 = 1_900_000_000_000;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(T0);
		try {
			fs.writeFileSync(path.join(tmpDir, "src.ts"), "const x = 1;\n");
			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<{ success: boolean; scannedAt?: string }>;
				ensureAvailable: (cwd: string) => Promise<boolean>;
			};
			await client.ensureAvailable(process.cwd());
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockImplementation(
				async (_cmd, args) => {
					const argv = args as string[];
					const outIndex = argv.indexOf("--output");
					if (outIndex === -1) {
						return { error: undefined, status: 0, stdout: "", stderr: "" };
					}
					fs.writeFileSync(
						path.join(argv[outIndex + 1]!, "jscpd-report.json"),
						"{}",
					);
					// The scan has now read; a stamp taken after this would be later.
					vi.setSystemTime(T0 + 2_000);
					return { error: undefined, status: 0, stdout: "", stderr: "" };
				},
			);

			const result = await client.scan(tmpDir, 5, 50, true);

			expect(result.success).toBe(true);
			expect(result.scannedAt).toBe(new Date(T0).toISOString());
		} finally {
			vi.useRealTimers();
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});
});

/**
 * In-flight ABA release (#1968, kit-driven white-box probe — sibling of
 * dead-code-client's/knip-client's bare-`.finally` release, same shape).
 *
 * The race needs a SECOND WRITER replacing the map entry mid-flight — the
 * public API alone cannot produce it (single set site; microtask FIFO orders
 * every observer after A's cleanup). The test simulates that writer directly.
 * Red on the pre-fix bare `.finally` delete: A's cleanup evicted B and the
 * third caller started a duplicate scan.
 */
describe("jscpd-client in-flight ABA release (#1968)", () => {
	const tick = () => new Promise((resolve) => setImmediate(resolve));

	interface Internals {
		ensureAvailable: () => Promise<boolean>;
		hasSourceFilesRecursive: (dir: string) => boolean;
		runScan: (
			cwd: string,
			minLines: number,
			minTokens: number,
			isTsProject: boolean,
		) => Promise<unknown>;
		inFlight: Map<string, Promise<unknown>>;
	}

	it("a late-settling scan does not evict its mid-flight successor", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-aba-");
		try {
			const client = new JscpdClient(false);
			const internals = client as unknown as Internals;
			vi.spyOn(internals, "ensureAvailable").mockResolvedValue(true);
			vi.spyOn(internals, "hasSourceFilesRecursive").mockReturnValue(true);

			const gateA = gatedPromise<unknown>();
			let scanCalls = 0;
			vi.spyOn(internals, "runScan").mockImplementation(() => {
				scanCalls += 1;
				return scanCalls === 1
					? gateA.promise
					: gatedPromise<unknown>().promise;
			});

			void client.scan(tmpDir, 5, 50, false); // scan A in flight
			await tick();
			expect(internals.inFlight.size).toBe(1);
			const key = [...internals.inFlight.keys()][0]!;

			// B replaces the entry under the same key while A is still in flight.
			const successor = gatedPromise<unknown>();
			internals.inFlight.set(key, successor.promise);

			gateA.resolve({}); // A settles late
			await tick();
			await tick();

			// B's entry survived A's cleanup...
			expect(internals.inFlight.get(key)).toBe(successor.promise);
			// ...and a third caller SHARES B instead of starting a duplicate scan.
			void client.scan(tmpDir, 5, 50, false);
			await tick();
			expect(scanCalls).toBe(1);

			successor.resolve({});
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	// Mutation-proof companion: pins that a normal, uncontested settlement
	// still empties the slot, so a mutant that makes the identity guard
	// permanently `false` (never releases) reds here.
	it("a normally-settling scan still cleans up its own entry", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-clean-");
		try {
			const client = new JscpdClient(false);
			const internals = client as unknown as Internals;
			vi.spyOn(internals, "ensureAvailable").mockResolvedValue(true);
			vi.spyOn(internals, "hasSourceFilesRecursive").mockReturnValue(true);
			vi.spyOn(internals, "runScan").mockResolvedValue({});

			await client.scan(tmpDir, 5, 50, false);
			await tick();
			expect(internals.inFlight.size).toBe(0);
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	it("drain waits for an in-flight scan before fixture cleanup", async () => {
		// #3338: a drained fixture root must not be removed while a jscpd scan
		// still owns work that can recreate its report directory.
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-shutdown-");
		const client = new JscpdClient(false);
		const internals = client as unknown as Internals;
		const scanGate = gatedPromise<unknown>();
		try {
			vi.spyOn(internals, "ensureAvailable").mockResolvedValue(true);
			vi.spyOn(internals, "hasSourceFilesRecursive").mockReturnValue(true);
			vi.spyOn(internals, "runScan").mockReturnValue(scanGate.promise);

			void client.scan(tmpDir, 5, 50, false);
			await tick();
			let shutdownSettled = false;
			const shutdown = client.shutdown().then(() => {
				shutdownSettled = true;
			});
			await tick();
			expect(shutdownSettled).toBe(false);

			scanGate.resolve({});
			await shutdown;
			expect(shutdownSettled).toBe(true);
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-", {
				beforeDrain: () => client.shutdown(),
			});
		}
	});
});

/**
 * #4133: `runScan` creates its report directory before any project-controlled
 * file is read. The ignore-pattern setup reads the project's `.gitignore` and
 * lens config, so it sits inside the cleanup guard: a throw there must still
 * remove the directory. The guard is defence-in-depth — `getProjectIgnoreGlobs`
 * already swallows IO and parse errors — and covers a future throwing read. It
 * was reverted in-branch (`12c3a0449`) before PR #4136 merged, and its
 * regression was dropped with it; this re-pins both.
 */
describe("jscpd-client scan setup cleanup (#4133)", () => {
	it("removes the report directory when scan setup throws", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-setup-");
		trackedRmSync.mockClear();
		const ignoreGlobs = vi
			.spyOn(fileUtils, "getProjectIgnoreGlobs")
			.mockImplementationOnce(() => {
				throw new Error("ignore setup failed");
			});
		try {
			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<{ success: boolean }>;
				ensureAvailable: () => Promise<boolean>;
				hasSourceFilesRecursive: (dir: string) => boolean;
			};
			vi.spyOn(client, "ensureAvailable").mockResolvedValue(true);
			vi.spyOn(client, "hasSourceFilesRecursive").mockReturnValue(true);

			const result = await client.scan(tmpDir, 5, 50, false);

			expect(result.success).toBe(false);
			expect(trackedRmSync).toHaveBeenCalledWith(
				expect.stringContaining(`${path.sep}pi-lens-jscpd-`),
				{ recursive: true, force: true },
			);
		} finally {
			ignoreGlobs.mockRestore();
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	it("creates the report directory under PI_LENS_TEST_SCANNER_TMPDIR when set", async () => {
		// #4133: a harness that owns a scanner root points the report directory
		// there, so a process killed before the scan's `finally` leaves its orphan
		// inside a root the harness sweeps instead of the shared tmpdir.
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-report-scan-");
		const { tmpDir: reportRoot } = setupTestEnvironment(
			"pi-lens-jscpd-report-root-",
		);
		const previous = process.env.PI_LENS_TEST_SCANNER_TMPDIR;
		process.env.PI_LENS_TEST_SCANNER_TMPDIR = reportRoot;
		trackedRmSync.mockClear();
		try {
			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<{ success: boolean }>;
				ensureAvailable: () => Promise<boolean>;
				hasSourceFilesRecursive: (dir: string) => boolean;
			};
			vi.spyOn(client, "ensureAvailable").mockResolvedValue(true);
			vi.spyOn(client, "hasSourceFilesRecursive").mockReturnValue(true);

			await client.scan(tmpDir, 5, 50, false);

			expect(trackedRmSync).toHaveBeenCalledWith(
				expect.stringContaining(`${reportRoot}${path.sep}pi-lens-jscpd-`),
				{ recursive: true, force: true },
			);
		} finally {
			if (previous === undefined)
				delete process.env.PI_LENS_TEST_SCANNER_TMPDIR;
			else process.env.PI_LENS_TEST_SCANNER_TMPDIR = previous;
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});
});

/**
 * #4505 round 2: `shutdown()` waits for a scan that is still in its
 * availability probe.
 *
 * Recurrence: `scan()` fills `inFlight` only after its own `ensureAvailable()`
 * probe (up to the 1.5 s `probeTimeout`), and the session_start task calls
 * `ensureAvailable()` before `scan()`. A drain inside that window saw an empty
 * map and returned; the fork then exited mid-scan and stranded the
 * `pi-lens-jscpd-*` report directory. The review probe measured `shutdown()`
 * returning at 203 ms for a scan that finished near 2600 ms.
 *
 * The probe and the scan are held at the process boundary (`safeSpawnAsync`),
 * so the real client, availability checker and `shutdown()` run.
 */
describe("jscpd-client shutdown covers the availability probe (#4505)", () => {
	const SPAWN_OK = { error: undefined, status: 0, stdout: "", stderr: "" };

	/** Enough event-loop turns for a drain to return if nothing holds it. */
	async function settleTurns(): Promise<void> {
		for (let turn = 0; turn < 200; turn++)
			await new Promise<void>((resolve) => setImmediate(resolve));
	}

	beforeEach(async () => {
		const safeSpawnMod = await import("../../clients/safe-spawn.js");
		vi.mocked(safeSpawnMod.safeSpawnAsync).mockReset();
		vi.mocked(safeSpawnMod.safeSpawnAsync).mockResolvedValue(SPAWN_OK);
		ensureTool.mockReset();
		findNodeToolBinary.mockReset();
		findNodeToolBinary.mockResolvedValue(null);
		const helpers =
			await import("../../clients/dispatch/runners/utils/runner-helpers.js");
		helpers.resetDispatchAvailabilityState();
	});

	it("waits for the probe and the scan that follows it", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");
		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-probe-");
		const probe = gatedPromise<typeof SPAWN_OK>();
		const scanSpawn = gatedPromise<typeof SPAWN_OK>();
		try {
			fs.writeFileSync(path.join(tmpDir, "src.ts"), "const x = 1;\n");
			vi.mocked(safeSpawnMod.safeSpawnAsync)
				.mockImplementationOnce((() => probe.promise) as never)
				.mockImplementationOnce((() => scanSpawn.promise) as never);
			const client = new JscpdClient(false);
			let scanSettled = false;
			const scan = client.scan(tmpDir).then((result) => {
				scanSettled = true;
				return result;
			});
			let drained = false;
			const drain = client.shutdown().then(() => {
				drained = true;
			});

			await settleTurns();
			expect(drained).toBe(false);

			probe.resolve(SPAWN_OK);
			await settleTurns();
			expect(drained).toBe(false);

			scanSpawn.resolve(SPAWN_OK);
			await drain;
			expect(scanSettled).toBe(true);
			expect((await scan).success).toBe(true);
		} finally {
			probe.resolve(SPAWN_OK);
			scanSpawn.resolve(SPAWN_OK);
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});

	it("keeps waiting when a second probe starts after the first settles", async () => {
		// session_start's task shape: ensureAvailable(), then scan(), whose own
		// ensureAvailable() is a second probe that begins after the first one
		// settled. A drain that waits for the probes it sees once returns here.
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");
		const helpers =
			await import("../../clients/dispatch/runners/utils/runner-helpers.js");
		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-probe2-");
		const first = gatedPromise<typeof SPAWN_OK>();
		const second = gatedPromise<typeof SPAWN_OK>();
		const scanSpawn = gatedPromise<typeof SPAWN_OK>();
		try {
			fs.writeFileSync(path.join(tmpDir, "src.ts"), "const x = 1;\n");
			vi.mocked(safeSpawnMod.safeSpawnAsync)
				.mockImplementationOnce((() => first.promise) as never)
				.mockImplementationOnce((() => second.promise) as never)
				.mockImplementationOnce((() => scanSpawn.promise) as never);
			const client = new JscpdClient(false);
			let chainSettled = false;
			const chain = (async () => {
				await client.ensureAvailable(process.cwd());
				// A fresh probe for the scan's own check, as after a cooldown.
				helpers.resetDispatchAvailabilityState();
				return client.scan(tmpDir);
			})().then((result) => {
				chainSettled = true;
				return result;
			});
			let drained = false;
			const drain = client.shutdown().then(() => {
				drained = true;
			});

			first.resolve(SPAWN_OK);
			await settleTurns();
			expect(drained).toBe(false);

			second.resolve(SPAWN_OK);
			await settleTurns();
			expect(drained).toBe(false);

			scanSpawn.resolve(SPAWN_OK);
			await drain;
			expect(chainSettled).toBe(true);
			expect((await chain).success).toBe(true);
		} finally {
			first.resolve(SPAWN_OK);
			second.resolve(SPAWN_OK);
			scanSpawn.resolve(SPAWN_OK);
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});
});

/**
 * #5446: the `hasSourceFilesRecursive` walk gate answered the JS/TS family
 * with a hand-spelled regex, so an `.mts`/`.cts`-only project bailed at the
 * gate and jscpd never ran — the pre-#126 shape, one extension family
 * later. The family now answers through the registry seam
 * (`isJstsFactFile`, clients/file-kinds.ts); the non-TS tail stays, and
 * the declaration gate covers the `.d.mts`/`.d.cts` twins beside `.d.ts`.
 */
describe("#5446 walk gate answers JS/TS through the registry", () => {
	beforeEach(async () => {
		const safeSpawnMod = await import("../../clients/safe-spawn.js");
		vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();
		vi.mocked(safeSpawnMod.safeSpawnAsync).mockResolvedValue({
			error: undefined,
			status: 0,
			stdout: "",
			stderr: "",
		});
		ensureTool.mockReset();
		findNodeToolBinary.mockReset();
		const helpers =
			await import("../../clients/dispatch/runners/utils/runner-helpers.js");
		helpers.resetDispatchAvailabilityState();
		findNodeToolBinary.mockResolvedValue(null);
	});

	async function scanRootWithFile(file: string): Promise<void> {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");

		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
		try {
			const srcFile = path.join(tmpDir, "src", file);
			fs.mkdirSync(path.dirname(srcFile), { recursive: true });
			fs.writeFileSync(srcFile, "export const a = 1;\nexport const b = 2;\n");

			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<unknown>;
				ensureAvailable: (cwd: string) => Promise<boolean>;
			};
			await client.ensureAvailable(process.cwd());
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();

			await client.scan(tmpDir, 5, 50, false);

			// Pre-#5446 an .mts/.cts-only project bailed at
			// `hasSourceFilesRecursive` without ever invoking jscpd.
			expect(safeSpawnMod.safeSpawnAsync).toHaveBeenCalled();
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	}

	it("scans a project with only a dup.mts source file (#5446)", () =>
		scanRootWithFile("dup.mts"));

	it("scans a project with only a dup.cts source file (#5446)", () =>
		scanRootWithFile("dup.cts"));

	it("does NOT scan a declarations-only root (.d.ts/.d.mts/.d.cts) (#5446)", async () => {
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const safeSpawnMod = await import("../../clients/safe-spawn.js");
		const { tmpDir } = setupTestEnvironment("pi-lens-jscpd-");
		try {
			for (const name of ["types.d.ts", "types.d.mts", "types.d.cts"]) {
				fs.writeFileSync(path.join(tmpDir, name), "export type X = 1;\n");
			}
			const client = new JscpdClient(false) as unknown as {
				scan: (
					cwd: string,
					minLines: number,
					minTokens: number,
					isTsProject: boolean,
				) => Promise<{ success: boolean; clones: unknown[] }>;
				ensureAvailable: (cwd: string) => Promise<boolean>;
			};
			await client.ensureAvailable(process.cwd());
			vi.mocked(safeSpawnMod.safeSpawnAsync).mockClear();

			const result = await client.scan(tmpDir, 5, 50, false);

			expect(result.success).toBe(true);
			expect(result.clones).toEqual([]);
			expect(safeSpawnMod.safeSpawnAsync).not.toHaveBeenCalled();
		} finally {
			await cleanupTestEnvironmentsDrained("pi-lens-jscpd-");
		}
	});
});
