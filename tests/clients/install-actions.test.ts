import * as path from "node:path";
/**
 * #197 — equivalence tests for the tool-install actions converted from blocking
 * `spawnSync` to async `safeSpawnAsync`.
 *
 * The conversion must preserve behaviour exactly:
 *  - same command + args spawned,
 *  - same success/failure semantics (true iff exit 0 and no spawn error),
 *  - installs run to completion regardless of an agent interrupt — i.e. they
 *    pass `ignoreAmbientSignal: true` so the ambient turn signal can't kill a
 *    half-finished install (the old sync spawns were uncancellable).
 *
 * `safeSpawnAsync` is mocked so nothing actually shells out.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSafeSpawnAsync = vi.fn();

vi.mock("../../clients/safe-spawn.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/safe-spawn.js")>();
	return { ...actual, safeSpawnAsync: mockSafeSpawnAsync };
});

const ok = (overrides = {}) => ({
	stdout: "",
	stderr: "",
	status: 0,
	...overrides,
});

beforeEach(() => {
	mockSafeSpawnAsync.mockReset();
	mockSafeSpawnAsync.mockResolvedValue(ok());
});

describe("LSP server install actions (#197)", () => {
	it("tryGoInstallGopls: spawns `go install …`, runs uncancellable, true on exit 0", async () => {
		const { tryGoInstallGopls } = await import("../../clients/lsp/server.js");

		expect(await tryGoInstallGopls()).toBe(true);

		const [cmd, args, opts] = mockSafeSpawnAsync.mock.calls[0];
		expect(cmd === "go" || cmd === "go.exe").toBe(true);
		expect(args).toEqual(["install", "golang.org/x/tools/gopls@latest"]);
		expect(opts).toMatchObject({ ignoreAmbientSignal: true });
	});

	it("tryGoInstallGopls: false on non-zero exit and on spawn error", async () => {
		const { tryGoInstallGopls } = await import("../../clients/lsp/server.js");

		mockSafeSpawnAsync.mockResolvedValueOnce(ok({ status: 1 }));
		expect(await tryGoInstallGopls()).toBe(false);

		mockSafeSpawnAsync.mockResolvedValueOnce(
			ok({ status: null, error: new Error("ENOENT") }),
		);
		expect(await tryGoInstallGopls()).toBe(false);
	});

	it("tryDotnetToolInstall: install success → true, no update attempt", async () => {
		const { tryDotnetToolInstall } =
			await import("../../clients/lsp/server.js");

		expect(await tryDotnetToolInstall("csharp-ls")).toBe(true);
		expect(mockSafeSpawnAsync).toHaveBeenCalledTimes(1);
		const [cmd, args, opts] = mockSafeSpawnAsync.mock.calls[0];
		expect(cmd).toBe("dotnet");
		expect(args.slice(0, 2)).toEqual(["tool", "install"]);
		expect(args).toContain("csharp-ls");
		expect(opts).toMatchObject({ ignoreAmbientSignal: true });
	});

	it("tryDotnetToolInstall: missing NuGet sources → false, no update attempt", async () => {
		const { tryDotnetToolInstall } =
			await import("../../clients/lsp/server.js");

		mockSafeSpawnAsync.mockResolvedValueOnce(
			ok({ status: 1, stderr: "No NuGet sources are defined or enabled" }),
		);

		expect(await tryDotnetToolInstall("csharp-ls")).toBe(false);
		expect(mockSafeSpawnAsync).toHaveBeenCalledTimes(1); // did NOT try update
	});

	it("tryDotnetToolInstall: other install failure → falls back to `tool update`", async () => {
		const { tryDotnetToolInstall } =
			await import("../../clients/lsp/server.js");

		mockSafeSpawnAsync
			.mockResolvedValueOnce(ok({ status: 1, stderr: "already installed" }))
			.mockResolvedValueOnce(ok({ status: 0 }));

		expect(await tryDotnetToolInstall("csharp-ls")).toBe(true);
		expect(mockSafeSpawnAsync).toHaveBeenCalledTimes(2);
		expect(mockSafeSpawnAsync.mock.calls[1][1].slice(0, 2)).toEqual([
			"tool",
			"update",
		]);
	});

	it("tryGemInstall: success adds the gem bin dir to PATH; failure leaves it unchanged", async () => {
		const originalPath = process.env.PATH;
		try {
			const { tryGemInstall } = await import("../../clients/lsp/server.js");
			const { getGlobalPiLensDir } =
				await import("../../clients/file-utils.js");

			expect(await tryGemInstall("ruby-lsp")).toBe(true);
			const [cmd, args, opts] = mockSafeSpawnAsync.mock.calls[0];
			expect(cmd).toBe("gem");
			expect(args.slice(0, 2)).toEqual(["install", "ruby-lsp"]);
			expect(opts).toMatchObject({ ignoreAmbientSignal: true });
			// Asserts against the actual machine-global root (respects #525's
			// PI_LENS_HOME override in tests) rather than hardcoding ".pi-lens" —
			// vitest-setup points PI_LENS_HOME at a temp dir that doesn't contain
			// that literal substring.
			expect(process.env.PATH).toContain(getGlobalPiLensDir());

			process.env.PATH = originalPath;
			mockSafeSpawnAsync.mockResolvedValueOnce(ok({ status: 1 }));
			expect(await tryGemInstall("ruby-lsp")).toBe(false);
		} finally {
			process.env.PATH = originalPath;
		}
	});

	// Recurrence (#6168): a substring test skipped the gem folder when PATH held
	// a longer folder name, and an empty PATH got a trailing separator.
	it("tryGemInstall: adds the gem bin dir by whole entry, with no empty entry", async () => {
		const originalPath = process.env.PATH;
		try {
			const { tryGemInstall } = await import("../../clients/lsp/server.js");
			const { getGlobalPiLensDir } =
				await import("../../clients/file-utils.js");
			const binDir = path.join(getGlobalPiLensDir(), "bin");

			process.env.PATH = `${binDir}-longer`;
			await tryGemInstall("ruby-lsp");
			expect(process.env.PATH).toBe(
				`${binDir}${path.delimiter}${binDir}-longer`,
			);

			process.env.PATH = "";
			await tryGemInstall("ruby-lsp");
			expect(process.env.PATH).toBe(binDir);
		} finally {
			process.env.PATH = originalPath;
		}
	});
});
