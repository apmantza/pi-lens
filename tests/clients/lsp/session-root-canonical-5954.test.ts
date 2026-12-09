/**
 * #5954: a session root registered under a non-canonical spelling (a symlinked
 * directory on POSIX, or an 8.3 short name such as `C:\Users\RUNNER~1\...` on
 * Windows) must match a file key normalized through `normalizeMapKey`
 * (`fs.realpathSync.native`).
 *
 * Recurrence it prevents: `registerSessionRoot` stored lexical `path.resolve`,
 * while `tools/lsp-diagnostics.ts` keyed files through `normalizeMapKey`, so
 * `isOutsideAllSessionRoots` and `ClientRegistry.fileIsOutsideRegisteredRoots`
 * declined every file under an 8.3 Windows TEMP root and returned 0
 * diagnostics (run 48246580399: 0/21 passed vs run 48247896329: 21/21 passed).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	effectiveConfig,
	isEffectiveFileViewError,
} from "../../../clients/effective-config.js";
import { ClientRegistry } from "../../../clients/lsp/client-registry.js";
import type { RegisteredLSPConfig } from "../../../clients/lsp/config.js";
import { enforceLspRootCeiling } from "../../../clients/lsp/server.js";
import {
	isOutsideAllSessionRoots,
	isSessionRootRegistered,
	registerSessionRoot,
	resetSessionRootsForTests,
	sessionRootConfigForFile,
	setSessionRootConfig,
} from "../../../clients/lsp/session-roots.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { setupTestEnvironment } from "../test-utils.js";

function makeConfig(disabled: string[]): RegisteredLSPConfig {
	return {
		customServers: [],
		registeredServers: [],
		disabledServerIds: new Set(disabled),
		serverOverrides: new Map(),
	};
}

function makeRegistry(sessionCwd: string): ClientRegistry {
	return new ClientRegistry(
		{
			releaseNotifyWrite: () => {},
			forgetReadiness: () => {},
			forgetNotifyBacklog: () => {},
			clearStallDemotion: () => {},
			rearmFirstContact: () => {},
			noteDiagnosticsPublished: () => {},
		},
		undefined,
		sessionCwd,
	);
}

describe("session root canonicalisation (#5954)", () => {
	let env: { tmpDir: string; cleanup: () => void };

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-5954-session-root-");
		resetSessionRootsForTests();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSessionRootsForTests();
		env.cleanup();
	});

	it("admits a normalizeMapKey file key when the session root was registered through a symlink", (ctx) => {
		const realRoot = path.join(env.tmpDir, "real-workspace");
		const linkRoot = path.join(env.tmpDir, "link-workspace");
		const outsideRoot = path.join(env.tmpDir, "outside-workspace");
		fs.mkdirSync(path.join(realRoot, "src"), { recursive: true });
		fs.mkdirSync(path.join(outsideRoot, "src"), { recursive: true });
		const realFile = path.join(realRoot, "src", "app.ts");
		const outsideFile = path.join(outsideRoot, "src", "app.ts");
		fs.writeFileSync(realFile, "export const x = 1;\n");
		fs.writeFileSync(outsideFile, "export const y = 2;\n");

		try {
			fs.symlinkSync(realRoot, linkRoot, "dir");
		} catch (err) {
			return ctx.skip(`cannot create symlinks here: ${String(err)}`);
		}

		const config = makeConfig(["typescript"]);
		registerSessionRoot(linkRoot);
		setSessionRootConfig(linkRoot, config);

		// Production path (tools/lsp-diagnostics.ts): file key goes through normalizeMapKey.
		const fileKey = normalizeMapKey(path.join(linkRoot, "src", "app.ts"));
		const outsideKey = normalizeMapKey(outsideFile);
		const registry = makeRegistry(linkRoot);

		expect(isOutsideAllSessionRoots(fileKey)).toBe(false);
		expect(registry.fileIsOutsideRegisteredRoots(fileKey)).toBe(false);
		expect(sessionRootConfigForFile(fileKey)).toBe(config);
		expect(isSessionRootRegistered(realRoot)).toBe(true);
		expect(isSessionRootRegistered(linkRoot)).toBe(true);

		// Sibling outside the root stays outside (never widened).
		expect(isOutsideAllSessionRoots(outsideKey)).toBe(true);
		expect(registry.fileIsOutsideRegisteredRoots(outsideKey)).toBe(true);
		expect(sessionRootConfigForFile(outsideKey)).toBeUndefined();
	});

	it("admits a long-name Windows file key when the session root is spelled with an 8.3 short name", () => {
		const shortPrefix = "C:\\Users\\RUNNER~1\\";
		const longPrefix = "C:\\Users\\runneradmin\\";
		const shortRoot = `${shortPrefix}AppData\\Local\\Temp\\pi-lens-smoke\\proj`;
		const shortFile = `${shortRoot}\\src\\index.ts`;
		const outsideLongFile = `${longPrefix}AppData\\Local\\Temp\\other\\index.ts`;

		// Process-boundary stub: realpathSync.native expands 8.3 short names on Windows.
		const realNative = fs.realpathSync.native;
		vi.spyOn(fs.realpathSync, "native").mockImplementation(((
			p: fs.PathLike,
			options?: fs.EncodingOption,
		) => {
			const s = String(p);
			if (s.startsWith(shortPrefix)) {
				return longPrefix + s.slice(shortPrefix.length);
			}
			if (s.startsWith("C:/Users/RUNNER~1/")) {
				return (
					longPrefix + s.slice("C:/Users/RUNNER~1/".length).replace(/\//g, "\\")
				);
			}
			if (s.startsWith(longPrefix) || s.startsWith("C:/Users/runneradmin/")) {
				return s.replace(/\//g, "\\");
			}
			return realNative(p, options as never);
		}) as typeof fs.realpathSync.native);

		const config = makeConfig(["typescript"]);
		registerSessionRoot(shortRoot);
		setSessionRootConfig(shortRoot, config);

		const fileKey = normalizeMapKey(shortFile);
		expect(fileKey).toBe(
			"C:/Users/runneradmin/AppData/Local/Temp/pi-lens-smoke/proj/src/index.ts",
		);
		const outsideKey = normalizeMapKey(outsideLongFile);
		const registry = makeRegistry(shortRoot);

		expect(isOutsideAllSessionRoots(fileKey)).toBe(false);
		expect(registry.fileIsOutsideRegisteredRoots(fileKey)).toBe(false);
		expect(sessionRootConfigForFile(fileKey)).toBe(config);

		// Sibling outside the root stays outside (never widened).
		expect(isOutsideAllSessionRoots(outsideKey)).toBe(true);
		expect(registry.fileIsOutsideRegisteredRoots(outsideKey)).toBe(true);
		expect(sessionRootConfigForFile(outsideKey)).toBeUndefined();
	});

	it("keeps a deleted root confined and never widens to its existing parent", () => {
		const deletedRoot = path.join(env.tmpDir, "deleted-root");
		const siblingFile = path.join(env.tmpDir, "sibling", "a.ts");
		const parentFile = path.join(env.tmpDir, "a.ts");

		registerSessionRoot(deletedRoot);

		expect(
			isOutsideAllSessionRoots(path.join(deletedRoot, "src", "a.ts")),
		).toBe(false);
		expect(isOutsideAllSessionRoots(siblingFile)).toBe(true);
		expect(isOutsideAllSessionRoots(parentFile)).toBe(true);
	});

	it("keeps an EACCES root confined and never widens to its parent", () => {
		const lockedRoot = path.join(env.tmpDir, "locked-root");
		const siblingFile = path.join(env.tmpDir, "sibling", "a.ts");
		const parentFile = path.join(env.tmpDir, "a.ts");

		const realNative = fs.realpathSync.native;
		vi.spyOn(fs.realpathSync, "native").mockImplementation(((
			p: fs.PathLike,
			options?: fs.EncodingOption,
		) => {
			if (String(p).includes("locked-root")) {
				const err = Object.assign(new Error("EACCES: permission denied"), {
					code: "EACCES",
				});
				throw err;
			}
			return realNative(p, options as never);
		}) as typeof fs.realpathSync.native);

		registerSessionRoot(lockedRoot);

		expect(isOutsideAllSessionRoots(path.join(lockedRoot, "a.ts"))).toBe(false);
		expect(isOutsideAllSessionRoots(siblingFile)).toBe(true);
		expect(isOutsideAllSessionRoots(parentFile)).toBe(true);
	});

	it("clamps enforceLspRootCeiling when sessionCwd is a symlink and filePath is a realpath key", (ctx) => {
		const realRoot = path.join(env.tmpDir, "real-ceiling");
		const linkRoot = path.join(env.tmpDir, "link-ceiling");
		fs.mkdirSync(path.join(realRoot, "src"), { recursive: true });
		const realFile = path.join(realRoot, "src", "app.ts");
		fs.writeFileSync(realFile, "export const x = 1;\n");

		try {
			fs.symlinkSync(realRoot, linkRoot, "dir");
		} catch (err) {
			return ctx.skip(`cannot create symlinks here: ${String(err)}`);
		}

		// Candidate above sessionCwd must be clamped down to sessionCwd when
		// filePath is the normalizeMapKey (realpath) of an in-session file.
		const fileKey = normalizeMapKey(path.join(linkRoot, "src", "app.ts"));
		expect(enforceLspRootCeiling(env.tmpDir, linkRoot, fileKey)).toBe(
			path.resolve(linkRoot),
		);
	});

	it("treats a realpath file as inside a symlinked cwd in resolveEffectiveConfig", async (ctx) => {
		const realRoot = path.join(env.tmpDir, "real-effective");
		const linkRoot = path.join(env.tmpDir, "link-effective");
		fs.mkdirSync(path.join(realRoot, "src"), { recursive: true });
		const realFile = path.join(realRoot, "src", "app.ts");
		fs.writeFileSync(realFile, "export const x = 1;\n");

		try {
			fs.symlinkSync(realRoot, linkRoot, "dir");
		} catch (err) {
			return ctx.skip(`cannot create symlinks here: ${String(err)}`);
		}

		const fileKey = normalizeMapKey(path.join(linkRoot, "src", "app.ts"));
		const result = await effectiveConfig({ cwd: linkRoot, file: fileKey });
		expect(result.file).toBeDefined();
		expect(isEffectiveFileViewError(result.file!)).toBe(false);
	});
});
