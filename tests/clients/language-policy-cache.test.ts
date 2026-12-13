/**
 * The resolved `languages` policy map (#195) cache in
 * `clients/language-policy-for-file.ts`. Same contract as the formatter's
 * detection cache (#1603): no filesystem access on a hit; pi's config writes
 * clear it (`invalidateLanguagePolicyCacheForPath`); session start clears it
 * (`resetLanguagePolicyCache`); an edit made outside pi waits for the next
 * session.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	_languagePolicyCacheCountsForTests,
	invalidateLanguagePolicyCacheForPath,
	languagePolicyForFilePath,
	resetLanguagePolicyCache,
} from "../../clients/language-policy-for-file.js";
import { useLanguageConfigFixture } from "../support/language-config-fixture.js";

const fx = useLanguageConfigFixture("pi-lens-policy-cache-");

const serverFor = (file: string): string | undefined =>
	languagePolicyForFilePath(file)?.match.policy.lsp?.server;

function python(server: string): unknown {
	return { languages: { python: { lsp: { server } } } };
}

describe("language policy cache", () => {
	// The no-filesystem property of a hit is pinned through the formatter's
	// real warm path: tests/clients/formatters-signature-warm-path.test.ts
	// (#1603) mocks node:fs and asserts no existsSync/access/readdir.
	it("keys one entry per directory, however a path spells it", () => {
		fx.writeProject(python("python-jedi"));
		const file = fx.writeFile("a.py", "x = 1\n");
		const link = path.join(fx.home, "linked-project");
		fs.symlinkSync(fx.projectDir, link, "dir");
		expect(serverFor(file)).toBe("python-jedi");
		expect(serverFor(path.join(link, "a.py"))).toBe("python-jedi");
		expect(_languagePolicyCacheCountsForTests()).toEqual({
			hits: 1,
			misses: 1,
		});
	});

	it("serves a warm read without re-resolving", () => {
		fx.writeProject(python("python-jedi"));
		const file = fx.writeFile("a.py", "x = 1\n");
		expect(serverFor(file)).toBe("python-jedi");
		expect(serverFor(file)).toBe("python-jedi");
		expect(_languagePolicyCacheCountsForTests()).toEqual({
			hits: 1,
			misses: 1,
		});
	});

	it.each([
		["a project config", () => path.join(fx.projectDir, ".pi-lens.json")],
		["the global config", () => path.join(fx.globalDir, "config.json")],
	])("re-resolves after pi writes %s", (_, configPath) => {
		fx.writeProject(python("python-jedi"));
		const file = fx.writeFile("a.py", "x = 1\n");
		expect(serverFor(file)).toBe("python-jedi");
		fx.writeProject(python("python"));
		fx.writeGlobal({});
		invalidateLanguagePolicyCacheForPath(configPath());
		expect(serverFor(file)).toBe("python");
		expect(_languagePolicyCacheCountsForTests().misses).toBe(2);
	});

	// RECURRENCE GUARDED: shape 32 / #2556. `isConfigLocation` compared the
	// written path with the global config's path by `path.resolve` equality, so a
	// write that named the global config through a link (or, on win32, with a
	// lower-case drive letter) was not a config write: the cache kept serving the
	// policy the edit had just replaced.
	it("re-resolves after pi writes the global config through a linked directory (#2556)", () => {
		fx.writeProject(python("python-jedi"));
		fx.writeGlobal({});
		const file = fx.writeFile("a.py", "x = 1\n");
		const link = path.join(fx.home, "linked-global");
		fs.symlinkSync(fx.globalDir, link, "dir");
		expect(serverFor(file)).toBe("python-jedi");
		fx.writeProject(python("python"));
		invalidateLanguagePolicyCacheForPath(path.join(link, "config.json"));
		expect(serverFor(file)).toBe("python");
		expect(_languagePolicyCacheCountsForTests().misses).toBe(2);
	});

	// RECURRENCE GUARDED: #2556 r1 F2 (shape 1). The fold put `path.resolve` in
	// front of the identity key, and `resolve` folds `<link>/..` lexically, to the
	// link's parent, where the kernel opens the link target's parent: the global
	// config written as `<link>/../config.json` was a different file to the
	// compare. Windows folds `..` before the kernel sees the path, so the two
	// readings agree there and the cell is POSIX-only.
	it.skipIf(process.platform === "win32")(
		"re-resolves after pi writes the global config through a link and a dot-dot segment (#2556)",
		() => {
			fx.writeProject(python("python-jedi"));
			fx.writeGlobal({});
			const file = fx.writeFile("a.py", "x = 1\n");
			const sub = path.join(fx.globalDir, "sub");
			fs.mkdirSync(sub, { recursive: true });
			const link = path.join(fx.home, "link-to-sub");
			fs.symlinkSync(sub, link, "dir");
			expect(serverFor(file)).toBe("python-jedi");
			fx.writeProject(python("python"));
			// Spelled by concatenation: `path.join` would fold the `..` itself. The
			// kernel opens `<globalDir>/config.json`; a lexical fold names
			// `<home>/config.json`.
			invalidateLanguagePolicyCacheForPath(
				[link, "..", "config.json"].join(path.sep),
			);
			expect(serverFor(file)).toBe("python");
			expect(_languagePolicyCacheCountsForTests().misses).toBe(2);
		},
	);

	// RECURRENCE GUARDED: #2556 r2 F2 fold. Keeping an absolute spelling out of
	// `resolve` must leave a relative one resolved against the cwd, as before.
	it("re-resolves after pi writes the global config by a relative path (#2556)", () => {
		fx.writeProject(python("python-jedi"));
		fx.writeGlobal({});
		const file = fx.writeFile("a.py", "x = 1\n");
		expect(serverFor(file)).toBe("python-jedi");
		fx.writeProject(python("python"));
		invalidateLanguagePolicyCacheForPath(
			path.relative(process.cwd(), path.join(fx.globalDir, "config.json")),
		);
		expect(serverFor(file)).toBe("python");
		expect(_languagePolicyCacheCountsForTests().misses).toBe(2);
	});

	// lane: windows-vitest — #2556: a config write that spells its drive letter in lower case; only a real Windows host folds that case. Pure in-process, so no toolchain is required.
	it.skipIf(process.platform !== "win32")(
		"re-resolves after pi writes the global config with a lower-case drive letter (#2556)",
		() => {
			fx.writeProject(python("python-jedi"));
			fx.writeGlobal({});
			const file = fx.writeFile("a.py", "x = 1\n");
			const configPath = path.join(fx.globalDir, "config.json");
			const lowerDrive =
				configPath.slice(0, 1).toLowerCase() + configPath.slice(1);
			expect(serverFor(file)).toBe("python-jedi");
			fx.writeProject(python("python"));
			invalidateLanguagePolicyCacheForPath(lowerDrive);
			expect(serverFor(file)).toBe("python");
			expect(_languagePolicyCacheCountsForTests().misses).toBe(2);
		},
	);

	it("keeps its entries when pi writes a file that is not config", () => {
		fx.writeProject(python("python-jedi"));
		const file = fx.writeFile("a.py", "x = 1\n");
		serverFor(file);
		invalidateLanguagePolicyCacheForPath(file);
		serverFor(file);
		expect(_languagePolicyCacheCountsForTests()).toEqual({
			hits: 1,
			misses: 1,
		});
	});

	it("reads an edit made outside pi at the next session", () => {
		fx.writeProject(python("python-jedi"));
		const file = fx.writeFile("a.py", "x = 1\n");
		expect(serverFor(file)).toBe("python-jedi");
		fx.writeProject(python("python"));
		expect(serverFor(file)).toBe("python-jedi");
		resetLanguagePolicyCache();
		expect(serverFor(file)).toBe("python");
	});
});
