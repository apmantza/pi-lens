// lane: windows-vitest — #4638 F5's jedi spawn fixtures take the host's venv
// shape (`.venv/Scripts/python.exe` on Windows), so only that lane exercises
// the Scripts branch the runner branches on.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MTIME_DRIFT_TOLERANCE_MS } from "../../../clients/freshness.js";
import { truncateForLedger } from "../../../clients/ledger-bounds.js";
import { removeTempDirSync, setupTestEnvironment } from "../test-utils.js";
import { TREE_WALK_TIMEOUT_MS } from "../../support/test-timeout-scale.js";

const toolNotFound = (message = "ENOENT: command not found") =>
	Object.assign(new Error(message), { kind: "tool-not-found" as const });

const observedOpenSync = vi.hoisted(() => vi.fn());
const logSessionStart = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	observedOpenSync.mockImplementation(actual.openSync);
	return { ...actual, openSync: observedOpenSync };
});

// Set test mode to isolate logging from production logs
process.env.PI_LENS_TEST_MODE = "1";

const ensureTool = vi.fn();
const getToolEnvironment = vi.fn(async () => ({}));
const launchLSP = vi.fn();

vi.mock("../../../clients/installer/index.js", () => ({
	ensureTool,
	getToolEnvironment,
	findManagedToolBinary: vi.fn(async () => undefined),
	// The store-only read of a launch whose installs are refused (#5410): an
	// empty store, so these cells keep reading only their own candidates.
	getToolPath: vi.fn(async () => undefined),
}));

vi.mock("../../../clients/lsp/launch.js", () => ({
	launchLSP,
	launchViaNode: vi.fn(),
	admitProjectSuppliedTsserver: (tsserverPath: string) => tsserverPath,
	// The launcher double admits project code, as its tsserver admission does.
	isLspProjectCodeAdmitted: () => true,
}));

vi.mock("../../../clients/sessionstart-logger.js", () => ({
	logSessionStart,
}));

const dirs: string[] = [];

const IS_WIN = process.platform === "win32";

/**
 * Stamp every directory under `root` (and `root`) in 2023, so the root memo's
 * first walk sees records older than the racy window and stores them (#4756).
 * Fresh fixture directories are racy by design: without this pin the first
 * resolution is never memoized and a case named for the memo exercises only
 * the walk, so a serve path forced to answer "fresh" would stay green.
 */
function pinTreeOld(root: string): void {
	const OLD_SECONDS = 1_700_000_000;
	for (const entry of fs.readdirSync(root, { withFileTypes: true }))
		if (entry.isDirectory()) pinTreeOld(path.join(root, entry.name));
	fs.utimesSync(root, OLD_SECONDS, OLD_SECONDS);
}

/**
 * Build a fake managed tools tree for the classic TypeScript fallback (#1436):
 * a project dir, a managed `node_modules/.bin` holding the wrapper and `tsc`,
 * and a TypeScript package whose version and `lib/tsserver.js` the caller
 * controls through `writeCompiler`. Each case then states only its own facts.
 */
function createManagedTypeScriptTree(label: string) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `pi-lens-ts-${label}-`));
	dirs.push(tmp);
	fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");

	const binDir = path.join(tmp, "managed", "node_modules", ".bin");
	fs.mkdirSync(binDir, { recursive: true });
	const lspPath = path.join(
		binDir,
		IS_WIN ? "typescript-language-server.cmd" : "typescript-language-server",
	);
	const tscPath = path.join(binDir, IS_WIN ? "tsc.cmd" : "tsc");
	fs.writeFileSync(lspPath, "#!/usr/bin/env node\n");
	fs.writeFileSync(tscPath, "#!/usr/bin/env node\n");

	const typescriptDir = path.join(tmp, "managed", "node_modules", "typescript");
	const tsserverPath = path.join(typescriptDir, "lib", "tsserver.js");

	const writeCompiler = (version: string, withTsserver = false) => {
		fs.mkdirSync(path.join(typescriptDir, "lib"), { recursive: true });
		fs.writeFileSync(
			path.join(typescriptDir, "package.json"),
			`${JSON.stringify({ name: "typescript", version })}\n`,
		);
		if (withTsserver) {
			fs.writeFileSync(tsserverPath, "// fake tsserver\n");
		} else {
			fs.rmSync(tsserverPath, { force: true });
		}
	};

	/** Resolve `ensureTool` to this tree; `onForceReinstall` models the repair. */
	const mockEnsureTool = (onForceReinstall?: () => void) => {
		ensureTool.mockImplementation(
			async (toolId: string, options?: { forceReinstall?: boolean }) => {
				if (toolId === "typescript-language-server") return lspPath;
				if (toolId !== "typescript") return undefined;
				if (options?.forceReinstall) onForceReinstall?.();
				return tscPath;
			},
		);
	};

	return { tmp, lspPath, tscPath, tsserverPath, writeCompiler, mockEnsureTool };
}

/** Resolve the mocked LSP launch with a stub process. */
function mockLaunchedProcess(pid: number): void {
	launchLSP.mockResolvedValue({
		process: { killed: false } as never,
		stdin: {} as never,
		stdout: {} as never,
		stderr: {} as never,
		pid,
	});
}

const originalPath = process.env.PATH;

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		removeTempDirSync(dir);
	}
	process.env.PATH = originalPath;
	delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
	ensureTool.mockReset();
	launchLSP.mockReset();
	observedOpenSync.mockClear();
	logSessionStart.mockClear();
	vi.resetModules();
});

// The suite plants project-local interpreters (`.venv`) and binaries on
// purpose; the trust gate itself is witnessed by
// `tests/clients/project-local-bin-trust.test.ts`.
//
// `afterEach` resets the module graph, so this re-imports the fresh trust
// module before each case; every module under test then shares that instance.
beforeEach(async () => {
	const trust = await import("../../../clients/project-trust.js");
	trust.setProjectTrustState("trusted");
});

/**
 * #4638 review (F5): the venv shape the HOST uses. POSIX puts the interpreter at
 * `.venv/bin/python`; Windows at `.venv/Scripts/python.exe`, and only that shape
 * exercises the runner's Windows branch, so the Windows lane must collect this
 * file (see the WINDOWS_LANE_ADMISSIONS row for it).
 */
function venvBinDir(root: string): string {
	return path.join(
		root,
		".venv",
		process.platform === "win32" ? "Scripts" : "bin",
	);
}

function venvPython(binDir: string): string {
	return path.join(
		binDir,
		process.platform === "win32" ? "python.exe" : "python",
	);
}

function venvTool(binDir: string, name: string): string {
	return path.join(binDir, process.platform === "win32" ? `${name}.exe` : name);
}

describe("lsp server policy", () => {
	it("every built-in server has a spawn function", async () => {
		const { LSP_SERVERS } = await import("../../../clients/lsp/server.js");
		const missing = LSP_SERVERS.filter(
			(server) => typeof server.spawn !== "function",
		).map((server) => server.id);
		expect(missing).toEqual([]);
	});

	it("prioritizes go.work root over go.mod", async () => {
		const { PriorityRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-go-root-"));
		dirs.push(tmp);

		const workspace = path.join(tmp, "repo");
		const moduleDir = path.join(workspace, "services", "api");
		const file = path.join(moduleDir, "main.go");

		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(path.join(workspace, "go.work"), "go 1.22\n");
		fs.writeFileSync(path.join(moduleDir, "go.mod"), "module example\n");
		fs.writeFileSync(file, "package main\n");

		const root = await PriorityRoot([["go.work"], ["go.mod", "go.sum"]])(file);
		expect(root).toBe(workspace);
	});

	it("falls back to file directory when go root markers are missing", async () => {
		const { GoServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-go-fallback-root-"),
		);
		dirs.push(tmp);

		const file = path.join(tmp, "src", "main.go");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "package main\n");

		const root = await GoServer.root(file);
		expect(root).toBe(path.dirname(file));
	});

	it("falls back to file directory when json root markers are missing", async () => {
		const { JsonServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-json-fallback-root-"),
		);
		dirs.push(tmp);

		const file = path.join(tmp, "cases", "config.json");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "{}\n");

		const root = await JsonServer.root(file);
		expect(root).toBe(path.dirname(file));
	});

	it("falls back to file directory when html root markers are missing", async () => {
		const { HtmlServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-html-fallback-root-"),
		);
		dirs.push(tmp);

		const file = path.join(tmp, "cases", "index.html");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "<!doctype html><html></html>\n");

		const root = await HtmlServer.root(file);
		expect(root).toBe(path.dirname(file));
	});

	it("resolves css roots from the fixture marker", async () => {
		const { CssServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-css-fallback-root-"),
		);
		dirs.push(tmp);

		const file = path.join(tmp, "cases", "styles.css");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		// Pin the nearest marker inside the fixture. Windows test environments may
		// have a package.json in a real user-profile ancestor of os.tmpdir().
		fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");
		fs.writeFileSync(file, "body { color: red; }\n");

		const root = await CssServer.root(file);
		expect(root).toBe(tmp);
	});

	it("falls back to file directory when yaml root markers are missing", async () => {
		const { YamlServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-yaml-fallback-root-"),
		);
		dirs.push(tmp);

		const file = path.join(tmp, "cases", "service.yaml");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "settings:\n  enabled: true\n");

		const root = await YamlServer.root(file);
		expect(root).toBe(path.dirname(file));
	});

	it("falls back to file directory when docker root markers are missing", async () => {
		const { DockerServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-docker-fallback-root-"),
		);
		dirs.push(tmp);

		const file = path.join(tmp, "Dockerfile");
		fs.writeFileSync(file, "FROM alpine:3.20\n");

		const root = await DockerServer.root(file);
		expect(root).toBe(path.dirname(file));
	});

	it("skips standalone csharp files without a project marker (#201)", async () => {
		const { CSharpServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-csharp-no-root-"),
		);
		dirs.push(tmp);

		const file = path.join(tmp, "Program.cs");
		fs.writeFileSync(file, 'Console.WriteLine("ok");\n');

		const root = await CSharpServer.root(file);
		expect(root).toBeUndefined();
	});

	it("resolves csharp roots from real .csproj/.sln filenames (#201)", async () => {
		const { CSharpServer, OmniSharpServer } =
			await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-csharp-root-"));
		dirs.push(tmp);

		const project = path.join(tmp, "src", "App");
		const file = path.join(project, "Program.cs");
		fs.mkdirSync(project, { recursive: true });
		fs.writeFileSync(path.join(project, "App.csproj"), "<Project />\n");
		fs.writeFileSync(file, 'Console.WriteLine("ok");\n');

		await expect(CSharpServer.root(file)).resolves.toBe(project);
		await expect(OmniSharpServer.root(file)).resolves.toBe(project);

		const solutionRoot = path.join(tmp, "solution");
		const solutionProject = path.join(solutionRoot, "Nested");
		const solutionFile = path.join(solutionProject, "Program.cs");
		fs.mkdirSync(solutionProject, { recursive: true });
		fs.writeFileSync(path.join(solutionRoot, "Workspace.sln"), "\n");
		fs.writeFileSync(solutionFile, 'Console.WriteLine("ok");\n');
		await expect(CSharpServer.root(solutionFile)).resolves.toBe(solutionRoot);

		const slnxRoot = path.join(tmp, "slnx");
		const slnxProject = path.join(slnxRoot, "Nested");
		const slnxFile = path.join(slnxProject, "Program.cs");
		fs.mkdirSync(slnxProject, { recursive: true });
		fs.writeFileSync(path.join(slnxRoot, "Workspace.slnx"), "\n");
		fs.writeFileSync(slnxFile, 'Console.WriteLine("ok");\n');
		await expect(CSharpServer.root(slnxFile)).resolves.toBe(slnxRoot);
		await expect(OmniSharpServer.root(slnxFile)).resolves.toBe(slnxRoot);
	});

	it("does not treat a directory named like a project marker as a root (#201)", async () => {
		const { CSharpServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-csharp-dirmarker-"),
		);
		dirs.push(tmp);

		const project = path.join(tmp, "App");
		const file = path.join(project, "Program.cs");
		fs.mkdirSync(project, { recursive: true });
		// A *directory* whose name matches `*.csproj` must not count as a marker.
		fs.mkdirSync(path.join(project, "Fake.csproj"));
		fs.writeFileSync(file, 'Console.WriteLine("ok");\n');

		await expect(CSharpServer.root(file)).resolves.toBeUndefined();
	});

	it("matches csharp project markers case-insensitively on win32 (#201)", async () => {
		const { CSharpServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-csharp-nocase-"),
		);
		dirs.push(tmp);

		const project = path.join(tmp, "App");
		const file = path.join(project, "Program.cs");
		fs.mkdirSync(project, { recursive: true });
		// Uppercase extension: the marker glob is `*.csproj` (lowercase).
		fs.writeFileSync(path.join(project, "App.CSPROJ"), "<Project />\n");
		fs.writeFileSync(file, 'Console.WriteLine("ok");\n');

		const root = await CSharpServer.root(file);
		if (process.platform === "win32") {
			expect(root).toBe(project); // nocase match
		} else {
			expect(root).toBeUndefined(); // case-sensitive FS → no match
		}
	});

	it("resolves fsharp roots from real .fsproj filenames (#201)", async () => {
		const { FSharpServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-fsharp-root-"));
		dirs.push(tmp);

		const project = path.join(tmp, "src", "App");
		const file = path.join(project, "Program.fs");
		fs.mkdirSync(project, { recursive: true });
		fs.writeFileSync(path.join(project, "App.fsproj"), "<Project />\n");
		fs.writeFileSync(file, 'printfn "ok"\n');

		await expect(FSharpServer.root(file)).resolves.toBe(project);
	});

	// Recurrence guarded (#6051 class sweep): the .NET list carried one solution
	// spelling and missed the other; the Lua list carried `.luarc.json` and
	// missed `.luarc.jsonc`, the second spelling lua-language-server reads for
	// the same config (script/provider/provider.lua loads either). Lua has no
	// fallback root, so a project with only the `.jsonc` form got no server.
	it.each([".luarc.json", ".luarc.jsonc"])(
		"roots a lua file at its %s config",
		async (marker) => {
			const { LuaServer } = await import("../../../clients/lsp/server.js");
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lua-root-"));
			dirs.push(tmp);

			const project = path.join(tmp, "game");
			const file = path.join(project, "src", "main.lua");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(path.join(project, marker), "{}\n");
			fs.writeFileSync(file, "print('ok')\n");

			await expect(LuaServer.root(file)).resolves.toBe(project);
		},
	);

	it("skips standalone fsharp files without a project marker (#201)", async () => {
		const { FSharpServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-fsharp-no-root-"),
		);
		dirs.push(tmp);

		const file = path.join(tmp, "Program.fs");
		fs.writeFileSync(file, 'printfn "ok"\n');

		await expect(FSharpServer.root(file)).resolves.toBeUndefined();
	});

	it("tries pi-lens managed csharp candidates before legacy global dotnet tools", async () => {
		const { CSharpServer } = await import("../../../clients/lsp/server.js");
		const { getGlobalPiLensDir } =
			await import("../../../clients/file-utils.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-csharp-candidates-"),
		);
		dirs.push(tmp);

		launchLSP.mockRejectedValue(toolNotFound());

		const spawned = await CSharpServer.spawn(tmp, { allowInstall: false });
		expect(spawned).toBeUndefined();
		expect(launchLSP).toHaveBeenCalled();
		const commands = launchLSP.mock.calls.map((call) => String(call[0] ?? ""));
		// Asserts against the actual machine-global root (respects #525's
		// PI_LENS_HOME test override) rather than hardcoding ".pi-lens".
		const managedBinDir = path.join(getGlobalPiLensDir(), "bin", "csharp-ls");
		expect(commands.some((command) => command.includes(managedBinDir))).toBe(
			true,
		);
	});

	it("falls back to file directory for standalone cpp/zig/elixir/gleam/typst files", async () => {
		const { CppServer, ZigServer, ElixirServer, GleamServer, TinymistServer } =
			await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-secondary-roots-"),
		);
		dirs.push(tmp);

		const cppFile = path.join(tmp, "src", "main.cpp");
		const zigFile = path.join(tmp, "src", "main.zig");
		const elixirFile = path.join(tmp, "lib", "app.ex");
		const gleamFile = path.join(tmp, "src", "app.gleam");
		const typstFile = path.join(tmp, "docs", "main.typ");
		fs.mkdirSync(path.dirname(cppFile), { recursive: true });
		fs.mkdirSync(path.dirname(elixirFile), { recursive: true });
		fs.mkdirSync(path.dirname(typstFile), { recursive: true });
		fs.writeFileSync(cppFile, "int main() { return 0; }\n");
		fs.writeFileSync(zigFile, "pub fn main() void {}\n");
		fs.writeFileSync(elixirFile, "defmodule App do end\n");
		fs.writeFileSync(gleamFile, "pub fn main() { Nil }\n");
		fs.writeFileSync(typstFile, "#let x = 1\n");

		await expect(CppServer.root(cppFile)).resolves.toBe(path.dirname(cppFile));
		await expect(ZigServer.root(zigFile)).resolves.toBe(path.dirname(zigFile));
		await expect(ElixirServer.root(elixirFile)).resolves.toBe(
			path.dirname(elixirFile),
		);
		await expect(GleamServer.root(gleamFile)).resolves.toBe(
			path.dirname(gleamFile),
		);
		await expect(TinymistServer.root(typstFile)).resolves.toBe(
			path.dirname(typstFile),
		);
	});

	it("resolves relative file roots without hanging", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-relative-root-"),
		);
		dirs.push(tmp);

		const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(tmp);
		try {
			const resolver = NearestRoot(["go.mod", "go.sum"]);
			const result = await Promise.race([
				resolver("test_lens_go.go"),
				new Promise<string | undefined>((_, reject) =>
					setTimeout(() => reject(new Error("root resolution timed out")), 500),
				),
			]);
			expect(result).toBeUndefined();
		} finally {
			cwdSpy.mockRestore();
		}
	});

	// Prevents the recurrence of #3412: the positive memo was trusted for the
	// whole session, so a marker scaffolded below an already-resolved root (and a
	// marker removed at that root) stayed invisible until a process restart. The
	// memo now carries the mtime of every directory the walk probed and is served
	// only while all of them are unchanged — so THIS case proves the memo is
	// still a memo: with no probed directory changed, the answer comes back
	// without re-probing the markers. The probed directories are pinned to a
	// whole-second mtime (the only value `utimes` round-trips exactly) so the
	// marker can be deleted and the invalidation key restored; a re-walk could
	// not answer `tmp` after that deletion. What this case does NOT prove is that
	// the restored mtime hid nothing — a directory mtime cannot tell "unchanged"
	// from "changed inside the recorded tick" — which is why the memo is also
	// cadence-bounded; the case below that is what pins the bound (review round 1,
	// M-3421-01).
	it("serves the memo while no probed directory has changed", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-cache-"));
		dirs.push(tmp);

		const src = path.join(tmp, "src");
		const file1 = path.join(src, "a.ts");
		const file2 = path.join(src, "b.ts");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(tmp, "package.json"), "{}");
		fs.writeFileSync(file1, "");
		fs.writeFileSync(file2, "");

		const pinned = 1_700_000_000;
		for (const dir of [src, tmp]) fs.utimesSync(dir, pinned, pinned);

		const resolver = NearestRoot(["package.json"]);
		const r1 = await resolver(file1);
		expect(r1).toBe(tmp);

		fs.unlinkSync(path.join(tmp, "package.json"));
		// Restore the directory mtime the unlink bumped: nothing the walk recorded
		// has changed as far as the invalidation key can see, so the memo answers
		// — a fresh walk would return undefined here.
		fs.utimesSync(tmp, pinned, pinned);
		expect(fs.statSync(tmp).mtimeMs).toBe(pinned * 1000);
		const r2 = await resolver(file2);
		expect(r2).toBe(tmp);
	});

	// Review round 1, M-3421-01: a marker created inside the same timestamp tick
	// as the walk's own stat of that directory leaves the recorded mtime equal, so
	// the invalidation key cannot see it — real on 1 s-granularity volumes (HFS+,
	// FAT, some network mounts). The reviewer's probe manufactured it by restoring
	// the tick, and this case does the same. Round 1 served that root for the rest
	// of the SESSION; the shared re-check cadence bounds it to one window.
	it("re-walks after the freshness cadence, so a same-tick create cannot hide for the session", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const { FRESHNESS_CADENCE_MS } =
			await import("../../../clients/freshness-cadence.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-tick-"));
		dirs.push(tmp);

		const src = path.join(tmp, "src");
		const file = path.join(src, "a.ts");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(tmp, "package.json"), "{}");
		fs.writeFileSync(file, "");
		const pinned = 1_700_000_000;
		for (const dir of [src, tmp]) fs.utimesSync(dir, pinned, pinned);

		const resolver = NearestRoot(["package.json"], undefined, tmp);
		expect(await resolver(file)).toBe(tmp);

		// The nearer marker lands in the tick the walk recorded for `src`.
		fs.writeFileSync(path.join(src, "package.json"), "{}");
		fs.utimesSync(src, pinned, pinned);
		expect(fs.statSync(src).mtimeMs).toBe(pinned * 1000);
		// Inside the window the memo still answers — that is the state space row
		// the cadence exists to bound, not a guarantee.
		expect(await resolver(file)).toBe(tmp);

		vi.useFakeTimers();
		try {
			vi.setSystemTime(Date.now() + FRESHNESS_CADENCE_MS + 1);
			expect(await resolver(file)).toBe(src);
		} finally {
			vi.useRealTimers();
		}
	});

	// Review round 1, M-3421-02: the freshness read is a filesystem await on the
	// per-file touch path, so a wedged stat must not pin the hook. The bound
	// resolves `undefined`, which is NOT freshness — the call falls through to the
	// walk, which is why the nearer marker below is the expected answer: the memo
	// would still say `tmp`. Only the topology module's directory stats are wedged
	// here (`fs.promises.stat`); the walk's own marker probes use the
	// `node:fs/promises` named binding and stay real.
	it("bounds the memo freshness read, so a wedged directory stat cannot pin the hook", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const { HOOK_WALL_BUDGET_MS } =
			await import("../../../clients/hook-budgets.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-wedge-"));
		dirs.push(tmp);

		const src = path.join(tmp, "src");
		const file = path.join(src, "a.ts");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(tmp, "package.json"), "{}");
		fs.writeFileSync(file, "");
		// Stamped long before the walk, or the walk would refuse to memoize it
		// (#4756) and there would be no freshness read to wedge.
		for (const dir of [src, tmp])
			fs.utimesSync(dir, 1_700_000_000, 1_700_000_000);

		const resolver = NearestRoot(["package.json"], undefined, tmp);
		expect(await resolver(file)).toBe(tmp);
		// A nearer marker the memo does not know about, so "answered from the walk"
		// and "answered from the memo" are different strings.
		fs.writeFileSync(path.join(src, "package.json"), "{}");

		const wedged = vi
			.spyOn(fs.promises, "stat")
			.mockImplementationOnce(() => new Promise(() => {}));
		vi.useFakeTimers();
		try {
			const pending = resolver(file);
			await vi.advanceTimersByTimeAsync(
				HOOK_WALL_BUDGET_MS.tool_result_edit + 1,
			);
			expect(await pending).toBe(src);
			expect(wedged).toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
			wedged.mockRestore();
		}
	});

	// Review round 1, S9: when the RECORDING read is cut short by its bound, the
	// walk's answer is still returned but must not be memoized — the directories
	// whose mtime is unknown are recorded unmatchable, so the entry can never be
	// served. Without that, the entry would carry a partial signature and every
	// later change in the missing directory would be invisible.
	it("does not serve a memo whose directory mtimes could not be read", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const { HOOK_WALL_BUDGET_MS } =
			await import("../../../clients/hook-budgets.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-unknown-"));
		dirs.push(tmp);

		const src = path.join(tmp, "src");
		const file = path.join(src, "a.ts");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(tmp, "package.json"), "{}");
		fs.writeFileSync(file, "");
		const pinned = 1_700_000_000;
		for (const dir of [src, tmp]) fs.utimesSync(dir, pinned, pinned);

		const resolver = NearestRoot(["package.json"], undefined, tmp);
		const wedged = vi
			.spyOn(fs.promises, "stat")
			.mockImplementationOnce(() => new Promise(() => {}));
		vi.useFakeTimers();
		try {
			const pending = resolver(file);
			await vi.advanceTimersByTimeAsync(
				HOOK_WALL_BUDGET_MS.tool_result_edit + 1,
			);
			expect(await pending).toBe(tmp);
		} finally {
			vi.useRealTimers();
			wedged.mockRestore();
		}

		// Remove the marker and restore the mtime the unlink bumped, so the ONLY
		// thing that can force a re-walk is the unreadable record.
		fs.unlinkSync(path.join(tmp, "package.json"));
		fs.utimesSync(tmp, pinned, pinned);
		expect(await resolver(file)).toBeUndefined();
	});

	// #4854: an Xcode project has no Package.swift; sourcekit-lsp reads its build
	// settings from the buildServer.json at the project root (xcode-build-server).
	// Rooting at the file's directory instead made every cross-file type unknown.
	it("roots a Swift file at the nearest buildServer.json when there is no Package.swift", async () => {
		const { SwiftServer } = await import("../../../clients/lsp/server.js");
		const ws = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-bsp-"));
		dirs.push(ws);

		const feature = path.join(ws, "App", "Features", "Home");
		const main = path.join(feature, "HomeView.swift");
		fs.mkdirSync(feature, { recursive: true });
		fs.writeFileSync(path.join(ws, "buildServer.json"), "{}\n");
		fs.writeFileSync(main, "print(1)\n");

		const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(ws);
		try {
			await expect(SwiftServer.root(main)).resolves.toBe(ws);
		} finally {
			cwdSpy.mockRestore();
		}
	});

	// #3412: `swift package init` inside a subdirectory of a resolved root. The
	// nearer marker must win on the next call, for the file that triggered the
	// first resolution AND for every other file in the same directory (the memo
	// is keyed by directory, so a stale entry poisoned all of them).
	it(
		"moves the root when a nearer marker is scaffolded below a memoized root",
		async () => {
			const { SwiftServer } = await import("../../../clients/lsp/server.js");
			const ws = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-nearer-"));
			dirs.push(ws);

			const feature = path.join(ws, "Sources", "Feature");
			const main = path.join(feature, "main.swift");
			const other = path.join(feature, "other.swift");
			fs.mkdirSync(feature, { recursive: true });
			fs.writeFileSync(path.join(ws, "Package.swift"), "// tools\n");
			fs.writeFileSync(main, "print(1)\n");
			fs.writeFileSync(other, "print(2)\n");
			pinTreeOld(ws);

			const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(ws);
			try {
				await expect(SwiftServer.root(main)).resolves.toBe(ws);

				fs.writeFileSync(path.join(feature, "Package.swift"), "// nested\n");
				await expect(SwiftServer.root(main)).resolves.toBe(feature);
				await expect(SwiftServer.root(other)).resolves.toBe(feature);
			} finally {
				cwdSpy.mockRestore();
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// #3412, the other direction of the same axis: the marker that made a
	// directory the root is removed (deleted, renamed, moved) and the next
	// resolution must fall back to the outer root instead of keeping a root with
	// no marker in it.
	it(
		"re-resolves when the marker at a memoized root is removed",
		async () => {
			const { SwiftServer } = await import("../../../clients/lsp/server.js");
			const ws = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-root-removed-"),
			);
			dirs.push(ws);

			const feature = path.join(ws, "Sources", "Feature");
			const main = path.join(feature, "main.swift");
			fs.mkdirSync(feature, { recursive: true });
			fs.writeFileSync(path.join(ws, "Package.swift"), "// tools\n");
			fs.writeFileSync(path.join(feature, "Package.swift"), "// nested\n");
			fs.writeFileSync(main, "print(1)\n");

			pinTreeOld(ws);

			const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(ws);
			try {
				await expect(SwiftServer.root(main)).resolves.toBe(feature);
				fs.rmSync(path.join(feature, "Package.swift"));
				await expect(SwiftServer.root(main)).resolves.toBe(ws);
			} finally {
				cwdSpy.mockRestore();
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// #4756: the memo compares a directory's mtime for EQUALITY, and a directory
	// whose last change was stamped moments before the walk can take a second
	// change in the SAME timestamp tick (Windows system time advances in 10-16 ms
	// steps; FAT/HFS+ in 1-2 s). That change leaves the mtime unchanged, so
	// "unchanged" proves nothing about it. Both directions missed on the Windows
	// runner (a removed marker stayed memoized; a nearer `.git` did not move the
	// root). These cases manufacture the tick the way the M-3421-01 case does:
	// pin every probed directory to one instant, freeze the clock one millisecond
	// after it (the walk is "inside the tick"), plant, and restore the instant.
	// A record stamped that close to the walk must not be memoized at all.
	const SAME_TICK_MS = 1_700_000_000_000;
	const pinTick = (...pinned: string[]) => {
		for (const dir of pinned)
			fs.utimesSync(dir, SAME_TICK_MS / 1000, SAME_TICK_MS / 1000);
	};
	const restoreTick = (...pinned: string[]) => {
		pinTick(...pinned);
		for (const dir of pinned)
			expect(fs.statSync(dir).mtimeMs, `${dir} keeps the pinned tick`).toBe(
				SAME_TICK_MS,
			);
	};

	it("re-resolves a marker removed inside the walk's own timestamp tick (#4756)", async () => {
		const { SwiftServer } = await import("../../../clients/lsp/server.js");
		const ws = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-tickrm-"));
		dirs.push(ws);

		const sources = path.join(ws, "Sources");
		const feature = path.join(sources, "Feature");
		const main = path.join(feature, "main.swift");
		fs.mkdirSync(feature, { recursive: true });
		fs.writeFileSync(path.join(ws, "Package.swift"), "// tools\n");
		fs.writeFileSync(path.join(feature, "Package.swift"), "// nested\n");
		fs.writeFileSync(main, "print(1)\n");
		pinTick(feature, sources, ws);

		const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(ws);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(SAME_TICK_MS + 1);
		try {
			await expect(SwiftServer.root(main)).resolves.toBe(feature);
			fs.rmSync(path.join(feature, "Package.swift"));
			restoreTick(feature);
			await expect(SwiftServer.root(main)).resolves.toBe(ws);
		} finally {
			vi.useRealTimers();
			cwdSpy.mockRestore();
		}
	});

	it("moves to a marker created inside the walk's own timestamp tick (#4756)", async () => {
		const { SwiftServer } = await import("../../../clients/lsp/server.js");
		const ws = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-tickadd-"));
		dirs.push(ws);

		const sources = path.join(ws, "Sources");
		const feature = path.join(sources, "Feature");
		const main = path.join(feature, "main.swift");
		fs.mkdirSync(feature, { recursive: true });
		fs.writeFileSync(path.join(ws, "Package.swift"), "// tools\n");
		fs.writeFileSync(main, "print(1)\n");
		pinTick(feature, sources, ws);

		const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(ws);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(SAME_TICK_MS + 1);
		try {
			await expect(SwiftServer.root(main)).resolves.toBe(ws);
			fs.writeFileSync(path.join(feature, "Package.swift"), "// nested\n");
			restoreTick(feature);
			await expect(SwiftServer.root(main)).resolves.toBe(feature);
		} finally {
			vi.useRealTimers();
			cwdSpy.mockRestore();
		}
	});

	// The other side of the same rule, pinned in both directions so the guard
	// cannot drift into "never memoize" (#3412's perf contract) or "memoize
	// everything" (this issue): a record older than the tick tolerance IS served
	// even when a later change leaves its mtime alone — that residual is the one
	// the freshness cadence bounds — and a record inside the tolerance is not.
	it.each([
		{
			label: "a record exactly one tolerance old is memoized",
			ageMs: MTIME_DRIFT_TOLERANCE_MS,
			memoized: true,
		},
		{
			label: "a record one millisecond inside the tolerance is not memoized",
			ageMs: MTIME_DRIFT_TOLERANCE_MS - 1,
			memoized: false,
		},
	])("$label (#4756)", async ({ ageMs, memoized }) => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-age-"));
		dirs.push(tmp);

		const src = path.join(tmp, "src");
		const file = path.join(src, "a.ts");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(tmp, "package.json"), "{}");
		fs.writeFileSync(file, "");
		pinTick(src, tmp);

		const resolver = NearestRoot(["package.json"], undefined, tmp);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(SAME_TICK_MS + ageMs);
		try {
			expect(await resolver(file)).toBe(tmp);
			fs.writeFileSync(path.join(src, "package.json"), "{}");
			restoreTick(src);
			expect(await resolver(file)).toBe(memoized ? tmp : src);
		} finally {
			vi.useRealTimers();
		}
	});

	// #3412, derived over the detector population instead of per server: every
	// registered server that advertises root markers must move to a nearer
	// marker, so a detector added later cannot quietly reintroduce the memo that
	// never revalidates.
	it(
		"moves to a nearer marker for every registered rootMarkers detector",
		async () => {
			const { LSP_SERVERS } = await import("../../../clients/lsp/server.js");
			const materialize = (dir: string, pattern: string) => {
				const target = path.join(
					dir,
					...pattern.replace(/\*/g, "probe").replace(/\\/g, "/").split("/"),
				);
				fs.mkdirSync(path.dirname(target), { recursive: true });
				fs.writeFileSync(target, "");
			};

			const population = LSP_SERVERS.filter(
				(server) =>
					(server.rootMarkers ?? server.root.rootMarkers ?? []).length,
			);
			expect(population.length).toBeGreaterThan(40);

			const stale: string[] = [];
			for (const server of population) {
				const pattern = (
					server.rootMarkers ??
					server.root.rootMarkers ??
					[]
				)[0];
				const ws = fs.mkdtempSync(
					path.join(os.tmpdir(), `pi-lens-root-pop-${server.id}-`),
				);
				dirs.push(ws);
				const nested = path.join(ws, "packages", "app");
				const file = path.join(nested, "src", `probe${server.extensions[0]}`);
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, "");
				materialize(ws, pattern);
				pinTreeOld(ws);

				const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(ws);
				try {
					const first = await server.root(file);
					// The directory mtimes ride the failure text: an equal pair across the
					// plant names the memo's mtime key (#4756) as the cause without a rerun.
					const before = fs.statSync(nested).mtimeMs;
					materialize(nested, pattern);
					const second = await server.root(file);
					if (first !== ws || second !== nested) {
						stale.push(
							`${server.id} [${pattern}] first=${String(first)} second=${String(second)} dirMtime=${before}->${fs.statSync(nested).mtimeMs}`,
						);
					}
				} finally {
					cwdSpy.mockRestore();
				}
			}
			expect(stale).toEqual([]);
			// Budget (#4638 r4 F1): this cell makes 40+ temp trees, so on the Windows
			// runner its cost is filesystem-bound. CI "Unit tests Windows"
			// measured 396-794 ms on five earlier heads of this PR and 5333 ms on the
			// next (job 119786141033), against the lane's 5000 ms default. Locally it is ~60 ms.
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// #3412: a marker that carries a path segment (`prisma/schema.prisma`) is
	// probed inside a SUBDIRECTORY of the walked directory, so creating it bumps
	// that subdirectory's mtime and not the walked directory's — unless the
	// subdirectory had to be created too. The freshness records must cover the
	// probe subdirectories, or these detectors keep the stale root. Derived from
	// the registry so a future nested-path marker is covered on arrival.
	it(
		"re-resolves when a nested-path marker appears in an existing probe subdirectory",
		async () => {
			const { LSP_SERVERS } = await import("../../../clients/lsp/server.js");
			const population = LSP_SERVERS.flatMap((server) => {
				const nested = (server.rootMarkers ?? server.root.rootMarkers ?? [])
					.filter((pattern) => /[\\/]/.test(pattern))
					.map((pattern) => ({ server, pattern }));
				return nested.length ? [nested[0]] : [];
			});
			expect(population.length).toBeGreaterThan(0);

			for (const { server, pattern } of population) {
				const ws = fs.mkdtempSync(
					path.join(os.tmpdir(), `pi-lens-root-sub-${server.id}-`),
				);
				dirs.push(ws);
				const nested = path.join(ws, "packages", "app");
				const file = path.join(nested, "src", `probe${server.extensions[0]}`);
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, "");
				const relative = pattern.replace(/\\/g, "/").split("/");
				fs.mkdirSync(path.join(ws, ...relative.slice(0, -1)), {
					recursive: true,
				});
				fs.writeFileSync(path.join(ws, ...relative), "");
				// The probe subdirectory exists BEFORE the first resolution, so writing
				// the marker into it later leaves the walked directory's own mtime alone.
				const subdir = path.join(nested, ...relative.slice(0, -1));
				fs.mkdirSync(subdir, { recursive: true });
				pinTreeOld(ws);

				const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(ws);
				try {
					await expect(server.root(file), server.id).resolves.toBe(ws);
					fs.writeFileSync(path.join(nested, ...relative), "");
					await expect(server.root(file), server.id).resolves.toBe(nested);
				} finally {
					cwdSpy.mockRestore();
				}
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("attaches fixture files to the outer project instead of fixture manifests (#1325)", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-fixture-root-"));
		dirs.push(tmp);

		const fixture = path.join(tmp, "tests", "fixtures", "nested-project");
		const file = path.join(fixture, "src", "index.ts");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.mkdirSync(path.join(tmp, ".git"));
		fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");
		fs.writeFileSync(path.join(fixture, "package.json"), "{}\n");
		fs.writeFileSync(file, "export const value = 1;\n");

		await expect(NearestRoot(["package.json"])(file)).resolves.toBe(tmp);
	});

	it("declines pi-agent staging roots and records the declined root (#1129)", async () => {
		const { resolveLspServerCwd } =
			await import("../../../clients/lsp/server.js");
		const { getDegradationSummary, resetDegradationLedger } =
			await import("../../../clients/degradation-ledger.js");
		const fixtureRoot = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-1129-agent-"),
		);
		const tmp = path.join(fixtureRoot, "pi-agent-1129");
		fs.mkdirSync(tmp);
		dirs.push(fixtureRoot);
		const file = path.join(tmp, "src", "index.ts");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "export const value = 1;\n");
		resetDegradationLedger();

		const server = {
			id: "test",
			root: async () => tmp,
			rootMarkers: ["package.json"],
		};
		expect(await resolveLspServerCwd(server, file, tmp)).toBeUndefined();
		expect(await resolveLspServerCwd(server, file, tmp)).toBeUndefined();
		const declined = getDegradationSummary().find(
			(group) => group.kind === "lsp-root-declined",
		);
		expect(declined?.count).toBe(1);
		// The ledger RETAINS every identity field through `subjectForLedger` →
		// `truncateForLedger` (#1366), so a TMPDIR long enough to push the declined
		// root past `LEDGER_FIELD_MAX` stores the bounded form with an ellipsis, and
		// the assertion compares that same bound (#5246).
		expect(declined?.latestReasons[0]?.subject).toBe(
			truncateForLedger(fs.realpathSync(tmp)),
		);
	});

	// Recurrence (#1129 F5, review probe p4): a real checkout named
	// pi-agent-sdk under the tmpdir got no LSP cwd at all.
	it("keeps the LSP root of a real checkout named like a pi-agent staging dir (#1129)", async () => {
		const { resolveLspServerCwd } =
			await import("../../../clients/lsp/server.js");
		const { getDegradationSummary, resetDegradationLedger } =
			await import("../../../clients/degradation-ledger.js");
		const fixtureRoot = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-1129-agent-sdk-"),
		);
		dirs.push(fixtureRoot);
		const checkout = path.join(fixtureRoot, "pi-agent-sdk");
		fs.mkdirSync(path.join(checkout, ".git", "objects"), { recursive: true });
		fs.writeFileSync(
			path.join(checkout, ".git", "HEAD"),
			"ref: refs/heads/main\n",
		);
		fs.writeFileSync(path.join(checkout, "package.json"), "{}\n");
		const file = path.join(checkout, "src", "index.ts");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "export const value = 1;\n");
		resetDegradationLedger();

		const server = {
			id: "test",
			root: async () => checkout,
			rootMarkers: ["package.json"],
		};
		expect(await resolveLspServerCwd(server, file, checkout)).toBe(checkout);
		expect(
			getDegradationSummary().some(
				(group) => group.kind === "lsp-root-declined",
			),
		).toBe(false);
	});

	it("does not classify a testdata substring as a fixture segment (#1328)", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-testdata-segment-"),
		);
		dirs.push(tmp);

		const project = path.join(tmp, "testdata-tools");
		const file = path.join(project, "src", "index.ts");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.mkdirSync(path.join(tmp, ".git"));
		fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");
		fs.writeFileSync(path.join(project, "package.json"), "{}\n");
		fs.writeFileSync(file, "export const value = 1;\n");

		await expect(NearestRoot(["package.json"])(file)).resolves.toBe(project);
	});

	it("memoizes project ignore globs until .gitignore changes (#1328)", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const { isPathIgnoredByProject } =
			await import("../../../clients/file-utils.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-ignore-cache-"));
		dirs.push(tmp);

		fs.mkdirSync(path.join(tmp, ".git"));
		fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");
		const gitignore = path.join(tmp, ".gitignore");
		fs.writeFileSync(gitignore, "generated/\n");
		// Warm the independent authoritative matcher, then count only the cheap
		// positive-glob precheck used by root resolution.
		isPathIgnoredByProject(path.join(tmp, "warmup"), tmp, true);
		observedOpenSync.mockClear();
		for (const name of ["one", "two", "three"]) {
			const project = path.join(tmp, name);
			const file = path.join(project, "index.ts");
			fs.mkdirSync(project);
			fs.writeFileSync(path.join(project, "package.json"), "{}\n");
			fs.writeFileSync(file, "");
			await NearestRoot(["package.json"])(file);
		}
		const gitignoreReads = () =>
			observedOpenSync.mock.calls.filter(
				([file]) => path.resolve(String(file)) === gitignore,
			).length;
		expect(gitignoreReads()).toBe(1);

		const touchedAt = new Date(Date.now() + 2_000);
		fs.utimesSync(gitignore, touchedAt, touchedAt);
		const changedProject = path.join(tmp, "four");
		const changedFile = path.join(changedProject, "index.ts");
		fs.mkdirSync(changedProject);
		fs.writeFileSync(path.join(changedProject, "package.json"), "{}\n");
		fs.writeFileSync(changedFile, "");
		await NearestRoot(["package.json"])(changedFile);
		// Both the precheck and the authoritative matcher invalidate. The first
		// post-touch resolution therefore performs one fresh read for each cache.
		expect(gitignoreReads()).toBe(3);
	});

	it("caches empty project ignore globs when .gitignore is absent (#1328)", async () => {
		const { getProjectIgnoreGlobs } =
			await import("../../../clients/file-utils.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-no-gitignore-cache-"),
		);
		dirs.push(tmp);
		const gitignore = path.join(tmp, ".gitignore");

		expect(getProjectIgnoreGlobs(tmp)).toEqual([]);
		expect(getProjectIgnoreGlobs(tmp)).toEqual([]);
		expect(getProjectIgnoreGlobs(tmp)).toEqual([]);
		expect(
			observedOpenSync.mock.calls.filter(
				([file]) => path.resolve(String(file)) === gitignore,
			),
		).toHaveLength(1);
	});

	it("does not make a gitignored manifest directory an LSP root (#1325)", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-ignored-root-"));
		dirs.push(tmp);

		const generated = path.join(tmp, "generated");
		const file = path.join(generated, "index.ts");
		fs.mkdirSync(path.join(tmp, ".git"));
		fs.mkdirSync(generated);
		fs.writeFileSync(path.join(tmp, ".gitignore"), "generated/\n");
		fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");
		fs.writeFileSync(path.join(generated, "package.json"), "{}\n");
		fs.writeFileSync(file, "export const generated = true;\n");

		await expect(NearestRoot(["package.json"])(file)).resolves.toBe(tmp);
	});

	it("deduplicates concurrent in-flight walks for the same directory", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-root-inflight-"),
		);
		dirs.push(tmp);

		const src = path.join(tmp, "extractors");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(tmp, "package.json"), "{}");

		const files = ["a.mjs", "b.mjs", "c.mjs", "d.mjs"].map((f) => {
			const fp = path.join(src, f);
			fs.writeFileSync(fp, "");
			return fp;
		});

		const resolver = NearestRoot(["package.json"]);
		// Fire all four simultaneously — only one stat-walk should run.
		const results = await Promise.all(files.map((f) => resolver(f)));
		expect(results).toEqual([tmp, tmp, tmp, tmp]);
	});

	// Misses are deliberately NOT cached: the absent → present transition
	// (agent scaffolds package.json/tsconfig.json mid-session) must be picked
	// up on the next resolution without a process restart. Only hits are
	// process-lifetime memos.
	it("does not cache undefined — re-walks when root marker is later created", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-nocache-"));
		dirs.push(tmp);

		const src = path.join(tmp, "src");
		const file = path.join(src, "a.ts");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(file, "");

		// stopDir = tmp prevents the walk escaping to real parent package.json
		const resolver = NearestRoot(["package.json"], undefined, tmp);
		const r1 = await resolver(file);
		expect(r1).toBeUndefined();

		// Marker created AFTER the first miss — the next walk must find it.
		fs.writeFileSync(path.join(tmp, "package.json"), "{}");
		const r2 = await resolver(file);
		expect(r2).toBe(tmp);
	});

	it("isolates cache per NearestRoot instance — different marker sets are independent", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-isolate-"));
		dirs.push(tmp);

		const src = path.join(tmp, "src");
		const file = path.join(src, "main.go");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(file, "");
		// Only go.mod present — package.json absent.
		fs.writeFileSync(path.join(tmp, "go.mod"), "module example\n");

		// stopDir = tmp prevents walks escaping to real parent dirs with package.json
		const tsResolver = NearestRoot(["package.json"], undefined, tmp);
		const goResolver = NearestRoot(["go.mod", "go.sum"], undefined, tmp);

		const tsRoot = await tsResolver(file);
		const goRoot = await goResolver(file);

		expect(tsRoot).toBeUndefined();
		expect(goRoot).toBe(tmp);
	});

	it("does not resolve markers above explicit stop directory", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-root-boundary-"),
		);
		dirs.push(tmp);

		const parent = path.join(tmp, "workspace");
		const child = path.join(parent, "project", "src");
		const file = path.join(child, "main.ts");

		fs.mkdirSync(parent, { recursive: true });
		fs.mkdirSync(child, { recursive: true });
		fs.mkdirSync(path.join(parent, ".git"), { recursive: true });
		fs.writeFileSync(file, "export const ok = true;\n");

		const stopDir = path.join(parent, "project");
		const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(stopDir);
		try {
			const resolver = NearestRoot([".git"], undefined, stopDir);
			const result = await resolver(file);
			expect(result).toBeUndefined();
		} finally {
			cwdSpy.mockRestore();
		}
	});

	it("clamps a marker root above the session cwd and logs once (#1373)", async () => {
		const { NearestRoot } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-root-clamp-"));
		dirs.push(tmp);

		const project = path.join(tmp, "project");
		const file = path.join(project, "nested", "doc.md");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(path.join(tmp, ".marksman.toml"), "[core]\n");
		fs.writeFileSync(file, "# Doc\n");

		const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(project);
		try {
			const resolver = NearestRoot([".marksman.toml"]);
			await expect(resolver(file)).resolves.toBe(project);
			await expect(resolver(file)).resolves.toBe(project);
			expect(logSessionStart).toHaveBeenCalledTimes(1);
			expect(logSessionStart).toHaveBeenCalledWith(
				expect.stringContaining("lsp root clamped to session cwd"),
			);
		} finally {
			cwdSpy.mockRestore();
		}
	});

	it("matches Dockerfile by basename in configured server lookup", async () => {
		const { getServersForFileWithConfig } =
			await import("../../../clients/lsp/config.js");
		const servers = getServersForFileWithConfig("infra/Dockerfile").map(
			(server) => server.id,
		);
		expect(servers).toContain("docker");
	});

	it("uses git root fallback for ruby files without ruby config", async () => {
		const { RubyServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-ruby-root-"));
		dirs.push(tmp);

		const workspace = path.join(tmp, "repo");
		const file = path.join(workspace, "scripts", "tool.rb");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
		fs.writeFileSync(file, "puts 'ok'\n");

		const root = await RubyServer.root(file);
		expect(root).toBe(workspace);
	});

	it("falls back to the file directory for standalone ruby files", async () => {
		const { RubyServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-ruby-filedir-"));
		dirs.push(tmp);

		const file = path.join(tmp, "scripts", "tool.rb");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "puts 'ok'\n");

		const root = await RubyServer.root(file);
		expect(root).toBe(path.dirname(file));
	});

	it("skips managed TypeScript install when lsp install is disabled", async () => {
		const { TypeScriptServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-ts-policy-"));
		dirs.push(tmp);
		fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");

		process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
		ensureTool.mockResolvedValue(undefined);

		const spawned = await TypeScriptServer.spawn(tmp);
		expect(spawned).toBeUndefined();
	});

	// #1412 M1: a nested config root (e.g. cypress/tsconfig.json) with
	// node_modules only at the REPO ROOT must still find the classic
	// typescript-language-server wrapper AND tsserver.js by walking up from the
	// LSP root — pre-fix this only checked <root> itself and degraded to
	// managed download/no-LSP.
	it("finds classic TypeScript tooling at an ancestor node_modules for a nested config root", async () => {
		const { TypeScriptServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-ts-nested-root-"),
		);
		dirs.push(tmp);

		const binDir = path.join(tmp, "node_modules", ".bin");
		fs.mkdirSync(binDir, { recursive: true });
		const isWin = process.platform === "win32";
		const lspBin = path.join(
			binDir,
			isWin ? "typescript-language-server.cmd" : "typescript-language-server",
		);
		fs.writeFileSync(lspBin, "#!/usr/bin/env node\n");

		const tsserverDir = path.join(tmp, "node_modules", "typescript", "lib");
		fs.mkdirSync(tsserverDir, { recursive: true });
		const tsserverPath = path.join(tsserverDir, "tsserver.js");
		fs.writeFileSync(tsserverPath, "// fake tsserver\n");
		// #4299: the real wrapper requires a package version for an explicit compiler.
		fs.writeFileSync(
			path.join(tsserverDir, "..", "package.json"),
			JSON.stringify({ name: "typescript", version: "5.9.3" }),
		);

		const nestedRoot = path.join(tmp, "cypress");
		fs.mkdirSync(nestedRoot, { recursive: true });
		fs.writeFileSync(path.join(nestedRoot, "tsconfig.json"), "{}\n");

		launchLSP.mockResolvedValue({
			process: { killed: false } as never,
			stdin: {} as never,
			stdout: {} as never,
			stderr: {} as never,
			pid: 2222,
		});

		const spawned = await TypeScriptServer.spawn(nestedRoot);
		expect(spawned).toBeDefined();
		expect(launchLSP).toHaveBeenCalledWith(
			lspBin,
			["--stdio"],
			expect.objectContaining({
				cwd: nestedRoot,
				env: expect.objectContaining({ TSSERVER_PATH: tsserverPath }),
			}),
		);
	});

	it("repairs an incompatible managed TypeScript compiler for the classic fallback", async () => {
		const { TypeScriptServer, _resetClassicTsRepairForTests } =
			await import("../../../clients/lsp/server.js");
		_resetClassicTsRepairForTests();
		const tree = createManagedTypeScriptTree("managed-repair");
		tree.writeCompiler("7.0.2");
		tree.mockEnsureTool(() => tree.writeCompiler("5.9.3", true));
		mockLaunchedProcess(3333);

		const spawned = await TypeScriptServer.spawn(tree.tmp);

		expect(spawned).toBeDefined();
		expect(ensureTool).toHaveBeenCalledWith("typescript", {
			allowInstall: true,
		});
		expect(ensureTool).toHaveBeenCalledWith("typescript", {
			allowInstall: true,
			forceReinstall: true,
		});
		// A refactor must not double-install: exactly one forced reinstall.
		expect(
			ensureTool.mock.calls.filter(
				(call) => call[0] === "typescript" && call[1]?.forceReinstall === true,
			),
		).toHaveLength(1);
		expect(launchLSP).toHaveBeenCalledWith(
			tree.lspPath,
			["--stdio"],
			expect.objectContaining({
				cwd: tree.tmp,
				env: expect.objectContaining({ TSSERVER_PATH: tree.tsserverPath }),
			}),
		);
		expect(logSessionStart).toHaveBeenCalledWith(
			"lsp typescript: managed compiler resolved to TypeScript 7.0.2, which ships no tsserver.js; reinstalling pinned classic fallback",
		);
	});

	// The once-guard: a repair that yields no tsserver.js must not retry on the
	// next spawn. ensureTool caches successful installs, so only the FAILING
	// path can loop — three call sites, each with a 120 s install timeout.
	it("attempts the classic TypeScript repair at most once per process", async () => {
		const { TypeScriptServer, _resetClassicTsRepairForTests } =
			await import("../../../clients/lsp/server.js");
		_resetClassicTsRepairForTests();
		const tree = createManagedTypeScriptTree("repair-once");
		tree.writeCompiler("7.0.2");
		// The reinstall does not produce a usable compiler (offline, partial).
		tree.mockEnsureTool();
		mockLaunchedProcess(4444);

		const first = await TypeScriptServer.spawn(tree.tmp);
		const second = await TypeScriptServer.spawn(tree.tmp);

		// #4299: an unsuccessful repair cannot authorize implicit workspace fallback.
		expect(first).toBeUndefined();
		expect(second).toBeUndefined();
		expect(launchLSP).not.toHaveBeenCalled();
		expect(
			ensureTool.mock.calls.filter(
				(call) => call[0] === "typescript" && call[1]?.forceReinstall === true,
			),
		).toHaveLength(1);
	});

	// AC-5: discovery-only callers never mutate the tools tree, even when a
	// discovered TypeScript 7 compiler is present. This reaches the repair
	// branch's gate rather than short-circuiting on an undefined ensureTool.
	it("never reinstalls the classic TypeScript compiler when install is disabled", async () => {
		const { TypeScriptServer, _resetClassicTsRepairForTests } =
			await import("../../../clients/lsp/server.js");
		_resetClassicTsRepairForTests();
		const tree = createManagedTypeScriptTree("repair-disabled");
		tree.writeCompiler("7.0.2");
		tree.mockEnsureTool();
		mockLaunchedProcess(5555);
		process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";

		const spawned = await TypeScriptServer.spawn(tree.tmp);

		expect(spawned?.initialization).toBeUndefined();
		expect(ensureTool).toHaveBeenCalledWith("typescript", {
			allowInstall: false,
		});
		expect(
			ensureTool.mock.calls.filter((call) => call[1]?.forceReinstall === true),
		).toHaveLength(0);
		expect(logSessionStart).not.toHaveBeenCalledWith(
			expect.stringContaining("reinstalling pinned classic fallback"),
		);
	});

	// A bare `tsc` that resolves to no file has no readable version and no
	// adjacent package layout. Repairing there would force-reinstall over a
	// healthy global 5.x. PATH is pinned to an empty directory: since #4414 a
	// bare name that DOES resolve is read like any absolute hit (covered in
	// tsserver-project-trust.test.ts), so the host's PATH must not decide this.
	it("skips the classic TypeScript repair for an unresolvable bare PATH compiler", async () => {
		const { TypeScriptServer, _resetClassicTsRepairForTests } =
			await import("../../../clients/lsp/server.js");
		_resetClassicTsRepairForTests();
		const tree = createManagedTypeScriptTree("repair-path-hit");
		process.env.PATH = path.join(tree.tmp, "empty-bin");
		ensureTool.mockImplementation(async (toolId: string) => {
			if (toolId === "typescript-language-server") return tree.lspPath;
			if (toolId === "typescript") return "tsc";
			return undefined;
		});
		mockLaunchedProcess(6666);

		const spawned = await TypeScriptServer.spawn(tree.tmp);

		expect(spawned?.initialization).toBeUndefined();
		expect(
			ensureTool.mock.calls.filter((call) => call[1]?.forceReinstall === true),
		).toHaveLength(0);
	});

	it("skips PowerShell bash-language-server shim candidates on Windows", async () => {
		const { BashServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-bash-candidates-"),
		);
		dirs.push(tmp);

		launchLSP.mockRejectedValue(toolNotFound());

		const spawned = await BashServer.spawn(tmp, { allowInstall: false });
		expect(spawned).toBeUndefined();
		expect(launchLSP).toHaveBeenCalled();
		const commands = launchLSP.mock.calls.map((call) => String(call[0] ?? ""));
		expect(commands.some((command) => command.endsWith(".ps1"))).toBe(false);
	});

	it("launches fish-lsp over stdio so diagnostics can initialize", async () => {
		// #3311 recurrence: fish-lsp 1.1.4 accepts initialize only with its
		// explicit stdio transport; omitting it makes the smoke gate report an
		// unavailable server instead of the fixture's primary diagnostic.
		const { FishServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-fish-lsp-"));
		dirs.push(tmp);
		mockLaunchedProcess(6677);

		const spawned = await FishServer.spawn(tmp, { allowInstall: false });

		expect(spawned).toBeDefined();
		expect(launchLSP).toHaveBeenCalledWith(
			expect.any(String),
			["start", "--stdio"],
			expect.objectContaining({ cwd: tmp }),
		);
	});

	// #5904: fsautocomplete loads no project without `AutomaticWorkspaceInit`, so
	// a compilable project's .fs files type-check nowhere. The spawn must carry
	// the option on `LSPSpawnResult.initialization`, the same seam pyright/jedi
	// use; `client-registry.ts` merges it with an operator's
	// `serverOverrides.fsharp.initializationOptions` (operator entry wins).
	it("FSharpServer sends AutomaticWorkspaceInit so fsautocomplete loads the project (#5904)", async () => {
		const { FSharpServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-fsharp-init-"));
		dirs.push(tmp);
		mockLaunchedProcess(6678);

		const spawned = await FSharpServer.spawn(tmp, { allowInstall: false });

		expect(spawned).toBeDefined();
		expect(spawned?.initialization).toEqual({ AutomaticWorkspaceInit: true });
	});

	// #277: rust-analyzer's startup options moved into a declarative launch
	// field and no test read them, so a dropped `procMacro` (macro-generated
	// items then report as unresolved) or `buildScripts` flag would ship.
	it("RustServer starts rust-analyzer with build scripts, proc macros and diagnostics on (#277)", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-rust-init-"));
		dirs.push(tmp);
		mockLaunchedProcess(6679);

		const spawned = await RustServer.spawn(tmp, { allowInstall: false });

		expect(spawned?.initialization).toEqual({
			cargo: { buildScripts: { enable: true } },
			procMacro: { enable: true },
			diagnostics: { enable: true },
		});
	});

	// The same option must not fabricate a launch result: a failed launch still
	// returns undefined, exactly as before the option existed.
	it("FSharpServer.spawn still returns undefined when the launch fails (#5904)", async () => {
		const { FSharpServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-fsharp-fail-"));
		dirs.push(tmp);
		launchLSP.mockRejectedValue(toolNotFound());

		const spawned = await FSharpServer.spawn(tmp, { allowInstall: false });

		expect(spawned).toBeUndefined();
	});

	it("skips managed TypeScript install when install is disallowed for file", async () => {
		const { TypeScriptServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-ts-install-off-"),
		);
		dirs.push(tmp);
		fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");

		ensureTool.mockResolvedValue(undefined);

		const spawned = await TypeScriptServer.spawn(tmp, { allowInstall: false });
		expect(spawned).toBeUndefined();
		// Discovery is decoupled from install: ensureTool still runs (to probe an
		// existing PATH/npm-global binary) but is told NOT to install. The mock
		// returns undefined (nothing discovered), so spawn yields undefined.
		expect(ensureTool).toHaveBeenCalledWith("typescript-language-server", {
			allowInstall: false,
		});
	});

	it("skips package-manager fallback when lsp install is disabled", async () => {
		const { SvelteServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-sv-policy-"));
		dirs.push(tmp);
		fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");

		process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
		launchLSP.mockRejectedValue(toolNotFound());

		const spawned = await SvelteServer.spawn(tmp);
		expect(spawned?.process).toBeUndefined();
	});

	it("skips package-manager fallback when install is disallowed for file", async () => {
		const { SvelteServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-sv-install-off-"),
		);
		dirs.push(tmp);
		fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");

		launchLSP.mockRejectedValue(toolNotFound());

		const spawned = await SvelteServer.spawn(tmp, { allowInstall: false });
		expect(spawned?.process).toBeUndefined();
	});

	it("keeps custom LSP config scoped per workspace", async () => {
		const { getServersForFileWithConfig, initLSPConfig } =
			await import("../../../clients/lsp/config.js");
		const trust = await import("../../../clients/project-trust.js");
		trust.setProjectTrustState("trusted");

		const workspaceA = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-config-a-"),
		);
		const workspaceB = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-config-b-"),
		);
		dirs.push(workspaceA, workspaceB);

		fs.mkdirSync(path.join(workspaceA, ".pi-lens"), { recursive: true });
		fs.writeFileSync(
			path.join(workspaceA, ".pi-lens", "lsp.json"),
			JSON.stringify({
				servers: {
					workspaceAOnly: {
						name: "Workspace A Only",
						extensions: [".foo"],
						command: "a-lsp",
					},
				},
				disabledServers: ["typescript"],
			}),
		);

		fs.mkdirSync(path.join(workspaceB, ".pi-lens"), { recursive: true });
		fs.writeFileSync(
			path.join(workspaceB, ".pi-lens", "lsp.json"),
			JSON.stringify({
				servers: {
					workspaceBOnly: {
						name: "Workspace B Only",
						extensions: [".bar"],
						command: "b-lsp",
					},
				},
			}),
		);

		const fileA = path.join(workspaceA, "src", "index.foo");
		const fileB = path.join(workspaceB, "src", "index.bar");
		fs.mkdirSync(path.dirname(fileA), { recursive: true });
		fs.mkdirSync(path.dirname(fileB), { recursive: true });
		fs.writeFileSync(fileA, "content\n");
		fs.writeFileSync(fileB, "content\n");

		await initLSPConfig(workspaceA);
		await initLSPConfig(workspaceB);

		const serversA = getServersForFileWithConfig(fileA).map(
			(server) => server.id,
		);
		const serversB = getServersForFileWithConfig(fileB).map(
			(server) => server.id,
		);
		const tsFileA = path.join(workspaceA, "src", "index.ts");
		fs.writeFileSync(tsFileA, "export const a = 1;\n");
		const tsServersA = getServersForFileWithConfig(tsFileA).map(
			(server) => server.id,
		);

		expect(serversA).toContain("workspaceAOnly");
		expect(serversA).not.toContain("workspaceBOnly");
		expect(serversB).toContain("workspaceBOnly");
		expect(serversB).not.toContain("workspaceAOnly");
		expect(tsServersA).not.toContain("typescript");
	});

	it("launches pyright-langserver from managed pyright install", async () => {
		const { PythonServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-pyright-lsp-"));
		dirs.push(tmp);

		ensureTool.mockResolvedValue(path.join(tmp, "tools", "pyright.cmd"));
		launchLSP.mockImplementation(async (command: string) => {
			if (command.includes(path.join("tools", "pyright-langserver"))) {
				return {
					process: { killed: false } as never,
					stdin: {} as never,
					stdout: {} as never,
					stderr: {} as never,
					pid: 1234,
				};
			}
			throw toolNotFound(`unexpected command: ${command}`);
		});

		const spawned = await PythonServer.spawn(tmp, { allowInstall: true });

		expect(spawned).toBeDefined();
		// #6815: only this launch may stand in for the `pyright` command.
		expect(spawned?.launchVariant).toBe("pyright");
		expect(ensureTool).toHaveBeenCalledWith("pyright", { allowInstall: true });
		expect(
			launchLSP.mock.calls.some(
				([command]) =>
					typeof command === "string" && command.includes("pyright-langserver"),
			),
		).toBe(true);
		expect(
			launchLSP.mock.calls.some(
				([command]) =>
					typeof command === "string" &&
					(command.endsWith("pyright.cmd") || command === "pyright"),
			),
		).toBe(false);
	});

	// #6815 F6: each launch stage stamps the variant the command skip reads.
	it.each([
		["project", path.join("node_modules", ".bin", "pyright-langserver")],
		["PATH", "pyright-langserver"],
	])("stamps the pyright variant at the %s stage", async (_stage, found) => {
		const { PythonServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-pyright-lsp-"));
		dirs.push(tmp);
		fs.mkdirSync(path.join(tmp, "node_modules", ".bin"), { recursive: true });
		fs.writeFileSync(path.join(tmp, "node_modules", ".bin", "x"), "");
		launchLSP.mockImplementation(async (command: string) => {
			// Windows asks for the `.cmd` shim of the same binary.
			const asked = command.replace(/\.(cmd|exe)$/, "");
			if (asked === found || asked === path.join(tmp, found))
				return {
					process: { killed: false } as never,
					stdin: {} as never,
					stdout: {} as never,
					stderr: {} as never,
					pid: 1,
				};
			throw toolNotFound(`unexpected command: `);
		});
		const spawned = await PythonServer.spawn(tmp, { allowInstall: false });
		expect(spawned?.launchVariant).toBe("pyright");
	});

	it.each([
		["pyright-langserver", "pyright"],
		["Pyright-Langserver.CMD", "pyright"],
		["pyright-langserver.exe", "pyright"],
		["basedpyright-langserver.exe", undefined],
		["ty", undefined],
		[undefined, undefined],
	])("reads the launch name %s as variant %s", async (name, variant) => {
		const { pyrightLaunchVariant } =
			await import("../../../clients/lsp/servers/python.js");
		expect(
			pyrightLaunchVariant(name && path.join("bin", name)).launchVariant,
		).toBe(variant);
	});

	it("falls back to `ty server` when pyright/basedpyright aren't found locally, without triggering an install", async () => {
		const { PythonServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-ty-lsp-"));
		dirs.push(tmp);

		launchLSP.mockImplementation(async (command: string, args: string[]) => {
			if (command === "ty" && args?.[0] === "server") {
				return {
					process: { killed: false } as never,
					stdin: {} as never,
					stdout: {} as never,
					stderr: {} as never,
					pid: 5678,
				};
			}
			throw toolNotFound(`unexpected command: ${command}`);
		});

		const spawned = await PythonServer.spawn(tmp, { allowInstall: true });

		expect(spawned).toBeDefined();
		expect(spawned?.source).toBe("direct");
		expect(spawned?.initialization).toBeUndefined();
		// ty remains opt-in and never enters the managed installer tier.
		expect(ensureTool).not.toHaveBeenCalled();
		expect(
			launchLSP.mock.calls.some(
				([command, args]) =>
					command === "ty" && Array.isArray(args) && args[0] === "server",
			),
		).toBe(true);
	});

	it("prefers project-local ty over PATH pyright from an unactivated .venv", async () => {
		const { PythonServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-ty-venv-"));
		dirs.push(tmp);

		const environmentRoot = path.join(tmp, ".venv");
		const binDir = path.join(
			environmentRoot,
			process.platform === "win32" ? "Scripts" : "bin",
		);
		const pythonPath = path.join(
			binDir,
			process.platform === "win32" ? "python.exe" : "python",
		);
		const tyPath = path.join(
			binDir,
			process.platform === "win32" ? "ty.exe" : "ty",
		);
		fs.mkdirSync(binDir, { recursive: true });
		fs.writeFileSync(pythonPath, "#!/usr/bin/env python\n");
		fs.writeFileSync(tyPath, "#!/usr/bin/env python\n");

		const originalVenv = process.env.VIRTUAL_ENV;
		const originalConda = process.env.CONDA_PREFIX;
		delete process.env.VIRTUAL_ENV;
		delete process.env.CONDA_PREFIX;

		let tyLaunchOptions: { env?: NodeJS.ProcessEnv; cwd?: string } | undefined;
		launchLSP.mockImplementation(
			async (
				command: string,
				args: string[],
				options?: { env?: NodeJS.ProcessEnv; cwd?: string },
			) => {
				if (command === tyPath && args?.[0] === "server") {
					tyLaunchOptions = options;
					return {
						process: { killed: false } as never,
						stdin: {} as never,
						stdout: {} as never,
						stderr: {} as never,
						pid: 5679,
					};
				}
				// Simulate pi-lens's managed Pyright being visible to a bare PATH lookup.
				if (command === "pyright-langserver") {
					return {
						process: { killed: false } as never,
						stdin: {} as never,
						stdout: {} as never,
						stderr: {} as never,
						pid: 5680,
					};
				}
				throw toolNotFound(`unexpected command: ${command}`);
			},
		);

		try {
			const spawned = await PythonServer.spawn(tmp, { allowInstall: true });
			expect(spawned).toBeDefined();
			expect(tyLaunchOptions?.cwd).toBe(tmp);
			expect(tyLaunchOptions?.env?.VIRTUAL_ENV).toBe(environmentRoot);
			expect(tyLaunchOptions?.env?.PATH?.split(path.delimiter)[0]).toBe(binDir);
			expect(process.env.VIRTUAL_ENV).toBeUndefined();
			expect(ensureTool).not.toHaveBeenCalled();
			expect(
				launchLSP.mock.calls.some(
					([command]) => command === "pyright-langserver",
				),
			).toBe(false);
		} finally {
			if (originalVenv === undefined) delete process.env.VIRTUAL_ENV;
			else process.env.VIRTUAL_ENV = originalVenv;
			if (originalConda === undefined) delete process.env.CONDA_PREFIX;
			else process.env.CONDA_PREFIX = originalConda;
		}
	});

	it("prefers project-local basedpyright over PATH pyright", async () => {
		const { PythonServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-basedpyright-venv-"),
		);
		dirs.push(tmp);

		const environmentRoot = path.join(tmp, ".venv");
		const binDir = path.join(
			environmentRoot,
			process.platform === "win32" ? "Scripts" : "bin",
		);
		const pythonPath = path.join(
			binDir,
			process.platform === "win32" ? "python.exe" : "python",
		);
		const basedpyrightPath = path.join(
			binDir,
			process.platform === "win32"
				? "basedpyright-langserver.exe"
				: "basedpyright-langserver",
		);
		fs.mkdirSync(binDir, { recursive: true });
		fs.writeFileSync(pythonPath, "#!/usr/bin/env python\n");
		fs.writeFileSync(basedpyrightPath, "#!/usr/bin/env python\n");

		const originalVenv = process.env.VIRTUAL_ENV;
		const originalConda = process.env.CONDA_PREFIX;
		delete process.env.VIRTUAL_ENV;
		delete process.env.CONDA_PREFIX;

		launchLSP.mockImplementation(async (command: string) => {
			if (command === basedpyrightPath || command === "pyright-langserver") {
				return {
					process: { killed: false } as never,
					stdin: {} as never,
					stdout: {} as never,
					stderr: {} as never,
					pid: 5681,
				};
			}
			throw toolNotFound(`unexpected command: ${command}`);
		});

		try {
			const spawned = await PythonServer.spawn(tmp, { allowInstall: true });
			expect(spawned).toBeDefined();
			expect(spawned?.launchVariant).toBeUndefined();
			expect(
				launchLSP.mock.calls.some(([command]) => command === basedpyrightPath),
			).toBe(true);
			expect(
				launchLSP.mock.calls.some(
					([command]) => command === "pyright-langserver",
				),
			).toBe(false);
			expect(ensureTool).not.toHaveBeenCalled();
		} finally {
			if (originalVenv === undefined) delete process.env.VIRTUAL_ENV;
			else process.env.VIRTUAL_ENV = originalVenv;
			if (originalConda === undefined) delete process.env.CONDA_PREFIX;
			else process.env.CONDA_PREFIX = originalConda;
		}
	});

	// #4758 recurrence: the project's interpreter and the open-files mode sat
	// top level in the blob, where pyright never reads them; it pulls the
	// `python` and `python.analysis` sections and was answered `{}`. Resolved
	// through the same function the client's `workspace/configuration` handler
	// calls, so the key's SECTION is what is asserted, not its mere presence.
	it("hands pyright its interpreter under the python section it pulls (#4758)", async () => {
		const { PythonServer } = await import("../../../clients/lsp/server.js");
		const { resolveConfigurationSection } =
			await import("../../../clients/lsp/client.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-pyright-4758-"));
		dirs.push(tmp);

		const binDir = path.join(
			tmp,
			".venv",
			process.platform === "win32" ? "Scripts" : "bin",
		);
		const pythonPath = path.join(
			binDir,
			process.platform === "win32" ? "python.exe" : "python",
		);
		const pyrightPath = path.join(
			binDir,
			process.platform === "win32"
				? "pyright-langserver.exe"
				: "pyright-langserver",
		);
		fs.mkdirSync(binDir, { recursive: true });
		fs.writeFileSync(pythonPath, "#!/usr/bin/env python\n");
		fs.writeFileSync(pyrightPath, "#!/usr/bin/env python\n");
		vi.stubEnv("VIRTUAL_ENV", undefined);
		vi.stubEnv("CONDA_PREFIX", undefined);
		vi.stubEnv("UV_PROJECT_ENVIRONMENT", undefined);

		launchLSP.mockImplementation(async (command: string) => {
			if (command === pyrightPath) {
				return {
					process: { killed: false } as never,
					stdin: {} as never,
					stdout: {} as never,
					stderr: {} as never,
					pid: 5682,
				};
			}
			throw toolNotFound(`unexpected command: ${command}`);
		});

		try {
			const spawned = await PythonServer.spawn(tmp, { allowInstall: false });

			expect(spawned).toBeDefined();
			expect(
				resolveConfigurationSection(spawned?.initialization, "python"),
			).toEqual({
				pythonPath,
				analysis: { diagnosticMode: "openFilesOnly" },
			});
			expect(
				resolveConfigurationSection(spawned?.initialization, "python.analysis"),
			).toEqual({ diagnosticMode: "openFilesOnly" });
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("prefers a locally-found pyright over ty (opt-in fallback never wins when pyright is available)", async () => {
		const { PythonServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-pyright-over-ty-"),
		);
		dirs.push(tmp);

		launchLSP.mockImplementation(async (command: string) => {
			if (command === "pyright-langserver") {
				return {
					process: { killed: false } as never,
					stdin: {} as never,
					stdout: {} as never,
					stderr: {} as never,
					pid: 4321,
				};
			}
			throw toolNotFound(`unexpected command: ${command}`);
		});

		const spawned = await PythonServer.spawn(tmp, { allowInstall: true });

		expect(spawned).toBeDefined();
		expect(ensureTool).not.toHaveBeenCalled();
		expect(launchLSP.mock.calls.some(([command]) => command === "ty")).toBe(
			false,
		);
	});

	it("falls back to the file directory for standalone python files", async () => {
		const { PythonJediServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-python-filedir-"),
		);
		dirs.push(tmp);

		const file = path.join(tmp, "scripts", "tool.py");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "print('ok')\n");

		await expect(PythonJediServer.root(file)).resolves.toBe(path.dirname(file));
	});

	it("launches taplo LSP from managed taplo install", async () => {
		const { TomlServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-taplo-lsp-"));
		dirs.push(tmp);

		ensureTool.mockResolvedValue(path.join(tmp, "bin", "taplo.exe"));
		launchLSP.mockImplementation(async (command: string) => {
			// Only the managed path: a suffix match also caught the project
			// candidate `node_modules\.bin\taplo.exe` on Windows (#5410 F1).
			if (command === path.join(tmp, "bin", "taplo.exe")) {
				return {
					process: { killed: false } as never,
					stdin: {} as never,
					stdout: {} as never,
					stderr: {} as never,
					pid: 4321,
				};
			}
			throw toolNotFound(`unexpected command: ${command}`);
		});

		const spawned = await TomlServer.spawn(tmp, { allowInstall: true });

		expect(spawned).toBeDefined();
		expect(ensureTool).toHaveBeenCalledWith("taplo");
		expect(launchLSP).toHaveBeenCalledWith(
			path.join(tmp, "bin", "taplo.exe"),
			["lsp", "stdio"],
			expect.objectContaining({ cwd: tmp }),
		);
	});

	it("prefers kotlin-lsp before kotlin-language-server", async () => {
		const { KotlinServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-kotlin-cli-"));
		dirs.push(tmp);

		launchLSP.mockImplementation(async (command: string) => {
			if (command === "kotlin-lsp") {
				return {
					process: { killed: false } as never,
					stdin: {} as never,
					stdout: {} as never,
					stderr: {} as never,
					pid: 2468,
				};
			}
			throw toolNotFound(`unexpected command: ${command}`);
		});

		const spawned = await KotlinServer.spawn(tmp, { allowInstall: true });
		expect(spawned).toBeDefined();
		expect(launchLSP.mock.calls[0]?.[0]).toBe("kotlin-lsp");
	});

	// #3400: KotlinServer had PATH-only candidates, so a box without either
	// command had no managed fallback and the nightly `kotlin` row stayed
	// `ensureTool(kotlin-language-server) -> UNAVAILABLE`.
	it("launches kotlin-language-server from the managed install when no PATH candidate exists", async () => {
		const { KotlinServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-kotlin-managed-"),
		);
		dirs.push(tmp);
		const managed = path.join(tmp, "bin", "kotlin-language-server");

		ensureTool.mockResolvedValue(managed);
		launchLSP.mockImplementation(async (command: string) => {
			if (command === managed) {
				return {
					process: { killed: false } as never,
					stdin: {} as never,
					stdout: {} as never,
					stderr: {} as never,
					pid: 1357,
				};
			}
			throw toolNotFound(`unexpected command: ${command}`);
		});

		const spawned = await KotlinServer.spawn(tmp, { allowInstall: true });

		expect(spawned).toBeDefined();
		expect(ensureTool).toHaveBeenCalledWith("kotlin-language-server");
		expect(launchLSP).toHaveBeenLastCalledWith(
			managed,
			[],
			expect.objectContaining({ cwd: tmp }),
		);
	});

	it("launches zls from managed install when direct command is unavailable", async () => {
		const { ZigServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-zls-managed-"));
		dirs.push(tmp);

		ensureTool.mockResolvedValue(path.join(tmp, "bin", "zls.exe"));
		launchLSP.mockImplementation(async (command: string) => {
			if (command === "zls") {
				throw toolNotFound();
			}
			if (command.endsWith(path.join("bin", "zls.exe"))) {
				return {
					process: { killed: false } as never,
					stdin: {} as never,
					stdout: {} as never,
					stderr: {} as never,
					pid: 9753,
				};
			}
			throw toolNotFound(`unexpected command: ${command}`);
		});

		const spawned = await ZigServer.spawn(tmp, { allowInstall: true });
		expect(spawned).toBeDefined();
		expect(ensureTool).toHaveBeenCalledWith("zls");
	});

	// --- Deno / TypeScript disambiguation ---

	it("TypeScript server yields to Deno when deno.json is present", async () => {
		const { TypeScriptServer, LSP_ROOT_DECLINED } =
			await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-deno-ts-"));
		dirs.push(tmp);

		const src = path.join(tmp, "src");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(tmp, "deno.json"), '{"name":"proj"}');
		fs.writeFileSync(path.join(src, "main.ts"), "const x: number = 1;\n");

		const root = await TypeScriptServer.root(path.join(src, "main.ts"));
		expect(root).toBe(LSP_ROOT_DECLINED);
	});

	it("TypeScript server yields to Deno when deno.jsonc is present", async () => {
		const { TypeScriptServer, LSP_ROOT_DECLINED } =
			await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-deno-jsonc-"));
		dirs.push(tmp);

		fs.writeFileSync(path.join(tmp, "deno.jsonc"), "// deno\n{}");
		fs.writeFileSync(path.join(tmp, "mod.ts"), "export default {};\n");

		const root = await TypeScriptServer.root(path.join(tmp, "mod.ts"));
		expect(root).toBe(LSP_ROOT_DECLINED);
	});

	it("TypeScript server skips loose pi agent extension files without project markers", async () => {
		const previousHome = process.env.HOME;
		const previousUserProfile = process.env.USERPROFILE;
		const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-home-"));
		dirs.push(fakeHome);
		process.env.HOME = fakeHome;
		process.env.USERPROFILE = fakeHome;
		vi.resetModules();
		try {
			const { TypeScriptServer } =
				await import("../../../clients/lsp/server.js");
			const file = path.join(
				fakeHome,
				".pi",
				"agent",
				"extensions",
				"kitty-keyboard-toggle.ts",
			);
			const root = await TypeScriptServer.root(file);
			expect(root).toBeUndefined();
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			if (previousUserProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = previousUserProfile;
			vi.resetModules();
		}
	});

	it("TypeScript server still claims TS files with package.json and no deno config", async () => {
		const { TypeScriptServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-ts-no-deno-"));
		dirs.push(tmp);

		const src = path.join(tmp, "src");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(tmp, "package.json"), '{"name":"proj"}');
		fs.writeFileSync(path.join(src, "main.ts"), "const x: number = 1;\n");

		const root = await TypeScriptServer.root(path.join(src, "main.ts"));
		expect(root).toBe(tmp);
	});

	// --- Python venv detection ---

	it("detectPythonVenv finds .venv at project root", async () => {
		const { detectPythonVenv } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-venv-dot-"));
		dirs.push(tmp);

		const pythonPath =
			process.platform === "win32"
				? path.join(tmp, ".venv", "Scripts", "python.exe")
				: path.join(tmp, ".venv", "bin", "python");
		fs.mkdirSync(path.dirname(pythonPath), { recursive: true });
		fs.writeFileSync(pythonPath, "#!/usr/bin/env python\n");

		const origVENV = process.env.VIRTUAL_ENV;
		const origCONDA = process.env.CONDA_PREFIX;
		delete process.env.VIRTUAL_ENV;
		delete process.env.CONDA_PREFIX;
		try {
			expect(await detectPythonVenv(tmp)).toBe(pythonPath);
		} finally {
			if (origVENV !== undefined) process.env.VIRTUAL_ENV = origVENV;
			if (origCONDA !== undefined) process.env.CONDA_PREFIX = origCONDA;
		}
	});

	it("detectPythonVenv picks up CONDA_PREFIX when VIRTUAL_ENV is absent", async () => {
		const { detectPythonVenv } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-conda-"));
		dirs.push(tmp);

		const condaEnv = path.join(tmp, "conda-env");
		const pythonPath =
			process.platform === "win32"
				? path.join(condaEnv, "Scripts", "python.exe")
				: path.join(condaEnv, "bin", "python");
		fs.mkdirSync(path.dirname(pythonPath), { recursive: true });
		fs.writeFileSync(pythonPath, "#!/usr/bin/env python\n");

		const origVENV = process.env.VIRTUAL_ENV;
		const origCONDA = process.env.CONDA_PREFIX;
		delete process.env.VIRTUAL_ENV;
		process.env.CONDA_PREFIX = condaEnv;
		try {
			expect(await detectPythonVenv(tmp)).toBe(pythonPath);
		} finally {
			if (origVENV !== undefined) process.env.VIRTUAL_ENV = origVENV;
			if (origCONDA !== undefined) process.env.CONDA_PREFIX = origCONDA;
			else delete process.env.CONDA_PREFIX;
		}
	});

	it("detectPythonVenv prefers VIRTUAL_ENV over .venv at project root", async () => {
		const { detectPythonVenv } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-venv-prio-"));
		dirs.push(tmp);

		const externalEnv = path.join(tmp, "external-env");
		const externalPython =
			process.platform === "win32"
				? path.join(externalEnv, "Scripts", "python.exe")
				: path.join(externalEnv, "bin", "python");
		const localPython =
			process.platform === "win32"
				? path.join(tmp, ".venv", "Scripts", "python.exe")
				: path.join(tmp, ".venv", "bin", "python");

		fs.mkdirSync(path.dirname(externalPython), { recursive: true });
		fs.mkdirSync(path.dirname(localPython), { recursive: true });
		fs.writeFileSync(externalPython, "#!/usr/bin/env python\n");
		fs.writeFileSync(localPython, "#!/usr/bin/env python\n");

		const origVENV = process.env.VIRTUAL_ENV;
		const origCONDA = process.env.CONDA_PREFIX;
		process.env.VIRTUAL_ENV = externalEnv;
		delete process.env.CONDA_PREFIX;
		try {
			expect(await detectPythonVenv(tmp)).toBe(externalPython);
		} finally {
			if (origVENV !== undefined) process.env.VIRTUAL_ENV = origVENV;
			else delete process.env.VIRTUAL_ENV;
			if (origCONDA !== undefined) process.env.CONDA_PREFIX = origCONDA;
		}
	});

	it("detectPythonVenv returns undefined when no venv exists", async () => {
		const { detectPythonVenv } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-no-venv-"));
		dirs.push(tmp);

		const origVENV = process.env.VIRTUAL_ENV;
		const origCONDA = process.env.CONDA_PREFIX;
		delete process.env.VIRTUAL_ENV;
		delete process.env.CONDA_PREFIX;
		try {
			expect(await detectPythonVenv(tmp)).toBeUndefined();
		} finally {
			if (origVENV !== undefined) process.env.VIRTUAL_ENV = origVENV;
			if (origCONDA !== undefined) process.env.CONDA_PREFIX = origCONDA;
		}
	});

	it("PythonJediServer passes workspace environmentPath when venv is detected", async () => {
		const { PythonJediServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-jedi-venv-"));
		dirs.push(tmp);

		const pythonPath =
			process.platform === "win32"
				? path.join(tmp, ".venv", "Scripts", "python.exe")
				: path.join(tmp, ".venv", "bin", "python");
		fs.mkdirSync(path.dirname(pythonPath), { recursive: true });
		fs.writeFileSync(pythonPath, "#!/usr/bin/env python\n");

		const origVENV = process.env.VIRTUAL_ENV;
		const origCONDA = process.env.CONDA_PREFIX;
		delete process.env.VIRTUAL_ENV;
		delete process.env.CONDA_PREFIX;

		launchLSP.mockResolvedValue({
			process: { killed: false } as never,
			stdin: {} as never,
			stdout: {} as never,
			stderr: {} as never,
			pid: 1111,
		});

		try {
			const spawned = await PythonJediServer.spawn(tmp);
			expect(spawned).toBeDefined();
			expect(spawned?.initialization).toMatchObject({
				workspace: { environmentPath: pythonPath },
			});
		} finally {
			if (origVENV !== undefined) process.env.VIRTUAL_ENV = origVENV;
			if (origCONDA !== undefined) process.env.CONDA_PREFIX = origCONDA;
		}
	});

	it("PythonJediServer launches from the project's own venv before the managed install (#4638)", async () => {
		const { PythonJediServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-jedi-project-env-"),
		);
		dirs.push(tmp);
		const binDir = venvBinDir(tmp);
		const jediPath = venvTool(binDir, "jedi-language-server");
		const pythonPath = venvPython(binDir);
		fs.mkdirSync(binDir, { recursive: true });
		for (const executable of [jediPath, pythonPath]) {
			fs.writeFileSync(executable, "#!/usr/bin/env bash\nexit 0\n");
			fs.chmodSync(executable, 0o755);
		}
		fs.writeFileSync(
			path.join(tmp, "pyproject.toml"),
			'[project]\nname = "demo"\nrequires-python = ">=3.14"\n',
		);

		// Self-contained (#4638, #4589): the project tier needs trust and an
		// ambient Python environment would outrank it, so the case states both
		// through the harness seams and restores them.
		const { setProjectTrustState } =
			await import("../../../clients/project-trust.js");
		setProjectTrustState("trusted");
		vi.stubEnv("VIRTUAL_ENV", undefined);
		vi.stubEnv("CONDA_PREFIX", undefined);
		vi.stubEnv("UV_PROJECT_ENVIRONMENT", undefined);

		launchLSP.mockClear();
		launchLSP.mockResolvedValue({
			process: { killed: false } as never,
			stdin: {} as never,
			stdout: {} as never,
			stderr: {} as never,
			pid: 2222,
		});

		try {
			const spawned = await PythonJediServer.spawn(tmp);

			expect(spawned?.initialization).toMatchObject({
				workspace: { environmentPath: pythonPath },
			});
			expect(launchLSP).toHaveBeenCalledTimes(1);
			const [command, , options] = launchLSP.mock.calls[0] as [
				string,
				string[],
				{ cwd?: string; env?: NodeJS.ProcessEnv },
			];
			expect(command).toBe(jediPath);
			expect(options.cwd).toBe(tmp);
			expect(options.env?.VIRTUAL_ENV).toBe(path.join(tmp, ".venv"));
			expect(String(options.env?.PATH).split(path.delimiter)[0]).toBe(binDir);
			expect(ensureTool).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllEnvs();
			setProjectTrustState("trusted");
		}
	});

	it("falls through to the PATH tier once every project candidate fails (#4638 review)", async () => {
		const { PythonJediServer } = await import("../../../clients/lsp/server.js");
		const { setProjectTrustState } =
			await import("../../../clients/project-trust.js");
		const { getDegradationSummary, resetDegradationLedger } =
			await import("../../../clients/degradation-ledger.js");
		const { detectPythonEnvironment, pythonEnvironmentToolCandidates } =
			await import("../../../clients/python-environment.js");
		const { setPlatform } = await import("../../support/platform-stub.js");

		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-jedi-launch-throw-"),
		);
		dirs.push(tmp);

		const realPlatform = process.platform;
		// Lane-independent (#4638 Windows leg): the Windows ladder — `.exe`,
		// `.cmd`, then the plain shim — is exercised on every host, so a macOS or
		// Linux run fails too if the fallback stops falling through after the
		// project tier throws. Each spelling is a different binary, so re-entering
		// the same venv ladder is intended; the fallback begins after the LAST one.
		setPlatform("win32");
		try {
			// The ambient channels outrank the project `.venv`, so they are stubbed
			// BEFORE the first detection: a developer shell with an active
			// `VIRTUAL_ENV` must not decide this case (#4638 r3 N8).
			vi.stubEnv("VIRTUAL_ENV", undefined);
			vi.stubEnv("CONDA_PREFIX", undefined);
			vi.stubEnv("UV_PROJECT_ENVIRONMENT", undefined);
			const binDir = venvBinDir(tmp);
			fs.mkdirSync(binDir, { recursive: true });
			for (const name of ["jedi-language-server", "python"]) {
				const target = venvTool(binDir, name);
				fs.writeFileSync(target, "#!/usr/bin/env bash\nexit 0\n");
				fs.chmodSync(target, 0o755);
			}

			const environment = await detectPythonEnvironment(tmp);
			expect(environment?.source).toBe("project-dot-venv");
			const projectCandidates = pythonEnvironmentToolCandidates(
				environment,
				"jedi-language-server",
			);
			expect(projectCandidates).toHaveLength(3);
			// A real install writes every shim of the ladder.
			for (const candidate of projectCandidates) {
				fs.writeFileSync(candidate, "#!/usr/bin/env bash\nexit 0\n");
				fs.chmodSync(candidate, 0o755);
			}

			setProjectTrustState("trusted");
			resetDegradationLedger();
			launchLSP.mockClear();
			// Every project candidate fails with something that is not "tool not
			// found"; `resolveAndLaunch` then re-raises the runtime failure, which
			// must not end the attempt.
			for (const _candidate of projectCandidates) {
				launchLSP.mockRejectedValueOnce(
					new Error("project interpreter is unusable"),
				);
			}
			launchLSP.mockResolvedValueOnce({
				process: { killed: false } as never,
				stdin: {} as never,
				stdout: {} as never,
				stderr: {} as never,
				pid: 4444,
			});

			const spawned = await PythonJediServer.spawn(tmp);

			expect(spawned).toBeDefined();
			const commands = launchLSP.mock.calls.map((call) => call[0]);
			// Derived from the production ladder, never hard-coded: the project
			// candidates in order, then the managed/PATH tier's bare command.
			expect(commands.slice(0, projectCandidates.length)).toEqual(
				projectCandidates,
			);
			expect(commands[projectCandidates.length]).toBe("jedi-language-server");
			expect(getDegradationSummary().map((entry) => entry.kind)).toContain(
				"python-project-launch-failed",
			);
		} finally {
			setPlatform(realPlatform);
			vi.unstubAllEnvs();
			setProjectTrustState("trusted");
		}
	});

	it("the fallback cannot resolve the failed project binary through PATH (#4638 r3 N5)", async () => {
		// Recurrence: the fallback reused the venv-augmented environment, so its
		// bare `jedi-language-server` resolved the SAME executable-but-failing shim
		// the project tier had just thrown on, `spawn` rejected, and a working host
		// copy later on PATH was never tried.
		const { PythonJediServer } = await import("../../../clients/lsp/server.js");
		const { setProjectTrustState } =
			await import("../../../clients/project-trust.js");
		const { detectPythonEnvironment, pythonEnvironmentToolCandidates } =
			await import("../../../clients/python-environment.js");

		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-jedi-broken-shim-"),
		);
		dirs.push(tmp);
		const binDir = venvBinDir(tmp);
		fs.mkdirSync(binDir, { recursive: true });
		for (const name of ["jedi-language-server", "python"]) {
			fs.writeFileSync(venvTool(binDir, name), "#!/usr/bin/env bash\nexit 0\n");
			fs.chmodSync(venvTool(binDir, name), 0o755);
		}
		const hostBin = path.join(tmp, "host-bin");
		fs.mkdirSync(hostBin, { recursive: true });
		const hostShim = venvTool(hostBin, "jedi-language-server");
		fs.writeFileSync(hostShim, "#!/usr/bin/env bash\nexit 0\n");
		fs.chmodSync(hostShim, 0o755);

		setProjectTrustState("trusted");
		vi.stubEnv("VIRTUAL_ENV", undefined);
		vi.stubEnv("CONDA_PREFIX", undefined);
		vi.stubEnv("UV_PROJECT_ENVIRONMENT", undefined);
		const environment = await detectPythonEnvironment(tmp);
		const projectCandidates = pythonEnvironmentToolCandidates(
			environment,
			"jedi-language-server",
		);
		getToolEnvironment.mockResolvedValueOnce({ PATH: hostBin });
		launchLSP.mockClear();
		for (const _candidate of projectCandidates) {
			launchLSP.mockRejectedValueOnce(
				new Error("jedi-language-server exited immediately with code 127"),
			);
		}
		launchLSP.mockResolvedValueOnce({
			process: { killed: false } as never,
			stdin: {} as never,
			stdout: {} as never,
			stderr: {} as never,
			pid: 5555,
		});

		try {
			const spawned = await PythonJediServer.spawn(tmp);

			expect(spawned).toBeDefined();
			const [command, , options] = launchLSP.mock.calls.at(-1) as [
				string,
				string[],
				{ env?: NodeJS.ProcessEnv },
			];
			expect(command).toBe("jedi-language-server");
			const entries = String(options.env?.PATH).split(path.delimiter);
			expect(entries).not.toContain(binDir);
			expect(options.env?.VIRTUAL_ENV).toBeUndefined();
			// `launchLSP` resolves a bare command by the first executable of that
			// name along `env.PATH`; walk the fallback's PATH the same way.
			const firstOnPath = entries
				.map((entry) => venvTool(entry, command))
				.find((candidate) => fs.existsSync(candidate));
			expect(firstOnPath).toBe(hostShim);
		} finally {
			vi.unstubAllEnvs();
			setProjectTrustState("trusted");
		}
	});

	it("PythonJediServer falls back to the managed install when the project venv is untrusted (#4638)", async () => {
		const { PythonJediServer } = await import("../../../clients/lsp/server.js");
		const { setProjectTrustState } =
			await import("../../../clients/project-trust.js");
		const { detectPythonTargetVersion } =
			await import("../../../clients/python-environment.js");
		const { getDegradationSummary, resetDegradationLedger } =
			await import("../../../clients/degradation-ledger.js");

		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-jedi-untrusted-"),
		);
		dirs.push(tmp);
		const binDir = venvBinDir(tmp);
		fs.mkdirSync(binDir, { recursive: true });
		for (const name of ["jedi-language-server", "python"]) {
			fs.writeFileSync(venvTool(binDir, name), "#!/usr/bin/env bash\nexit 0\n");
			fs.chmodSync(venvTool(binDir, name), 0o755);
		}
		fs.writeFileSync(
			path.join(tmp, "pyproject.toml"),
			'[project]\nname = "demo"\nrequires-python = ">=3.14"\n',
		);

		vi.stubEnv("VIRTUAL_ENV", undefined);
		vi.stubEnv("CONDA_PREFIX", undefined);
		vi.stubEnv("UV_PROJECT_ENVIRONMENT", undefined);

		resetDegradationLedger();
		setProjectTrustState("unknown");
		launchLSP.mockClear();
		launchLSP.mockResolvedValue({
			process: { killed: false } as never,
			stdin: {} as never,
			stdout: {} as never,
			stderr: {} as never,
			pid: 3333,
		});

		try {
			const spawned = await PythonJediServer.spawn(tmp);

			expect(spawned).toBeDefined();
			const [command, , options] = launchLSP.mock.calls[0] as [
				string,
				string[],
				{ cwd?: string; env?: NodeJS.ProcessEnv },
			];
			expect(command).toBe("jedi-language-server");
			expect(options.env?.VIRTUAL_ENV).toBeUndefined();
			expect(getDegradationSummary().map((entry) => entry.kind)).toContain(
				"trust-refusal",
			);
			// The declaration is read independently of trust, so the compile drop
			// still applies to a project whose interpreter pi-lens refuses.
			await expect(
				detectPythonTargetVersion(path.join(tmp, "app.py"), path.dirname(tmp)),
			).resolves.toMatchObject({ major: 3, minor: 14 });
		} finally {
			vi.unstubAllEnvs();
			setProjectTrustState("trusted");
		}
	});

	it("pythonEnvironmentToolCandidates offers the Windows shim order without a platform skip (#4638)", async () => {
		const { pythonEnvironmentToolCandidates } =
			await import("../../../clients/python-environment.js");
		const { withPlatform } = await import("../../support/platform-stub.js");

		const root = path.join("/fixture", ".venv");
		const binDir = path.join(root, "Scripts");
		// `withPlatform` captures the real platform BEFORE stubbing, so the stub
		// cannot leak `win32` into a later case in the same worker.
		withPlatform("win32", () => {
			expect(
				pythonEnvironmentToolCandidates(
					{
						root,
						binDir,
						pythonPath: path.join(binDir, "python.exe"),
						source: "project-dot-venv" as const,
					},
					"jedi-language-server",
				),
			).toEqual([
				path.join(binDir, "jedi-language-server.exe"),
				path.join(binDir, "jedi-language-server.cmd"),
				path.join(binDir, "jedi-language-server"),
			]);
		});
		// A bare environment offers nothing: the bare command stays the fallback.
		expect(
			pythonEnvironmentToolCandidates(undefined, "jedi-language-server"),
		).toEqual([]);
	});

	describe("rust-analyzer force-reinstall", () => {
		const MANAGED =
			process.platform === "win32"
				? String.raw`C:\Users\test\.pi-lens\bin\rust-analyzer.exe`
				: "/home/test/.pi-lens/bin/rust-analyzer";

		it("triggers force-reinstall after two PATH-resolved launch failures", async () => {
			const { RustServer } = await import("../../../clients/lsp/server.js");
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-rust-force-"));
			dirs.push(tmp);

			const calls: string[] = [];

			launchLSP.mockImplementation(async (command: string) => {
				calls.push(`launch(${command})`);
				if (calls.length <= 2) {
					throw Object.assign(new Error("tool not found"), {
						kind: "tool-not-found",
					});
				}
				if (command === "rust-analyzer") {
					throw Object.assign(new Error("tool not found"), {
						kind: "tool-not-found",
					});
				}
				if (command === MANAGED) {
					return {
						process: { killed: false } as never,
						stdin: {} as never,
						stdout: {} as never,
						stderr: {} as never,
						pid: 9999,
					};
				}
				throw toolNotFound(`unexpected: ${command} (call #${calls.length})`);
			});

			ensureTool.mockImplementation(
				async (_id: string, opts?: { forceReinstall?: boolean }) => {
					calls.push(`ensure(${opts?.forceReinstall ? "force" : "normal"})`);
					if (opts?.forceReinstall) return MANAGED;
					return "rust-analyzer";
				},
			);

			try {
				const spawned = await RustServer.spawn(tmp, {
					allowInstall: true,
				});

				expect(spawned).toBeDefined();
				expect(ensureTool).toHaveBeenCalledWith("rust-analyzer", {
					forceReinstall: true,
				});
				expect(launchLSP).toHaveBeenCalledWith(
					MANAGED,
					expect.any(Array),
					expect.objectContaining({ cwd: tmp }),
				);
			} catch (err) {
				// eslint-disable-next-line no-console
				console.error("Calls:", JSON.stringify(calls, null, 2));
				throw err;
			}
		});

		it("does not force-reinstall when path is already absolute", async () => {
			const { RustServer } = await import("../../../clients/lsp/server.js");
			const tmp = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-rust-no-force-"),
			);
			dirs.push(tmp);

			// Step 1: PATH candidate fails
			// Step 3: absolute path launch also fails → throws (no force-reinstall)
			launchLSP.mockImplementation(async () => {
				throw new Error("exit code 1");
			});

			// ensureTool returns an absolute path (simulates already-managed binary)
			ensureTool.mockResolvedValue(MANAGED);

			// resolveAndLaunch throws when all methods fail, including absolute-path
			// managed installs. That propagates through RustServer.spawn.
			await expect(
				RustServer.spawn(tmp, { allowInstall: true }),
			).rejects.toThrow("exit code 1");

			// ensureTool should NOT have been called with forceReinstall
			const forceCalls = ensureTool.mock.calls.filter(
				([, opts]) =>
					(opts as { forceReinstall?: boolean } | undefined)?.forceReinstall ===
					true,
			);
			expect(forceCalls).toHaveLength(0);
		});
	});
});

describe("heavy workspace servers do not fall back to per-file dirs (#201)", () => {
	it("RustServer.root → undefined when no Cargo manifest exists", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-rust-nomanifest-"),
		);
		dirs.push(tmp);
		const file = path.join(tmp, "src", "main.rs");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "fn main() {}\n");

		// Previously fell back to FileDirRoot (the file's dir) → one rust-analyzer
		// per directory while scaffolding. Now no manifest ⇒ no spawn.
		await expect(RustServer.root(file)).resolves.toBeUndefined();
	});

	it("RustServer.root → the crate root when a Cargo.toml exists", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-rust-manifest-"),
		);
		dirs.push(tmp);
		const file = path.join(tmp, "src", "main.rs");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(path.join(tmp, "Cargo.toml"), '[package]\nname = "x"\n');
		fs.writeFileSync(file, "fn main() {}\n");

		await expect(RustServer.root(file)).resolves.toBe(tmp);
	});

	// C# is intentionally NOT changed here (#201): its markers are matched by
	// exact filename, so `.csproj` never matches a real `Foo.csproj` and C# still
	// depends on the FileDirRoot fallback. See the standalone-csharp test above.
});

describe("monorepo root hoisting (#1671)", () => {
	const originalCwd = process.cwd();

	afterEach(() => {
		process.chdir(originalCwd);
	});

	it("RustServer.root hoists every crate in a Cargo workspace to the shared workspace root", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-cargo-ws-"));
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			'[workspace]\nmembers = ["crate-a", "crate-b", "crate-c"]\n',
		);
		const crateFiles: string[] = [];
		for (const crate of ["crate-a", "crate-b", "crate-c"]) {
			const crateDir = path.join(tmp, crate);
			fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
			fs.writeFileSync(
				path.join(crateDir, "Cargo.toml"),
				`[package]\nname = "${crate}"\n`,
			);
			const file = path.join(crateDir, "src", "lib.rs");
			fs.writeFileSync(file, "pub fn x() {}\n");
			crateFiles.push(file);
		}

		const roots = await Promise.all(crateFiles.map((f) => RustServer.root(f)));
		// N heavy servers where 1 suffices is exactly the memory/process cost #1671
		// is closing: every crate must resolve to the same workspace root.
		expect(new Set(roots).size).toBe(1);
		expect(roots[0]).toBe(tmp);
	});

	// #2556 RECURRENCE GUARDED: the member test read `path.relative(parent,
	// child).startsWith("..")`, so a workspace member directory named `..crate`
	// (inside the workspace) was read as outside it and kept a root of its own.
	// #4993 review: the fixture carries `setupTestEnvironment`'s shared `.git`
	// marker, so it is its own project root and root discovery cannot adopt a
	// marker above the tmp root (AGENTS.md shape 73).
	it("RustServer.root hoists a member directory with a ..-prefixed name (#2556)", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const env = setupTestEnvironment("pi-lens-cargo-dots-");
		try {
			const tmp = env.tmpDir;
			fs.writeFileSync(
				path.join(tmp, "Cargo.toml"),
				'[workspace]\nmembers = ["..crate"]\n',
			);
			const crateDir = path.join(tmp, "..crate");
			fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
			fs.writeFileSync(
				path.join(crateDir, "Cargo.toml"),
				'[package]\nname = "dots"\n',
			);
			const file = path.join(crateDir, "src", "lib.rs");
			fs.writeFileSync(file, "pub fn x() {}\n");

			await expect(RustServer.root(file)).resolves.toBe(tmp);
		} finally {
			env.cleanup();
		}
	});

	// #5521: the memo cap is (steps + 1) x (path length + 1) > 2,000,000 cells.
	// The old fixture reached it with a matching literal glob, i.e. a
	// 1,415-character member path (708 nested directories) that macOS PATH_MAX
	// (1024) rejects with ENAMETOOLONG. Steps cost one per pattern character
	// and Cargo's dialect cannot match a long pattern against a short path
	// (`**` never matches, `*` cannot repeat), so this fixture keeps the member
	// path short (60 directories, 119 characters) and gives the glob 20,000
	// steps instead. The matcher's own over-cap `false` on a matching literal is
	// pinned path-free by tests/clients/path-utils.test.ts ("declines over-cap
	// matching literals").
	const capFixture = () => {
		const parts = Array.from({ length: 60 }, () => "a");
		return { parts, relative: parts.join("/") };
	};
	const buildCapWorkspace = (
		prefix: string,
		parts: string[],
		pattern: string,
	) => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		dirs.push(tmp);
		const crateDir = path.join(tmp, ...parts);
		const file = path.join(crateDir, "src", "lib.rs");
		// Recurrence prevented: #5521, a fixture path past macOS PATH_MAX (1024)
		// that only a Linux/Windows runner could create.
		expect(file.length).toBeLessThan(1024);
		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			`[workspace]\nmembers = ["${pattern}"]\n`,
		);
		fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(crateDir, "Cargo.toml"),
			'[package]\nname = "deep"\n',
		);
		fs.writeFileSync(file, "pub fn x() {}\n");
		return { tmp, crateDir, file };
	};

	it("hoists the capped-member layout when its glob is a short literal (#5521 control)", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const { parts, relative } = capFixture();
		const { tmp, file } = buildCapWorkspace(
			"pi-lens-cargo-fit-",
			parts,
			relative,
		);

		await expect(RustServer.root(file)).resolves.toBe(tmp);
	});

	it("records a capped member glob through the Cargo consumer", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const { parts } = capFixture();
		const pattern = "z".repeat(20_000);
		const { crateDir, file } = buildCapWorkspace(
			"pi-lens-cargo-cap-",
			parts,
			pattern,
		);

		// The same layout as the control cell with the glob swapped for one past
		// the cap: the crate is not claimed, so it roots at itself, and the cap is
		// recorded with the pattern length as its subject.
		await expect(RustServer.root(file)).resolves.toBe(crateDir);
		expect(getDegradationSummary()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "workspace-glob-cap",
					latestReasons: [
						expect.objectContaining({ subject: String(pattern.length) }),
					],
				}),
			]),
		);
	});

	it("RustServer.root hoists to the workspace root even when Cargo.toml opens with a UTF-8 BOM (#2498/#2520 round 2, F4)", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-cargo-bom-"));
		dirs.push(tmp);

		// A BOM before `[workspace]` is valid Cargo.toml (rust-lang/cargo#2031).
		// `﻿` is inside ECMAScript's `\s` class, so the OLD hand-rolled
		// `/^\s*\[workspace\]/m` regex this walk-up used to carry (pre-#2498)
		// matched it; `extractTomlTableSection`'s own anchor is `[ \t]*`, which
		// does not, so routing detection through the shared reader without
		// stripping the BOM first silently regressed a manifest shape the old
		// code happened to accept.
		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			'﻿[workspace]\nmembers = ["crate-a"]\n',
		);
		const crateDir = path.join(tmp, "crate-a");
		fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(crateDir, "Cargo.toml"),
			'[package]\nname = "crate-a"\n',
		);
		const file = path.join(crateDir, "src", "lib.rs");
		fs.writeFileSync(file, "pub fn x() {}\n");

		await expect(RustServer.root(file)).resolves.toBe(tmp);
	});

	it("RustServer.root leaves a crate outside the workspace's members table crate-rooted", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-cargo-nonmember-"),
		);
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			'[workspace]\nmembers = ["crate-a"]\n',
		);
		const memberDir = path.join(tmp, "crate-a");
		fs.mkdirSync(path.join(memberDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(memberDir, "Cargo.toml"),
			'[package]\nname = "crate-a"\n',
		);
		const memberFile = path.join(memberDir, "src", "lib.rs");
		fs.writeFileSync(memberFile, "pub fn x() {}\n");

		// standalone-tool sits next to the workspace but is never listed in
		// `members` — cargo itself does not build it as part of the workspace, so
		// pi-lens must not spawn a shared rust-analyzer root that merges it in.
		const nonMemberDir = path.join(tmp, "standalone-tool");
		fs.mkdirSync(path.join(nonMemberDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(nonMemberDir, "Cargo.toml"),
			'[package]\nname = "standalone-tool"\n',
		);
		const nonMemberFile = path.join(nonMemberDir, "src", "lib.rs");
		fs.writeFileSync(nonMemberFile, "pub fn y() {}\n");

		await expect(RustServer.root(memberFile)).resolves.toBe(tmp);
		await expect(RustServer.root(nonMemberFile)).resolves.toBe(nonMemberDir);
	});

	it("RustServer.root does not hoist a workspace root above the session cwd", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-cargo-ceil-"));
		dirs.push(tmp);

		const workspaceDir = path.join(tmp, "workspace");
		fs.mkdirSync(workspaceDir, { recursive: true });
		fs.writeFileSync(
			path.join(workspaceDir, "Cargo.toml"),
			'[workspace]\nmembers = ["crates/foo"]\n',
		);
		const crateDir = path.join(workspaceDir, "crates", "foo");
		fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(crateDir, "Cargo.toml"),
			'[package]\nname = "foo"\n',
		);
		const file = path.join(crateDir, "src", "main.rs");
		fs.writeFileSync(file, "fn main() {}\n");

		// Session started narrower than the workspace: cwd IS the crate root, so
		// there is no room to hoist upward without crossing the session boundary.
		process.chdir(crateDir);

		await expect(RustServer.root(file)).resolves.toBe(crateDir);
	});

	it("RustServer.root ignores a commented-out members entry even though the crate still exists on disk (#2473 review round 2, F1)", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-cargo-commented-member-"),
		);
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			[
				"[workspace]",
				"members = [",
				'    "crate-a",',
				'    # "crate-b",',
				"]",
			].join("\n"),
		);
		const crateAFile = path.join(tmp, "crate-a", "src", "lib.rs");
		fs.mkdirSync(path.dirname(crateAFile), { recursive: true });
		fs.writeFileSync(
			path.join(tmp, "crate-a", "Cargo.toml"),
			'[package]\nname = "crate-a"\n',
		);
		fs.writeFileSync(crateAFile, "pub fn x() {}\n");

		// crate-b physically exists on disk but its `members` entry is
		// commented out — it must stay independently rooted, not get swept
		// into the workspace's shared rust-analyzer root.
		const crateBFile = path.join(tmp, "crate-b", "src", "lib.rs");
		fs.mkdirSync(path.dirname(crateBFile), { recursive: true });
		fs.writeFileSync(
			path.join(tmp, "crate-b", "Cargo.toml"),
			'[package]\nname = "crate-b"\n',
		);
		fs.writeFileSync(crateBFile, "pub fn y() {}\n");

		await expect(RustServer.root(crateAFile)).resolves.toBe(tmp);
		await expect(RustServer.root(crateBFile)).resolves.toBe(
			path.join(tmp, "crate-b"),
		);
	});

	it("RustServer.root hoists a member declared under an INDENTED [workspace] heading (#2473 review round 2, F2)", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-cargo-indented-heading-"),
		);
		dirs.push(tmp);

		// Valid TOML: a table heading need not start in column 0.
		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			'  [workspace]\n  members = ["crate-a"]\n',
		);
		const crateFile = path.join(tmp, "crate-a", "src", "lib.rs");
		fs.mkdirSync(path.dirname(crateFile), { recursive: true });
		fs.writeFileSync(
			path.join(tmp, "crate-a", "Cargo.toml"),
			'[package]\nname = "crate-a"\n',
		);
		fs.writeFileSync(crateFile, "pub fn x() {}\n");

		await expect(RustServer.root(crateFile)).resolves.toBe(tmp);
	});

	it("JavaServer.root hoists declared Maven modules to the parent pom, but leaves an undeclared sibling crate-rooted", async () => {
		const { JavaServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-maven-ws-"));
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "pom.xml"),
			[
				"<project>",
				"  <modules>",
				"    <module>module-a</module>",
				"    <module>module-b</module>",
				"  </modules>",
				"</project>",
			].join("\n"),
		);

		const moduleFiles: string[] = [];
		for (const mod of ["module-a", "module-b"]) {
			const modDir = path.join(tmp, mod, "src", "main", "java");
			fs.mkdirSync(modDir, { recursive: true });
			fs.writeFileSync(
				path.join(tmp, mod, "pom.xml"),
				`<project><parent><artifactId>${mod}</artifactId></parent></project>`,
			);
			const file = path.join(modDir, "Main.java");
			fs.writeFileSync(file, "class Main {}\n");
			moduleFiles.push(file);
		}

		const siblingDir = path.join(tmp, "sibling", "src", "main", "java");
		fs.mkdirSync(siblingDir, { recursive: true });
		fs.writeFileSync(
			path.join(tmp, "sibling", "pom.xml"),
			"<project><artifactId>sibling</artifactId></project>",
		);
		const siblingFile = path.join(siblingDir, "Sibling.java");
		fs.writeFileSync(siblingFile, "class Sibling {}\n");

		const moduleRoots = await Promise.all(
			moduleFiles.map((f) => JavaServer.root(f)),
		);
		expect(new Set(moduleRoots).size).toBe(1);
		expect(moduleRoots[0]).toBe(tmp);

		// The sibling pom is never declared in the parent's <modules>, so it stays
		// its own independent root instead of being swept into the parent's server.
		await expect(JavaServer.root(siblingFile)).resolves.toBe(
			path.join(tmp, "sibling"),
		);
	});

	it("JavaServer.root reads a padded <module> name and skips an empty one (#6253)", async () => {
		// S8786 rewrote the module regex to `[^<]*` plus a trim: padding must still
		// resolve, and an empty or blank entry must not resolve to the parent dir.
		const { JavaServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-maven-pad-"));
		dirs.push(tmp);
		fs.writeFileSync(
			path.join(tmp, "pom.xml"),
			[
				"<project>",
				"  <modules>",
				"    <module></module>",
				"    <module>   </module>",
				"    <module>",
				"      module-a  ",
				"    </module>",
				"  </modules>",
				"</project>",
			].join("\n"),
		);
		const modDir = path.join(tmp, "module-a", "src", "main", "java");
		fs.mkdirSync(modDir, { recursive: true });
		fs.writeFileSync(
			path.join(tmp, "module-a", "pom.xml"),
			"<project><parent><artifactId>module-a</artifactId></parent></project>",
		);
		const file = path.join(modDir, "Main.java");
		fs.writeFileSync(file, "class Main {}\n");
		await expect(JavaServer.root(file)).resolves.toBe(tmp);
	});

	it("JavaServer.root does not hoist a declared module chain above the session cwd", async () => {
		const { JavaServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-maven-ceil-"));
		dirs.push(tmp);

		const parentDir = path.join(tmp, "parent");
		fs.mkdirSync(parentDir, { recursive: true });
		fs.writeFileSync(
			path.join(parentDir, "pom.xml"),
			"<project><modules><module>module-a</module></modules></project>",
		);
		const moduleDir = path.join(parentDir, "module-a", "src", "main", "java");
		fs.mkdirSync(moduleDir, { recursive: true });
		fs.writeFileSync(
			path.join(parentDir, "module-a", "pom.xml"),
			"<project><artifactId>module-a</artifactId></project>",
		);
		const file = path.join(moduleDir, "Main.java");
		fs.writeFileSync(file, "class Main {}\n");

		// Session cwd is the module itself: no room to hoist to the parent without
		// crossing the session boundary.
		process.chdir(path.join(parentDir, "module-a"));

		await expect(JavaServer.root(file)).resolves.toBe(
			path.join(parentDir, "module-a"),
		);
	});

	it("RustServer.root hoists a nested crate whose members entry spans a gap directory (exact path)", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-cargo-nested-"));
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			'[workspace]\nmembers = ["crates/foo"]\n',
		);
		// "crates" is a gap directory: it holds no Cargo.toml of its own, so the
		// walk cursor climbs through it before reaching the workspace root. The
		// `members` entry is relative to the WORKSPACE root, not to that gap
		// directory (#1671 F1).
		const crateDir = path.join(tmp, "crates", "foo");
		fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(crateDir, "Cargo.toml"),
			'[package]\nname = "foo"\n',
		);
		const file = path.join(crateDir, "src", "lib.rs");
		fs.writeFileSync(file, "pub fn x() {}\n");

		await expect(RustServer.root(file)).resolves.toBe(tmp);
	});

	it("RustServer.root hoists a nested crate whose members entry spans a gap directory (glob)", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-cargo-nested-glob-"),
		);
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			'[workspace]\nmembers = ["crates/*"]\n',
		);
		const crateDir = path.join(tmp, "crates", "foo");
		fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(crateDir, "Cargo.toml"),
			'[package]\nname = "foo"\n',
		);
		const file = path.join(crateDir, "src", "lib.rs");
		fs.writeFileSync(file, "pub fn x() {}\n");

		await expect(RustServer.root(file)).resolves.toBe(tmp);
	});

	it("RustServer.root treats a bare `*` members entry as claiming every direct workspace subdirectory", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-cargo-star-"));
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			'[workspace]\nmembers = ["*"]\n',
		);
		const crateDir = path.join(tmp, "foo");
		fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(crateDir, "Cargo.toml"),
			'[package]\nname = "foo"\n',
		);
		const file = path.join(crateDir, "src", "lib.rs");
		fs.writeFileSync(file, "pub fn x() {}\n");

		await expect(RustServer.root(file)).resolves.toBe(tmp);
	});

	// The axis on which cargo and uv genuinely diverge, and the reason #2591's
	// fold takes a dialect object rather than a flag: a `**` members entry
	// matches NOTHING in cargo (#1671 F6, documented rather than implemented),
	// while the same entry in a uv workspace crosses components. Nothing in this
	// file discriminated the two before — every pre-existing cargo hoist case
	// here stays green when the matcher is swapped for a bare minimatch call —
	// so this is the production-path pin for "the fold did not quietly widen
	// Rust workspace hoisting".
	it("RustServer.root does NOT hoist through a `**` members entry (#1671 F6, pinned by #2591)", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-cargo-globstar-"),
		);
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			'[workspace]\nmembers = ["crates/**"]\n',
		);
		const crateDir = path.join(tmp, "crates", "nested", "foo");
		fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(crateDir, "Cargo.toml"),
			'[package]\nname = "foo"\n',
		);
		const file = path.join(crateDir, "src", "lib.rs");
		fs.writeFileSync(file, "pub fn x() {}\n");

		// The crate stays independently rooted rather than joining the workspace.
		await expect(RustServer.root(file)).resolves.toBe(crateDir);
	});

	// The companion vector: cargo's `*` cannot cross `/` either, so a
	// single-wildcard entry does not claim a crate one level deeper. This is the
	// production-path form of the table's segment-count-mismatch row.
	it("RustServer.root does NOT hoist a crate deeper than a single-wildcard members entry (#2591)", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-cargo-depth-"));
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			'[workspace]\nmembers = ["crates/*"]\n',
		);
		const crateDir = path.join(tmp, "crates", "nested", "foo");
		fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(crateDir, "Cargo.toml"),
			'[package]\nname = "foo"\n',
		);
		const file = path.join(crateDir, "src", "lib.rs");
		fs.writeFileSync(file, "pub fn x() {}\n");

		await expect(RustServer.root(file)).resolves.toBe(crateDir);
	});

	it("RustServer.root matches a two-segment glob members entry (crates/*/*)", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-cargo-deepglob-"),
		);
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			'[workspace]\nmembers = ["crates/*/*"]\n',
		);
		const crateDir = path.join(tmp, "crates", "group-a", "foo");
		fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(crateDir, "Cargo.toml"),
			'[package]\nname = "foo"\n',
		);
		const file = path.join(crateDir, "src", "lib.rs");
		fs.writeFileSync(file, "pub fn x() {}\n");

		await expect(RustServer.root(file)).resolves.toBe(tmp);
	});

	it("RustServer.root does not read a [package] exclude key above [workspace] as workspace membership", async () => {
		const { RustServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-cargo-pkg-exclude-"),
		);
		dirs.push(tmp);

		// The root crate's OWN [package] has a publish-time `exclude` key (a
		// completely different concept from workspace membership) written above
		// [workspace]. A whole-file regex would misread it as the workspace's
		// exclude list and wrongly reject "crate-a" as excluded (#1671 F4).
		fs.writeFileSync(
			path.join(tmp, "Cargo.toml"),
			[
				"[package]",
				'name = "root"',
				'exclude = ["crate-a"]',
				"",
				"[workspace]",
				'members = ["crate-a"]',
			].join("\n"),
		);
		const crateDir = path.join(tmp, "crate-a");
		fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(crateDir, "Cargo.toml"),
			'[package]\nname = "crate-a"\n',
		);
		const file = path.join(crateDir, "src", "lib.rs");
		fs.writeFileSync(file, "pub fn x() {}\n");

		await expect(RustServer.root(file)).resolves.toBe(tmp);
	});

	it("JavaServer.root hoists a module declared with a multi-segment path spanning a gap directory", async () => {
		const { JavaServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-maven-nested-"));
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "pom.xml"),
			"<project><modules><module>sub/dir</module></modules></project>",
		);
		// "sub" is a gap directory with no pom.xml of its own — the declared
		// module path spans it in one hop (#1671 F2).
		const moduleDir = path.join(tmp, "sub", "dir", "src", "main", "java");
		fs.mkdirSync(moduleDir, { recursive: true });
		fs.writeFileSync(
			path.join(tmp, "sub", "dir", "pom.xml"),
			"<project><artifactId>dir</artifactId></project>",
		);
		const file = path.join(moduleDir, "Main.java");
		fs.writeFileSync(file, "class Main {}\n");

		await expect(JavaServer.root(file)).resolves.toBe(tmp);
	});

	it("JavaServer.root does not hoist through a commented-out <module> entry", async () => {
		const { JavaServer } = await import("../../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-maven-commented-"),
		);
		dirs.push(tmp);

		fs.writeFileSync(
			path.join(tmp, "pom.xml"),
			[
				"<project>",
				"  <modules>",
				"    <!-- <module>module-a</module> -->",
				"  </modules>",
				"</project>",
			].join("\n"),
		);
		const moduleDir = path.join(tmp, "module-a", "src", "main", "java");
		fs.mkdirSync(moduleDir, { recursive: true });
		fs.writeFileSync(
			path.join(tmp, "module-a", "pom.xml"),
			"<project><artifactId>module-a</artifactId></project>",
		);
		const file = path.join(moduleDir, "Main.java");
		fs.writeFileSync(file, "class Main {}\n");

		// The <module> entry is commented out — cargo/maven itself would not
		// build it as part of the reactor, so pi-lens must not hoist to it
		// either (#1671 F5).
		await expect(JavaServer.root(file)).resolves.toBe(
			path.join(tmp, "module-a"),
		);
	});
});

describe("zizmor LSP candidacy path gate (#636)", () => {
	// zizmor's extension match is "any YAML" — the real filter that keeps it out
	// of the candidate list for a guaranteed-no-op file (measured directly
	// against a real `zizmor --lsp` process: no publishDiagnostics at all for a
	// non-workflow YAML, so `waitForDiagnostics` would otherwise burn its full
	// budget for zero signal) is `getServersForFileWithConfig`'s pathFilter gate.
	it("includes zizmor as a candidate for a real GitHub Actions workflow file", async () => {
		const { getServersForFileWithConfig } =
			await import("../../../clients/lsp/config.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-zizmor-candidacy-"),
		);
		dirs.push(tmp);
		const file = path.join(tmp, ".github", "workflows", "ci.yml");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "on: push\njobs: {}\n");

		const ids = getServersForFileWithConfig(file).map((s) => s.id);
		expect(ids).toContain("zizmor");
	});

	it("excludes zizmor as a candidate for a plain, non-workflow YAML file", async () => {
		const { getServersForFileWithConfig } =
			await import("../../../clients/lsp/config.js");
		const tmp = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-zizmor-candidacy-"),
		);
		dirs.push(tmp);
		const file = path.join(tmp, "docker-compose.yml");
		fs.writeFileSync(file, "version: '3.8'\nservices: {}\n");

		const ids = getServersForFileWithConfig(file).map((s) => s.id);
		expect(ids).not.toContain("zizmor");
		// The primary yaml language server still attaches — only zizmor (the
		// auxiliary that can never report on this file) is gated out.
		expect(ids).toContain("yaml");
	});
});
