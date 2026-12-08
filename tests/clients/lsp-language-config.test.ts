/**
 * `languages.<id>.lsp` (#195): opt-in, config-controlled primary LSP server.
 *
 * Production funnel: real config files, `loadLSPConfig` -> `registerLSPConfig`,
 * the real gate (`explainServersForFile`, `getServersForFileWithConfig`), and
 * the real `effectiveConfig`. The first describe is the no-default-change
 * witness: every verdict equals a policy-free control's.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	effectiveConfig,
	type EffectiveConfigView,
	type EffectiveFileView,
} from "../../clients/effective-config.js";
import { getFormattersForFile } from "../../clients/formatters.js";
import { languagePolicyForFilePath } from "../../clients/language-policy-for-file.js";
import {
	explainServersForFile,
	getServersForFileWithConfig,
	initLSPConfig,
	loadLSPConfig,
	primaryServerId,
	registerLSPConfig,
	resolveLspCwdForFile,
	type RegisteredLSPConfig,
} from "../../clients/lsp/config.js";
import { lspLanguageIdForFile } from "../../clients/lsp/language-id.js";
import {
	LSP_ROOT_DECLINED,
	TypeScriptServer,
} from "../../clients/lsp/server.js";
import { isAuxiliary } from "../../clients/lsp/server-traits.js";
import { useLanguageConfigFixture } from "../support/language-config-fixture.js";

const fx = useLanguageConfigFixture("pi-lens-languages-");

const FILES: Record<string, string> = {
	"a.zsh": "echo zsh\n",
	"zsh-shebang.sh": "#!/usr/bin/env zsh\necho\n",
	"bash-shebang.sh": "#!/bin/bash\necho\n",
	"plain.sh": "echo\n",
	"x.py": "print(1)\n",
	"a.ts": "export {};\n",
	".zshrc": "setopt extendedglob\n",
	"functions/myfunc": "echo func\n",
	"bin/tool": "#!/usr/bin/env python3\nprint(1)\n",
	"bin/deploy": "#!/bin/zsh\necho\n",
	"bin/notes": "plain text\n",
};

function writeFiles(dir = fx.projectDir): void {
	for (const [name, content] of Object.entries(FILES)) {
		const target = path.join(dir, name);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content);
	}
}

/** Write `project` config plus the fixture files, and register the config. */
async function configured(
	project?: Record<string, unknown>,
): Promise<RegisteredLSPConfig> {
	if (project) fx.writeProject(project);
	writeFiles();
	return registerLSPConfig(await loadLSPConfig(fx.projectDir, fx.home));
}

/** A policy-free sibling project with the same files. */
async function control(): Promise<{
	dir: string;
	config: RegisteredLSPConfig;
}> {
	const dir = path.join(fx.home, "control");
	writeFiles(dir);
	return { dir, config: registerLSPConfig(await loadLSPConfig(dir, fx.home)) };
}

const at = (name: string): string => path.join(fx.projectDir, name);

/** Attached LANGUAGE servers (auxiliaries attach by their own rules). */
function attached(file: string, config: RegisteredLSPConfig): string[] {
	return explainServersForFile(file, config)
		.filter((d) => d.selected && !isAuxiliary(d.server))
		.map((d) => d.server.id);
}

function reasonOf(
	file: string,
	config: RegisteredLSPConfig,
	id: string,
): string | undefined {
	return explainServersForFile(file, config).find((d) => d.server.id === id)
		?.reason;
}

const verdicts = (file: string, config: RegisteredLSPConfig) =>
	explainServersForFile(file, config).map((d) => [d.server.id, d.reason]);

describe("languages.<id>.lsp — no default change", () => {
	it.each([
		["nothing is declared", undefined, Object.keys(FILES)],
		["the entry is empty", { languages: {} }, Object.keys(FILES)],
		[
			"the policy does not govern the file",
			{ languages: { zsh: { lsp: { server: "shuck" } } } },
			["bash-shebang.sh", "plain.sh", "x.py", "a.ts"],
		],
		[
			"the policy sets no lsp field",
			{ languages: { shell: { lsp: {} }, python: { files: [] } } },
			["a.zsh", "plain.sh", "x.py"],
		],
	])("matches the policy-free control when %s", async (_, project, names) => {
		const base = await control();
		const config = await configured(project);
		if (!project || Object.keys(project.languages ?? {}).length === 0)
			expect(config.languages).toBeUndefined();
		for (const name of names)
			expect(verdicts(at(name), config)).toEqual(
				verdicts(path.join(base.dir, name), base.config),
			);
	});
});

describe("languages.<id>.lsp — the configured server", () => {
	it("routes zsh files to the named server by dialect, not extension", async () => {
		const config = await configured({
			languages: { zsh: { lsp: { server: "shuck" } } },
		});
		// By default a zsh-shebang `.sh` gets NO language server: bash refuses it
		// (`pathFilter`) and shuck does not claim `.sh`.
		expect(reasonOf(at("zsh-shebang.sh"), config, "shuck")).toBe(
			"configured-for-language",
		);
		expect(attached(at("zsh-shebang.sh"), config)).toEqual(["shuck"]);
		expect(reasonOf(at("zsh-shebang.sh"), config, "bash")).toBe(
			"not-configured-for-language",
		);
		expect(attached(at("a.zsh"), config)).toEqual(["shuck"]);
		expect(reasonOf(at("bash-shebang.sh"), config, "bash")).toBe("selected");
	});

	it("climbs from shebang to language for extensionless scripts", async () => {
		const config = await configured({
			languages: {
				python: { lsp: { server: "python-jedi" } },
				zsh: { lsp: { server: "shuck" } },
			},
		});
		expect(attached(at("bin/tool"), config)).toEqual(["python-jedi"]);
		expect(attached(at("bin/deploy"), config)).toEqual(["shuck"]);
		expect(reasonOf(at("bin/notes"), config, "python-jedi")).toBe(
			"extension-mismatch",
		);
	});

	it("admits files the registry cannot place through `files` patterns", async () => {
		const config = await configured({
			languages: {
				zsh: { files: [".zshrc", "functions/*"], lsp: { server: "shuck" } },
			},
		});
		for (const name of [".zshrc", "functions/myfunc"]) {
			expect(reasonOf(at(name), config, "shuck")).toBe(
				"configured-for-language",
			);
			expect(attached(at(name), config)).toEqual(["shuck"]);
		}
	});

	it("anchors `files` patterns to the config file that declared them", async () => {
		fx.writeGlobal({
			languages: { zsh: { files: ["functions/*"], lsp: { server: "shuck" } } },
		});
		const project = await configured({
			languages: {
				bash: { files: ["/scripts/*"], lsp: { server: "bash" } },
			},
		});
		fx.writeFile("scripts/run", "echo\n");
		fx.writeFile("sub/scripts/run", "echo\n");
		// A global `functions/*` is relative to $HOME, so it no longer captures
		// every project's `functions/` directory (the TypeScript LSP keeps it).
		const ts = fx.writeFile("functions/index.ts", "export {};\n");
		expect(attached(ts, project)).toContain("typescript");
		// A leading `/` roots the pattern at the declaring file's directory.
		expect(attached(at("scripts/run"), project)).toEqual(["bash"]);
		expect(attached(at("sub/scripts/run"), project)).toEqual([]);
	});

	it("anchors a global `files` pattern at $HOME", async () => {
		vi.stubEnv("HOME", fx.home);
		try {
			fx.writeGlobal({
				languages: {
					zsh: { files: [".zsh/functions/*"], lsp: { server: "shuck" } },
				},
			});
			const fn = path.join(fx.home, ".zsh", "functions", "prompt_setup");
			fs.mkdirSync(path.dirname(fn), { recursive: true });
			fs.writeFileSync(fn, "echo\n");
			const config = await configured();
			expect(attached(fn, config)).toEqual(["shuck"]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	// Recurrence (#5838 r4 F1): the LSP projection ranked `files` entries
	// without the resolution's documents, so the global entry kept its farther
	// slot and its server attached where lint and format took the project's.
	it("lets the nearer file's `files` entry choose the server, as lint and format do", async () => {
		fx.writeGlobal({
			languages: { zsh: { files: ["*.rc"], lsp: { server: "shuck" } } },
		});
		const config = await configured({
			languages: { bash: { files: ["*.rc"], lsp: { server: "bash" } } },
		});
		const rc = fx.writeFile("x.rc", "echo\n");
		expect(attached(rc, config)).toEqual(["bash"]);
		expect(languagePolicyForFilePath(rc)?.match.policy.key).toBe("bash");
	});

	// Recurrence (#5838 r4 F2): a policy that forced the TypeScript server in
	// a Deno project kept deno off, and the TypeScript root still declined the
	// file (#5720), so the file had no language server at all.
	it("starts a TypeScript server forced with apply: always in a Deno project", async () => {
		fx.writeGlobal({
			languages: {
				typescript: { lsp: { server: "typescript", apply: "always" } },
			},
		});
		fs.writeFileSync(path.join(fx.projectDir, "deno.json"), "{}\n");
		await configured();
		await initLSPConfig(fx.projectDir);
		expect(primaryServerId(at("a.ts"))).toBe("typescript");
		expect(await resolveLspCwdForFile(at("a.ts"), fx.projectDir)).toBeDefined();
	});

	it("still declines the TypeScript root in a Deno project when the choice steps aside", async () => {
		fx.writeGlobal({
			languages: { typescript: { lsp: { server: "typescript" } } },
		});
		fs.writeFileSync(path.join(fx.projectDir, "deno.json"), "{}\n");
		await configured();
		await initLSPConfig(fx.projectDir);
		expect(await TypeScriptServer.root(at("a.ts"))).toBe(LSP_ROOT_DECLINED);
	});

	it("opens a policy-placed file with its language's LSP id", async () => {
		await configured({
			languages: { zsh: { files: [".zshrc"], lsp: { server: "shuck" } } },
		});
		await initLSPConfig(fx.projectDir);
		// Without the policy, `.zshrc` has no name or extension id.
		expect(lspLanguageIdForFile(at(".zshrc"))).toBe("shellscript");
		expect(lspLanguageIdForFile(at("x.py"))).toBe("python");
		expect(lspLanguageIdForFile(at("functions/myfunc"))).toBe("plaintext");
	});

	// Recurrence (#5838 r6 G2): `lspLanguageIdForFile` tried the name or
	// extension id first, so a `files` placement chose the server but the file
	// still opened as `json` (comments rejected, #4636) or `typescript`;
	// docs/languages.md promises "a `files` match wins over the file's
	// extension". The no-placement arms pin the unchanged id (G2a).
	it("opens a file a `files` entry placed under that language's id, not its extension's", async () => {
		await configured({
			languages: {
				jsonc: { files: ["settings.json"], lint: { enabled: false } },
				typescriptreact: { files: ["foo.ts"], lint: { enabled: false } },
			},
		});
		fx.writeFile("settings.json", "{}\n");
		fx.writeFile("other.json", "{}\n");
		fx.writeFile("foo.ts", "export {};\n");
		await initLSPConfig(fx.projectDir);
		expect(lspLanguageIdForFile(at("settings.json"))).toBe("jsonc");
		expect(lspLanguageIdForFile(at("foo.ts"))).toBe("typescriptreact");
		// A file the patterns do not match keeps its extension's id (G2a).
		expect(lspLanguageIdForFile(at("other.json"))).toBe("json");
		expect(lspLanguageIdForFile(at("a.ts"))).toBe("typescript");
	});

	it("keeps every extension id when no `files` entry exists (G2a)", async () => {
		await configured({
			languages: { python: { lint: { enabled: false } } },
		});
		fx.writeFile("settings.json", "{}\n");
		await initLSPConfig(fx.projectDir);
		expect(lspLanguageIdForFile(at("settings.json"))).toBe("json");
		expect(lspLanguageIdForFile(at("a.ts"))).toBe("typescript");
		expect(lspLanguageIdForFile(at("x.py"))).toBe("python");
		expect(lspLanguageIdForFile(at(".zshrc"))).toBe("plaintext");
	});

	it("makes the named server the runtime's primary", async () => {
		await configured({ languages: { shell: { lsp: { server: "shuck" } } } });
		await initLSPConfig(fx.projectDir);
		const servers = getServersForFileWithConfig(at("plain.sh"));
		expect(servers.find((s) => !isAuxiliary(s))?.id).toBe("shuck");
		expect(servers.map((s) => s.id)).not.toContain("bash");
	});

	it("attaches no language server for enabled: false, keeping auxiliaries", async () => {
		const base = await control();
		const config = await configured({
			languages: { python: { lsp: { enabled: false } } },
		});
		expect(attached(at("x.py"), config)).toEqual([]);
		expect(reasonOf(at("x.py"), config, "python")).toBe(
			"not-configured-for-language",
		);
		const auxiliaries = (cfg: RegisteredLSPConfig, file: string) =>
			explainServersForFile(file, cfg)
				.filter((d) => d.selected && isAuxiliary(d.server))
				.map((d) => d.server.id);
		expect(auxiliaries(config, at("x.py"))).toEqual(
			auxiliaries(base.config, path.join(base.dir, "x.py")),
		);
	});

	it("keeps a disabled server off even when the policy names it", async () => {
		const config = await configured({
			lsp: { disabledServers: ["shuck"] },
			languages: { zsh: { lsp: { server: "shuck" } } },
		});
		expect(reasonOf(at("a.zsh"), config, "shuck")).toBe("disabled-by-config");
	});

	it("takes the most specific key: the dialect before shell", async () => {
		const config = await configured({
			languages: {
				shell: { lsp: { server: "bash" } },
				zsh: { lsp: { server: "shuck" } },
			},
		});
		expect(attached(at("a.zsh"), config)).toEqual(["shuck"]);
		expect(attached(at("plain.sh"), config)).toEqual(["bash"]);
	});

	it.each([
		["a project server inherits the global enabled: false", {}, []],
		// #195: a project cannot re-enable an LSP a farther tier turned off.
		["a project enabled: true cannot lift it", { enabled: true }, []],
	])(
		"merges field by field across tiers (#195): %s",
		async (_, extra, expected) => {
			fx.writeGlobal({ languages: { python: { lsp: { enabled: false } } } });
			const config = await configured({
				languages: { python: { lsp: { server: "python-jedi", ...extra } } },
			});
			expect(attached(at("x.py"), config)).toEqual(expected);
		},
	);

	it.each(["trusted", "untrusted"] as const)(
		"takes the nearer file's server over the global one (%s project)",
		async (state) => {
			(await import("../../clients/project-trust.js")).setProjectTrustState(
				state,
			);
			fx.writeGlobal({ languages: { zsh: { lsp: { server: "shuck" } } } });
			const config = await configured({
				languages: { zsh: { lsp: { server: "bash" } } },
			});
			expect(attached(at("a.zsh"), config)).toEqual(["bash"]);
		},
	);

	it("gives no server, not the default, when an untrusted project names its own server", async () => {
		(await import("../../clients/project-trust.js")).setProjectTrustState(
			"untrusted",
		);
		const config = await configured({
			lsp: {
				servers: {
					myzsh: { name: "My zsh", command: "/bin/echo", extensions: [".zsh"] },
				},
			},
			languages: { zsh: { lsp: { server: "myzsh" } } },
		});
		expect(attached(at("a.zsh"), config)).toEqual([]);
		// Not silent: the warning names the setting and says why (#195).
		const notice = fx.notified.find((m) =>
			m.includes("languages.zsh.lsp.server"),
		);
		expect(notice).toContain("[PILENS_CFG_0005]");
		expect(notice).toContain("pi project trust refused it");
	});

	it("steps a global server aside for a project marker that already chooses one (#5840)", async () => {
		fx.writeGlobal({
			languages: { python: { lsp: { server: "python-jedi" } } },
		});
		fs.writeFileSync(path.join(fx.projectDir, "pyrightconfig.json"), "{}\n");
		const config = await configured();
		const { dir, config: base } = await control();
		fs.writeFileSync(path.join(dir, "pyrightconfig.json"), "{}\n");
		expect(attached(at("x.py"), config)).toEqual(
			attached(path.join(dir, "x.py"), base),
		);
		expect(attached(at("x.py"), config)).not.toEqual(["python-jedi"]);
	});

	it("applies a global server in a project with no server marker (#5840)", async () => {
		fx.writeGlobal({
			languages: { python: { lsp: { server: "python-jedi" } } },
		});
		const config = await configured();
		expect(attached(at("x.py"), config)).toEqual(["python-jedi"]);
	});

	it("applies a server marked apply: always over the project's marker (#5840)", async () => {
		fx.writeGlobal({
			languages: {
				python: { lsp: { server: "python-jedi", apply: "always" } },
			},
		});
		fs.writeFileSync(path.join(fx.projectDir, "pyrightconfig.json"), "{}\n");
		const config = await configured();
		expect(attached(at("x.py"), config)).toEqual(["python-jedi"]);
	});

	it("admits a custom lsp.servers entry as the primary", async () => {
		const config = await configured({
			lsp: {
				servers: {
					mysh: { name: "My", extensions: [".myx"], command: "mysh-lsp" },
				},
			},
			languages: { shell: { lsp: { server: "mysh" } } },
		});
		// Custom servers come after the built-ins, so by default one never
		// outranks bash for `.sh`.
		expect(attached(at("plain.sh"), config)).toEqual(["mysh"]);
		// ...and after the auxiliaries: the runtime list puts the configured
		// server first, so it is the primary every consumer reads.
		await initLSPConfig(fx.projectDir);
		expect(getServersForFileWithConfig(at("plain.sh"))[0]?.id).toBe("mysh");
	});
});

describe("languages.<id>.lsp — validation", () => {
	it.each([
		["an unknown server", "shuk", "not a known LSP server"],
		["an auxiliary server", "typos", "cannot be a primary"],
	])(
		"attaches nothing for %s, with a record that does not quote it",
		async (_, server, says) => {
			const config = await configured({
				languages: { shell: { lsp: { server } } },
			});
			expect(config.languages?.entries.get("shell")?.lsp?.unusable).toBe(true);
			expect(attached(at("plain.sh"), config)).toEqual([]);
			const notice = fx.notified.find((m) =>
				m.includes("languages.shell.lsp.server"),
			);
			expect(notice).toContain("[PILENS_CFG_0005]");
			expect(notice).toContain(says);
			expect(notice).not.toContain(`"${server}"`);
		},
	);

	it("reports a misspelled domain or field instead of dropping it silently", async () => {
		await configured({
			languages: {
				python: { formatting: { enabled: false }, lint: { tool: ["mypy"] } },
			},
		});
		for (const setting of ["python.formatting", "python.lint.tool"])
			expect(
				fx.notified.some(
					(m) =>
						m.includes(`languages.${setting} is not a known setting`) &&
						m.includes("[PILENS_CFG_0005]"),
				),
			).toBe(true);
	});

	it("reports a field named like a built-in method instead of throwing", async () => {
		await configured({ languages: { python: { toString: {} } } });
		expect(
			fx.notified.some((m) =>
				m.includes("languages.python.toString is not a known setting"),
			),
		).toBe(true);
	});

	it("leaves an auxiliary named as the server to its own matching", async () => {
		const config = await configured({
			languages: { shell: { lsp: { server: "typos" } } },
		});
		const { dir, config: base } = await control();
		expect(reasonOf(at("plain.sh"), config, "typos")).toBe(
			reasonOf(path.join(dir, "plain.sh"), base, "typos"),
		);
		expect(reasonOf(at("plain.sh"), config, "typos")).not.toBe(
			"configured-for-language",
		);
	});

	it("drops an unknown language key, including a dispatch kind", async () => {
		const config = await configured({
			languages: { jsts: { lsp: { server: "deno" } } },
		});
		expect(config.languages).toBeUndefined();
		expect(
			fx.notified.some(
				(m) =>
					m.includes("[PILENS_CFG_0005]") &&
					m.includes("not a known language id"),
			),
		).toBe(true);
	});
});

describe("languages — effective_config", () => {
	async function viewOf(file: string): Promise<EffectiveFileView> {
		const view = (await effectiveConfig({
			cwd: fx.projectDir,
			homeDir: fx.home,
			redact: true,
			file: at(file),
		})) as EffectiveConfigView;
		return view.file as EffectiveFileView;
	}

	it("names the governing policy, how it matched, and the domain's provenance", async () => {
		await configured({ languages: { zsh: { lsp: { server: "shuck" } } } });
		const file = await viewOf("zsh-shebang.sh");
		expect(file.languagePolicy).toMatchObject({
			key: "zsh",
			via: "language",
			languageSource: "name",
			dialect: { dialect: "zsh", source: "shebang" },
			domains: { lsp: { server: "shuck" } },
		});
		const shuck = file.servers.find((s) => s.id === "shuck");
		expect(shuck).toMatchObject({
			selected: true,
			reason: "configured-for-language",
		});
		expect(shuck?.decidedBy?.tier).toBe("project");
		expect(file.servers.find((s) => s.id === "bash")?.reason).toBe(
			"not-configured-for-language",
		);
	});

	it("lists each area that stepped aside, with the project's choice (#5840)", async () => {
		fx.writeGlobal({
			languages: {
				python: {
					lsp: { server: "python-jedi" },
					format: { formatter: "black" },
				},
			},
		});
		fs.writeFileSync(path.join(fx.projectDir, "pyrightconfig.json"), "{}\n");
		await configured();
		const file = await viewOf("x.py");
		expect(file.languagePolicy?.domains.lsp).toMatchObject({
			apply: "unconfigured",
		});
		expect(file.languagePolicy?.yieldsTo?.lsp).toMatchObject({
			tool: "pyright",
		});
		expect(file.languagePolicy?.yieldsTo?.lsp?.file).toMatch(
			/pyrightconfig\.json$/,
		);
		expect(file.languagePolicy?.yieldsTo?.format).toBeUndefined();
		expect(file.languagePolicy?.overrides).toBeUndefined();
	});

	it("names the nearer file's entry for a `files` pattern two files share (#5838 r4 F1)", async () => {
		fx.writeGlobal({
			languages: { zsh: { files: ["*.rc"], lsp: { server: "shuck" } } },
		});
		await configured({
			languages: { bash: { files: ["*.rc"], lsp: { server: "bash" } } },
		});
		fx.writeFile("x.rc", "echo\n");
		const file = await viewOf("x.rc");
		expect(file.languagePolicy?.key).toBe("bash");
		expect(file.servers.find((s) => s.id === "bash")?.selected).toBe(true);
	});

	// Recurrence (#5838 r4 F2): the view showed the forced server selected
	// and nothing about the Deno project it overrides.
	it("lists the project's own server choice that a forced server overrides", async () => {
		fx.writeGlobal({
			languages: {
				typescript: { lsp: { server: "typescript", apply: "always" } },
			},
		});
		fs.writeFileSync(path.join(fx.projectDir, "deno.json"), "{}\n");
		await configured();
		const policy = (await viewOf("a.ts")).languagePolicy;
		expect(policy?.overrides?.lsp).toMatchObject({ tool: "deno" });
		expect(policy?.overrides?.lsp?.file).toMatch(/deno\.json$/);
		expect(policy?.yieldsTo).toBeUndefined();
	});

	it("lists no override when the forced server is the one the project chose", async () => {
		fx.writeGlobal({
			languages: { python: { lsp: { server: "python", apply: "always" } } },
		});
		fs.writeFileSync(path.join(fx.projectDir, "pyrightconfig.json"), "{}\n");
		await configured();
		const policy = (await viewOf("x.py")).languagePolicy;
		expect(policy?.domains.lsp).toMatchObject({ server: "python" });
		expect(policy?.overrides).toBeUndefined();
	});

	// Recurrence (#5838 r4 F4): the view probed formatter config from the
	// workspace folder while the runtime probes from the edited file's folder,
	// so a nested package's `.prettierrc` changed the formatter but not the view.
	it("finds a nested package's formatter config where the runtime finds it", async () => {
		fx.writeGlobal({
			languages: { typescript: { format: { formatter: "biome" } } },
		});
		await configured();
		fx.writeFile("pkg/.prettierrc", "{}\n");
		const nested = fx.writeFile("pkg/a.ts", "export {};\n");
		const runtime = await getFormattersForFile(nested, path.dirname(nested));
		expect(runtime.map((f) => f.name)).toEqual(["prettier"]);
		expect((await viewOf("pkg/a.ts")).languagePolicy?.yieldsTo?.format).toEqual(
			{
				tool: "prettier",
			},
		);
	});

	// Recurrence (#5838 r4 F6): the LSP decision named the domain's first
	// provenance leaf, the global `apply`, not the project's `enabled: false`.
	it("credits a project's lsp enabled: false to that field", async () => {
		fx.writeGlobal({
			languages: {
				typescript: { lsp: { server: "typescript", apply: "always" } },
			},
		});
		await configured({
			languages: { typescript: { lsp: { enabled: false } } },
		});
		const ts = (await viewOf("a.ts")).servers.find(
			(s) => s.id === "typescript",
		);
		expect(ts?.reason).toBe("not-configured-for-language");
		expect(ts?.decidedBy).toMatchObject({
			key: "/languages/typescript/lsp/enabled",
			tier: "project",
		});
	});

	it("credits a custom server's selection to the policy, not its definition", async () => {
		fx.writeGlobal({
			lsp: {
				servers: {
					myzsh: { name: "My zsh", command: "/bin/echo", extensions: [".zsh"] },
				},
			},
		});
		await configured({ languages: { zsh: { lsp: { server: "myzsh" } } } });
		const myzsh = (await viewOf("a.zsh")).servers.find((s) => s.id === "myzsh");
		expect(myzsh?.reason).toBe("configured-for-language");
		expect(myzsh?.decidedBy?.tier).toBe("project");
	});

	it("reports a shebang-placed script's evidence", async () => {
		await configured({
			languages: { python: { lsp: { server: "python-jedi" } } },
		});
		expect((await viewOf("bin/tool")).languagePolicy).toMatchObject({
			key: "python",
			via: "language",
			languageSource: "shebang",
		});
	});

	it("renders no policy for a file the config does not govern", async () => {
		await configured({ languages: { zsh: { lsp: { server: "shuck" } } } });
		expect((await viewOf("x.py")).languagePolicy).toBeUndefined();
	});
});
