/**
 * `languages.<id>` matching and validation (#195), through the production
 * funnel: real config files, `languagePolicyForFilePath` (the cache every
 * policy consumer reads) and `loadLSPConfig` (the loader that reports the
 * records).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MAX_MIGRATION_RECORDS } from "../../clients/config-core/records.js";
import { loadLSPConfig } from "../../clients/lsp/config.js";
import { languagePolicyForFilePath } from "../../clients/language-policy-for-file.js";
import { resolvePiLensConfig } from "../../clients/config-resolve.js";
import { languageConfigOf } from "../../clients/language-config.js";
import { realpathOrResolve } from "../../clients/path-utils.js";
import { useLanguageConfigFixture } from "../support/language-config-fixture.js";

const fx = useLanguageConfigFixture("pi-lens-language-config-");

const governingKey = (file: string): string | undefined =>
	languagePolicyForFilePath(file)?.match.policy.key;

describe("languages.<id>.files — overlapping entries (#195 review F1)", () => {
	// Recurrence: `languageConfigOf` built entries in merged key order, which
	// is farthest tier first, so a global entry's pattern beat a nearer project
	// entry's pattern for the same file.
	it("nearer tier governs an overlap", () => {
		fx.writeGlobal({ languages: { zsh: { files: [".zshrc"] } } });
		fx.writeProject({ languages: { bash: { files: [".zshrc"] } } });
		expect(governingKey(fx.writeFile(".zshrc", "setopt x\n"))).toBe("bash");
	});

	it("lets a nested config's entry beat the project's for a file both name", () => {
		fx.writeProject({ languages: { zsh: { files: [".zshrc"] } } });
		const nested = path.join(fx.projectDir, "sub");
		fx.writeProject({ languages: { bash: { files: [".zshrc"] } } }, nested);
		fs.writeFileSync(path.join(nested, ".zshrc"), "setopt x\n");
		expect(governingKey(path.join(nested, ".zshrc"))).toBe("bash");
	});

	it("still applies the farther tier's entry where no nearer entry names the file", () => {
		fx.writeGlobal({ languages: { zsh: { files: [".zshrc"] } } });
		fx.writeProject({ languages: { bash: { files: [".bashrc"] } } });
		expect(governingKey(fx.writeFile(".zshrc", "setopt x\n"))).toBe("zsh");
		expect(governingKey(fx.writeFile(".bashrc", "echo\n"))).toBe("bash");
	});

	it("keeps config order between two entries of one file", () => {
		fx.writeProject({
			languages: { zsh: { files: [".rc"] }, bash: { files: [".rc"] } },
		});
		expect(governingKey(fx.writeFile(".rc", "echo\n"))).toBe("zsh");
	});

	// Recurrence (#5838 verify V2): the merged key order keeps a key both
	// tiers name in its global slot, so `bash` here sorted ahead of `zsh` and
	// won, against the documented "the order the file lists them".
	it("keeps the file's own order when a global entry also names one of its keys", () => {
		fx.writeGlobal({ languages: { bash: { format: { enabled: false } } } });
		fx.writeProject({
			languages: { zsh: { files: [".rc"] }, bash: { files: [".rc"] } },
		});
		expect(governingKey(fx.writeFile(".rc", "echo\n"))).toBe("zsh");
	});

	it("keeps the file's own order when the farther tier names the same key with files", () => {
		fx.writeGlobal({ languages: { bash: { files: [".other"] } } });
		fx.writeProject({
			languages: { zsh: { files: [".rc"] }, bash: { files: [".rc"] } },
		});
		expect(governingKey(fx.writeFile(".rc", "echo\n"))).toBe("zsh");
	});
});

describe("languages.<id>.files — a project reached through a symlink (#195 review F4)", () => {
	// Recurrence: the resolver records the declaring file by its real path
	// (`/private/tmp/...` on macOS) while a caller names a file through a link
	// (`/tmp/...`); only the realpath retry in `insideBase` matches them, and
	// no Linux test reached it.
	it("rooted pattern matches through a link", () => {
		fx.writeProject({ languages: { bash: { files: ["/scripts/*"] } } });
		fx.writeFile("scripts/run", "echo\n");
		const link = path.join(fx.home, "linked-project");
		fs.symlinkSync(fx.projectDir, link, "dir");
		expect(governingKey(path.join(link, "scripts", "run"))).toBe("bash");
	});

	// Recurrence (#5838 r4 F9): a global pattern's base was `$HOME` as
	// spelled, so with `$HOME` a link the real spelling of a file (what
	// `process.cwd()` reports) matched no rooted global pattern.
	it.skipIf(process.platform === "win32")(
		"matches a global pattern for a file spelled by its real path when $HOME is a link",
		() => {
			// Beside the temp home, not inside it: a link inside would make the
			// alias spelling a path under the real home.
			const alias = `${fx.home}-link`;
			fs.symlinkSync(fx.home, alias, "dir");
			try {
				vi.stubEnv("HOME", alias);
				fx.writeGlobal({ languages: { zsh: { files: ["proj/fns/*"] } } });
				fx.writeFile("fns/prompt", "echo\n");
				const real = path.join(fs.realpathSync(fx.projectDir), "fns", "prompt");
				expect(governingKey(real)).toBe("zsh");
				expect(governingKey(path.join(alias, "proj", "fns", "prompt"))).toBe(
					"zsh",
				);
			} finally {
				vi.unstubAllEnvs();
				fs.unlinkSync(alias);
			}
		},
	);
});

describe("languages.<id>.files — a bare name's backslash is folded to a separator before matching", () => {
	// Recurrence it prevents: `files` matching read the path through a private
	// `normalizedPath` (a bare `replaceAll("\\", "/")`) beside `toPosix`, the
	// one sanctioned fold in `clients/path-utils.ts`. The cell drives that former
	// site (the bare-name basename) through the policy funnel, so the fold lives
	// only in `toPosix`. A POSIX name may carry a backslash; on win32 it is a real
	// separator. The base-relative site needed no fold at all: `relativeInside`
	// returns a forward-slashed path, so that call was deleted, not routed.
	// lane: ubuntu Unit tests (a backslash cannot name a file on win32)
	it.skipIf(process.platform === "win32")(
		"matches a bare name against the segment after a backslash",
		() => {
			fx.writeProject({ languages: { zsh: { files: [".zshrc"] } } });
			expect(governingKey(fx.writeFile("dir\\.zshrc", "setopt x\n"))).toBe(
				"zsh",
			);
		},
	);

	// Recurrence it prevents: the base-relative match carried no fold of its own
	// once the redundant `normalizedPath(rel)` went (the path comes forward-slashed
	// from `relativeInside`), so a `relativeInside` that stopped folding would
	// silently stop a rooted `files` pattern matching a backslash-named path.
	it.skipIf(process.platform === "win32")(
		"matches a rooted pattern against a base-relative path with a backslash",
		() => {
			fx.writeProject({ languages: { bash: { files: ["/sub/*.rc"] } } });
			expect(governingKey(fx.writeFile("sub\\a.rc", "echo\n"))).toBe("bash");
		},
	);
});

describe("languages — names that Object.prototype also has (#195 review B2)", () => {
	// Recurrence: `field in KNOWN_FIELDS` read inherited members, so an
	// object-valued `toString` made `languageConfigOf` throw out of every
	// production reader of the config. A repository's `.pi-lens.json` could do
	// that. The population is every own name of Object.prototype, at every
	// level a user names a key.
	const NAMES = Object.getOwnPropertyNames(Object.prototype);

	const shapes: [string, (name: string) => string][] = [
		[
			"a field of an entry",
			(name) =>
				`{"languages":{"typescript":{${JSON.stringify(name)}:{"a":1}}}}`,
		],
		[
			"a field of a domain",
			(name) =>
				`{"languages":{"typescript":{"lint":{${JSON.stringify(name)}:{"a":1}}}}}`,
		],
		[
			"a language key",
			(name) => `{"languages":{${JSON.stringify(name)}:{"lint":{"a":1}}}}`,
		],
	];

	it("has a non-trivial population", () => {
		expect(NAMES).toContain("toString");
		expect(NAMES).toContain("valueOf");
		expect(NAMES.length).toBeGreaterThan(8);
	});

	it.each(shapes)("reads %s without throwing", async (_, text) => {
		for (const name of NAMES) {
			fs.writeFileSync(
				path.join(fx.projectDir, ".pi-lens.json"),
				text(name),
				"utf8",
			);
			const file = fx.writeFile("a.ts", "export {};\n");
			expect(() => languagePolicyForFilePath(file), name).not.toThrow();
			const resolution = resolvePiLensConfig({
				cwd: fx.projectDir,
				homeDir: fx.home,
				globalDir: fx.globalDir,
				globalConfigPath: path.join(fx.globalDir, "config.json"),
			});
			expect(() => languageConfigOf(resolution), name).not.toThrow();
			await expect(
				loadLSPConfig(fx.projectDir, fx.home),
				name,
			).resolves.toBeDefined();
		}
	});

	it("toString and valueOf are unknown settings", async () => {
		fx.writeProject({
			languages: { typescript: { toString: {}, valueOf: { a: 1 } } },
		});
		await loadLSPConfig(fx.projectDir, fx.home);
		for (const name of ["toString", "valueOf"])
			expect(
				fx.notified.some((m) =>
					m.includes(`languages.typescript.${name} is not a known setting`),
				),
				name,
			).toBe(true);
	});
});

describe("languages — records name the file that holds the mistake (#195 review F2)", () => {
	// Recurrence: a dropped key has no provenance leaf, so its record carried
	// no tier and `reportPiLensConfigRecords` routed it to both the global and
	// the project config subsystem: one project mistake printed twice, once as
	// `invalid global config <project file>`.
	const resolutionAt = () =>
		resolvePiLensConfig({
			cwd: fx.projectDir,
			homeDir: fx.home,
			globalDir: fx.globalDir,
			globalConfigPath: path.join(fx.globalDir, "config.json"),
		});

	it("dropped key names its project file", () => {
		fx.writeProject({ languages: { "a/b": { lint: { enabled: false } } } });
		const [record] = languageConfigOf(resolutionAt()).records;
		expect(record?.tier).toBe("project");
		// The resolver records the file by its real path: on macOS the temp
		// directory sits under the `/tmp` -> `/private/tmp` link.
		expect(record?.file).toBe(
			path.join(realpathOrResolve(fx.projectDir), ".pi-lens.json"),
		);
	});

	it("attributes a mistake in the global file to it, beside a valid project file", () => {
		fx.writeGlobal({ languages: { formatting: {}, "x~y": {} } });
		fx.writeProject({ languages: { python: { lint: { enabled: false } } } });
		const { records } = languageConfigOf(resolutionAt());
		expect(records.length).toBeGreaterThan(0);
		for (const record of records) {
			expect(record.tier).toBe("global");
			expect(path.basename(record.file)).toBe("config.json");
		}
	});

	it("reports a project's unknown field once, as a project config notice", async () => {
		fx.writeProject({
			languages: { python: { formatting: { enabled: false } } },
		});
		await loadLSPConfig(fx.projectDir, fx.home);
		const notices = fx.notified.filter((m) =>
			m.includes("languages.python.formatting is not a known setting"),
		);
		expect(notices).toHaveLength(1);
		expect(notices[0]).not.toMatch(/invalid global config/i);
	});

	// Recurrence (#5838 r4 F5): the language records skipped the bound every
	// other config record obeys, so 100 unknown fields printed 100 notices.
	it("bounds a flood of language warnings like every other config record", async () => {
		const body = Object.fromEntries(
			Array.from({ length: 100 }, (_, index) => [`bogus${index}`, 1]),
		);
		fx.writeProject({ languages: { python: body } });
		await loadLSPConfig(fx.projectDir, fx.home);
		expect(fx.notified.length).toBeLessThanOrEqual(MAX_MIGRATION_RECORDS);
		expect(
			fx.notified.some((m) =>
				m.includes("further config notices were suppressed"),
			),
		).toBe(true);
	});
});
