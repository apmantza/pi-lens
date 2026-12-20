/**
 * #6358 slice 6: Windows package-manager availability probes answer in process.
 *
 * The first real fallback lookup used to spawn `where` for every manager in
 * PREFERENCE. The existing in-process Windows resolver answers the same
 * question without a finder start, and still refuses an untrusted project
 * path through the spawn seam's trust admission.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const statSyncMock = vi.hoisted(() => vi.fn());
const realStatSync = vi.hoisted(() => ({
	current: undefined as typeof import("node:fs").statSync | undefined,
}));
const safeSpawnAsyncMock = vi.hoisted(() => vi.fn());
const WIN_BIN = "C:\\__pm_finder_demand__\\bin";
const ALL_WIN_FILES = [
	`${WIN_BIN}\\npm.cmd`,
	`${WIN_BIN}\\pnpm.cmd`,
	`${WIN_BIN}\\yarn.cmd`,
	`${WIN_BIN}\\bun.cmd`,
];
let WIN_FILES = new Set(ALL_WIN_FILES);

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	realStatSync.current = actual.statSync;
	return {
		...actual,
		statSync: statSyncMock,
	};
});

vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	safeSpawnAsync: safeSpawnAsyncMock,
}));

import {
	_resetPackageManagerCache,
	allAvailableGlobalBinDirs,
	findNodeToolBinary,
	resolveNodePackageManager,
} from "../../clients/package-manager.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import {
	resetSafeSpawnWindowsCommandCache,
	resolveWindowsCommandAdmitted,
} from "../../clients/safe-spawn.js";
import { withUnadmittedRootSpawns } from "../../clients/session-repository.js";
import { setupTestEnvironment } from "./test-utils.js";
import { withPlatform } from "../support/platform-stub.js";

function finderCalls(): string[] {
	return safeSpawnAsyncMock.mock.calls
		.map(([cmd, args]) => `${String(cmd)} ${(args ?? []).join(" ")}`)
		.filter((line) => /^(?:where|which)(?:\.exe)?\b/i.test(line));
}

beforeEach(() => {
	WIN_FILES = new Set(ALL_WIN_FILES);
	const actualStatSync = realStatSync.current;
	if (!actualStatSync) throw new Error("real statSync was not captured");
	statSyncMock.mockReset();
	statSyncMock.mockImplementation((candidate: unknown) => {
		const file = String(candidate);
		if (WIN_FILES.has(file)) return { isFile: () => true, size: 16 };
		if (file.startsWith("C:\\__pm_finder_demand__")) {
			throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
		}
		return actualStatSync(candidate as fs.PathLike);
	});
	safeSpawnAsyncMock.mockReset();
	setProjectTrustState("trusted");
	delete process.env.PATHEXT;
	resetSafeSpawnWindowsCommandCache();
	_resetPackageManagerCache();
});

afterEach(() => {
	resetProjectTrust();
	delete process.env.PATHEXT;
	_resetPackageManagerCache();
	resetSafeSpawnWindowsCommandCache();
});

describe("Windows package-manager availability is resolved in process (#6358)", () => {
	it("resolves the declared manager without a where finder start", async () => {
		const env = setupTestEnvironment("pi-lens-pm-win-declared-");
		try {
			fs.writeFileSync(path.join(env.tmpDir, "pnpm-lock.yaml"), "");
			safeSpawnAsyncMock.mockResolvedValue({
				stdout: "",
				stderr: "",
				status: 1,
			});
			const previousPath = process.env.PATH;
			process.env.PATH = WIN_BIN;
			process.env.PATHEXT = ".CMD;.EXE";
			try {
				const pm = await withPlatform("win32", () =>
					resolveNodePackageManager(env.tmpDir),
				);
				expect(pm).toBe("pnpm");
				expect(
					finderCalls(),
					`finder starts: ${finderCalls().join("; ")}`,
				).toEqual([]);
			} finally {
				if (previousPath === undefined) delete process.env.PATH;
				else process.env.PATH = previousPath;
			}
		} finally {
			env.cleanup();
		}
	});

	it("serves the first real fallback demand with no finder spawn", async () => {
		const env = setupTestEnvironment("pi-lens-pm-win-fallback-");
		try {
			const prefix = path.join(env.tmpDir, "prefix");
			fs.mkdirSync(prefix, { recursive: true });
			const binary = path.join(prefix, "madge.cmd");
			fs.writeFileSync(binary, "@echo off\n", { mode: 0o755 });
			WIN_FILES = new Set([`${WIN_BIN}\\npm.cmd`]);
			safeSpawnAsyncMock.mockImplementation(
				async (cmd: string, args: readonly string[]) => {
					if (cmd === "npm.cmd" && args[0] === "config") {
						return { stdout: `${prefix}\n`, stderr: "", status: 0 };
					}
					if (cmd === "where" && args[0] === "npm") {
						return { stdout: "npm\n", stderr: "", status: 0 };
					}
					return { stdout: "", stderr: "", status: 1 };
				},
			);
			const previousPath = process.env.PATH;
			process.env.PATH = WIN_BIN;
			process.env.PATHEXT = ".CMD;.EXE";
			try {
				const cwd = path.join(env.tmpDir, "project");
				fs.mkdirSync(cwd, { recursive: true });
				const found = await withPlatform("win32", () =>
					findNodeToolBinary("madge", cwd),
				);
				expect(found).toBe(path.resolve(binary));
				expect(
					finderCalls(),
					`finder starts: ${finderCalls().join("; ")}`,
				).toEqual([]);
			} finally {
				if (previousPath === undefined) delete process.env.PATH;
				else process.env.PATH = previousPath;
			}
		} finally {
			env.cleanup();
		}
	});
	it("treats a null resolver answer as absent and latches the miss", async () => {
		const env = setupTestEnvironment("pi-lens-pm-win-null-");
		const previousPath = process.env.PATH;
		try {
			const cwd = path.join(env.tmpDir, "project");
			fs.mkdirSync(cwd, { recursive: true });
			fs.writeFileSync(path.join(cwd, "pnpm-lock.yaml"), "");
			WIN_FILES = new Set();
			process.env.PATH = WIN_BIN;
			process.env.PATHEXT = ".CMD;.EXE";
			expect(
				await withPlatform("win32", () => resolveNodePackageManager(cwd)),
			).toBe("npm");
			expect(
				await withPlatform("win32", () => allAvailableGlobalBinDirs()),
			).toEqual([]);
			const checks = statSyncMock.mock.calls.length;
			expect(checks).toBeGreaterThan(0);
			// Both latches hold: a second resolve and directory walk re-check nothing.
			expect(
				await withPlatform("win32", () => resolveNodePackageManager(cwd)),
			).toBe("npm");
			expect(
				await withPlatform("win32", () => allAvailableGlobalBinDirs()),
			).toEqual([]);
			expect(statSyncMock.mock.calls.length).toBe(checks);
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
			env.cleanup();
		}
	});
	it("refuses a manager resolved inside an unadmitted root", () => {
		const env = setupTestEnvironment("pi-lens-pm-win-unadmitted-");
		const previousCwd = process.cwd();
		try {
			const root = env.tmpDir;
			const candidate = path.win32.join(path.win32.normalize(root), "pnpm.cmd");
			WIN_FILES = new Set([candidate]);
			resetSafeSpawnWindowsCommandCache();
			process.chdir(root);
			const resolved = withPlatform("win32", () =>
				withUnadmittedRootSpawns(root, () =>
					resolveWindowsCommandAdmitted("pnpm", undefined, {
						PATH: root,
						PATHEXT: ".CMD",
					}),
				),
			);
			expect(resolved).toBeNull();
		} finally {
			process.chdir(previousCwd);
			env.cleanup();
		}
	});
});
