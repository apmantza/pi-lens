// flake-shape: real-process-spawn — the defect is markdownlint-cli2's own
// config handling (`"fix": true` in a directory config makes a lint run write
// the file); a double cannot model its option merge or its fix pass.
/**
 * #5119. markdownlint-cli2 has no CLI switch that turns a project's
 * `"fix": true` off, so the diagnostics-only dispatch run rewrote the user's
 * file. Recurrence this guards: `markdownlint.ts` spawned
 * `<cli2> [--config core.json] <file>` with nothing between a project
 * `.markdownlint-cli2.jsonc` and the fix pass. Driven through the production
 * entry points with the real module: the runner via `runner.run`, and the
 * autofix stage via `runAutofix`, which must keep fixing.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import markdownlintRunner from "../../clients/dispatch/runners/markdownlint.js";
import { readOnlyCheckInvocation } from "../../clients/dispatch/runners/utils/read-only-check.js";
import { runAutofix } from "../../clients/pipeline.js";
import { setProjectTrustState } from "../../clients/project-trust.js";
import { safeSpawnAsync } from "../../clients/safe-spawn.js";
import { makeRunnerCtx } from "../support/runner-ctx.js";
import { removeTempDirSync } from "./test-utils.js";

// lane: the real-bytes tool tree puts markdownlint-cli2 on PATH (the same
// lane that supplies ruff); a runner without it skips the case visibly instead
// of mocking the module.
const CLI2_PACKAGE = (() => {
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		try {
			const bin = fs.realpathSync(path.join(dir, "markdownlint-cli2"));
			return path.dirname(bin);
		} catch {
			// not in this PATH entry
		}
	}
	return null;
})();
const hasCli2 = CLI2_PACKAGE !== null;

/** Install the real package into the project the way npm lays it out. */
function linkCli2(into: string): void {
	const modules = path.join(into, "node_modules");
	fs.mkdirSync(path.join(modules, ".bin"), { recursive: true });
	fs.symlinkSync(
		CLI2_PACKAGE as string,
		path.join(modules, "markdownlint-cli2"),
		"dir",
	);
	fs.symlinkSync(
		"../markdownlint-cli2/markdownlint-cli2-bin.mjs",
		path.join(modules, ".bin", "markdownlint-cli2"),
	);
}

// MD009 (trailing spaces) is deterministic-fixable; MD041 is off so the
// fixture needs no heading.
const SOURCE = "# Title\n\ntext   \n";
const FIXED = "# Title\n\ntext\n";

let cwd: string;
let filePath: string;

function dropNodeDeclaration(): void {
	fs.unlinkSync(path.join(cwd, "package.json"));
	fs.unlinkSync(path.join(cwd, "package-lock.json"));
}

function autofix(file = filePath, base = cwd, acquire?: () => void) {
	return runAutofix(
		file,
		base,
		() => false,
		() => {},
		{
			biomeClient: {} as never,
			ruffClient: {} as never,
			fixedThisTurn: new Set<string>(),
		},
		undefined,
		acquire
			? {
					acquire: async () => acquire(),
					enter: async () => {},
					release: () => {},
				}
			: undefined,
	);
}

beforeEach(() => {
	setProjectTrustState("trusted");
	cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-5119-md-"));
	fs.mkdirSync(path.join(cwd, ".git"));
	fs.writeFileSync(
		path.join(cwd, ".markdownlint-cli2.jsonc"),
		'{ "fix": true }\n',
	);
	// The autofix gate wants the project to declare the tool (package + lockfile).
	fs.writeFileSync(
		path.join(cwd, "package.json"),
		JSON.stringify({ devDependencies: { "markdownlint-cli2": "^0.23.2" } }),
	);
	fs.writeFileSync(
		path.join(cwd, "package-lock.json"),
		JSON.stringify({
			lockfileVersion: 3,
			packages: {
				"": {},
				"node_modules/markdownlint-cli2": { version: "0.23.2" },
			},
		}),
	);
	if (hasCli2) {
		linkCli2(cwd);
		// The runner's PATH rung resolves the bare command name; leading with the
		// project's own bin pins WHICH cli2 the runner and the autofix stage use.
		vi.stubEnv(
			"PATH",
			`${path.join(cwd, "node_modules", ".bin")}${path.delimiter}${process.env.PATH ?? ""}`,
		);
	}
	filePath = path.join(cwd, "doc.md");
	fs.writeFileSync(filePath, SOURCE);
});

afterEach(() => {
	vi.unstubAllEnvs();
	removeTempDirSync(cwd);
});

describe.skipIf(!hasCli2)(
	"a diagnostics-only markdownlint pass never writes the file (#5119)",
	() => {
		it("runner keeps the bytes and still reports MD009 under a project fix: true", async () => {
			const result = await markdownlintRunner.run(
				makeRunnerCtx(filePath, cwd, { kind: "markdown" }) as never,
			);

			expect(fs.readFileSync(filePath, "utf-8")).toBe(SOURCE);
			expect(result.diagnostics.map((d) => d.rule)).toContain("MD009");
		});

		// #1884: cli2 loads a directory's config only when it lints a file there,
		// so the marker says whether the run left the dispatched file.
		it("runner lints only the dispatched file when config globs match others", async () => {
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ globs: ["**/*.md"] }),
			);
			const docs = path.join(cwd, "docs");
			const marker = path.join(cwd, "sibling-linted.txt");
			fs.mkdirSync(docs);
			fs.writeFileSync(path.join(docs, "other.md"), SOURCE);
			fs.writeFileSync(
				path.join(docs, ".markdownlint.cjs"),
				`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "linted"); module.exports = {};`,
			);

			const result = await markdownlintRunner.run(
				makeRunnerCtx(filePath, cwd, { kind: "markdown" }) as never,
			);

			expect(result.diagnostics.map((d) => d.rule)).toEqual(["MD009"]);
			expect(fs.existsSync(marker)).toBe(false);
		});

		// #1884: cli2 exits 1 for a sibling's finding, and the runner reported
		// that as a fault of the file it was asked about.
		it("runner reports a clean file as clean when a sibling has findings", async () => {
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ globs: ["*.md"] }),
			);
			fs.writeFileSync(filePath, FIXED);
			fs.writeFileSync(path.join(cwd, "sibling.md"), SOURCE);

			const result = await markdownlintRunner.run(
				makeRunnerCtx(filePath, cwd, { kind: "markdown" }) as never,
			);

			expect(result.diagnostics).toEqual([]);
			expect(result.status).toBe("succeeded");
		});

		// #1884: cli2 reads its target as a glob; under `--no-globs` these
		// linted no file.
		it.each([
			"app/(m)/page.md",
			"notes (1).md",
			"a{b,c}/doc.md",
			"pages/[[...slug]].md",
			"a+(b)/doc.md",
			"it's.md",
			"a,b.md",
			"ex!cl.md",
			"#h.md",
			"ελληνικά/σ.md",
		])("runner reports the finding in %s under config globs", async (name) => {
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ globs: ["**/*.md"] }),
			);
			const target = path.join(cwd, name);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, SOURCE);

			const result = await markdownlintRunner.run(
				makeRunnerCtx(target, cwd, { kind: "markdown" }) as never,
			);

			expect(result.diagnostics.map((d) => d.rule)).toEqual(["MD009"]);
		});

		// #1884: real cli2's answers for a file it did not lint.
		it.each([
			["doc.md", { ignores: ["doc.md"] }],
			["app/(m)/page.md", {}],
			["{a,b}.md", {}],
		])("runner reads %s under %j as not linted", async (name, config) => {
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify(config),
			);
			const target = path.join(cwd, name);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, SOURCE);
			// A clean neighbour: cli2 reads `{a,b}.md` as this file.
			fs.writeFileSync(path.join(cwd, "a.md"), FIXED);

			const result = await markdownlintRunner.run(
				makeRunnerCtx(target, cwd, { kind: "markdown" }) as never,
			);

			expect(result.skipReason).toBe("no-files-matched");
		});

		it("runner keeps a file the config globs exclude out of the lint", async () => {
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ globs: ["*.md", "!doc.md"] }),
			);
			fs.writeFileSync(path.join(cwd, "sibling.md"), SOURCE);

			const result = await markdownlintRunner.run(
				makeRunnerCtx(filePath, cwd, { kind: "markdown" }) as never,
			);

			expect(result.diagnostics).toEqual([]);
			expect(result.skipReason).toBe("no-files-matched");
		});

		it("autofix stage still fixes the same file", async () => {
			const result = await autofix();

			expect(
				result.autofixTools.some((t) => t.startsWith("markdownlint:")),
			).toBe(true);
			expect(fs.readFileSync(filePath, "utf-8")).toBe(FIXED);
		});

		it("autofix does not fix a sibling named by config globs", async () => {
			// The mutation hold covers the target, not config globs.
			dropNodeDeclaration();
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ globs: ["*.md"] }),
			);
			const sibling = path.join(cwd, "sibling.md");
			fs.writeFileSync(sibling, SOURCE);

			await autofix();

			expect(fs.readFileSync(filePath, "utf-8")).toBe(FIXED);
			expect(fs.readFileSync(sibling, "utf-8")).toBe(SOURCE);
		});

		it("autofix preserves the project ignore list", async () => {
			dropNodeDeclaration();
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ ignores: ["doc.md"] }),
			);

			await autofix();

			expect(fs.readFileSync(filePath, "utf-8")).toBe(SOURCE);
			const other = path.join(cwd, "other.md");
			fs.writeFileSync(other, SOURCE);
			await autofix(other);
			expect(fs.readFileSync(other, "utf-8")).toBe(FIXED);
		});

		it("autofix honors gitignore settings", async () => {
			dropNodeDeclaration();
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ gitignore: true }),
			);
			fs.writeFileSync(path.join(cwd, ".gitignore"), "doc.md\n");

			await autofix();

			expect(fs.readFileSync(filePath, "utf-8")).toBe(SOURCE);
			const other = path.join(cwd, "other.md");
			fs.writeFileSync(other, SOURCE);
			await autofix(other);
			expect(fs.readFileSync(other, "utf-8")).toBe(FIXED);
		});

		it("autofix with a Node lockfile preserves negative config globs", async () => {
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ globs: ["!doc.md"] }),
			);

			await autofix();

			expect(fs.readFileSync(filePath, "utf-8")).toBe(SOURCE);
		});

		it("autofix preserves negative config globs", async () => {
			dropNodeDeclaration();
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ globs: ["!doc.md"] }),
			);

			await autofix();

			expect(fs.readFileSync(filePath, "utf-8")).toBe(SOURCE);
		});

		it("autofix does not treat the target name as a glob", async () => {
			dropNodeDeclaration();
			const target = path.join(cwd, "[R]EADME.md");
			const sibling = path.join(cwd, "README.md");
			fs.writeFileSync(target, SOURCE);
			fs.writeFileSync(sibling, SOURCE);

			await autofix(target);

			expect(fs.readFileSync(sibling, "utf-8")).toBe(SOURCE);
		});

		it("preserves negative globs from a YAML config", async () => {
			dropNodeDeclaration();
			fs.unlinkSync(path.join(cwd, ".markdownlint-cli2.jsonc"));
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.yaml"),
				"globs:\n  - '!doc.md'\n",
			);

			await autofix();

			expect(fs.readFileSync(filePath, "utf-8")).toBe(SOURCE);
		});

		it("rechecks config globs after the file hold", async () => {
			dropNodeDeclaration();
			let acquired = false;

			await autofix(filePath, cwd, () => {
				acquired = true;
				fs.writeFileSync(
					path.join(cwd, ".markdownlint-cli2.jsonc"),
					JSON.stringify({ globs: ["!doc.md"] }),
				);
			});

			expect(acquired).toBe(true);
			expect(fs.readFileSync(filePath, "utf-8")).toBe(SOURCE);
		});

		it("does not use a dynamic CLI2 options file for PATH autofix", async () => {
			dropNodeDeclaration();
			fs.unlinkSync(path.join(cwd, ".markdownlint-cli2.jsonc"));
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.cjs"),
				"module.exports = {};\n",
			);

			await autofix();

			expect(fs.readFileSync(filePath, "utf-8")).toBe(SOURCE);
		});

		it("does not load a project config without trust, with a trusted control (AFCMK)", async () => {
			dropNodeDeclaration();
			const marker = path.join(cwd, "loaded.txt");
			fs.writeFileSync(
				path.join(cwd, ".markdownlint.cjs"),
				`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded"); module.exports = {};`,
			);
			// Control: the same fixture under trusted state reaches config
			// execution, so the unknown-trust run's marker-absent assertion
			// proves the trust gate, not an unreachable fallback.
			setProjectTrustState("trusted");
			await autofix();
			expect(fs.existsSync(marker)).toBe(true);

			fs.rmSync(marker, { force: true });
			setProjectTrustState("unknown");
			await autofix();

			expect(fs.existsSync(marker)).toBe(false);
		});

		it("does not load project config on the lockfile route without trust", async () => {
			const marker = path.join(cwd, "loaded.txt");
			fs.writeFileSync(
				path.join(cwd, ".markdownlint.cjs"),
				`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded"); module.exports = {};`,
			);
			setProjectTrustState("untrusted");

			await autofix();

			expect(fs.existsSync(marker)).toBe(false);
			expect(fs.readFileSync(filePath, "utf-8")).toBe(SOURCE);
		});

		it("rechecks trust after the file hold on the lockfile route", async () => {
			const marker = path.join(cwd, "loaded.txt");
			fs.writeFileSync(
				path.join(cwd, ".markdownlint.cjs"),
				`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded"); module.exports = {};`,
			);

			let acquired = false;
			await autofix(filePath, cwd, () => {
				acquired = true;
				fs.rmSync(marker, { force: true });
				setProjectTrustState("untrusted");
			});

			expect(acquired).toBe(true);
			expect(fs.existsSync(marker)).toBe(false);
			expect(fs.readFileSync(filePath, "utf-8")).toBe(SOURCE);
		});

		it("does not load the host config during the PATH probe", async () => {
			dropNodeDeclaration();
			const host = path.join(cwd, "probe-host");
			fs.mkdirSync(host);
			const marker = path.join(host, "loaded.txt");
			fs.writeFileSync(
				path.join(host, ".markdownlint-cli2.cjs"),
				`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded"); module.exports = {};`,
			);
			const previousCwd = process.cwd();
			try {
				process.chdir(host);
				await autofix();
			} finally {
				process.chdir(previousCwd);
			}

			expect(fs.existsSync(marker)).toBe(false);
			expect(fs.readFileSync(filePath, "utf-8")).toBe(FIXED);
		});

		it("rechecks project trust after the file hold", async () => {
			dropNodeDeclaration();
			const marker = path.join(cwd, "loaded.txt");
			fs.writeFileSync(
				path.join(cwd, ".markdownlint.cjs"),
				`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded"); module.exports = {};`,
			);

			// The hold must be taken: if the PATH command never resolves, the
			// fix declines earlier and this assertion would pass vacuously
			// (AFCMK/F12).
			let acquired = false;
			await autofix(filePath, cwd, () => {
				acquired = true;
				setProjectTrustState("untrusted");
			});

			expect(acquired).toBe(true);
			expect(fs.existsSync(marker)).toBe(false);
		});

		it("autofix honors a parent CLI2 config without a Node package", async () => {
			// Config evidence must match the rules that the CLI reads.
			dropNodeDeclaration();
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ config: { MD009: false } }),
			);
			const child = path.join(cwd, "docs");
			fs.mkdirSync(child);
			fs.writeFileSync(path.join(child, ".markdownlintrc"), "{}\n");
			const file = path.join(child, "doc.md");
			fs.writeFileSync(file, "# Title\n\ntext   ");

			await autofix(file, child);

			expect(fs.readFileSync(file, "utf-8")).toBe(SOURCE);
		});

		it("does not expand a parent-relative directory as a glob", async () => {
			dropNodeDeclaration();
			const child = path.join(cwd, "docs[1]");
			const sibling = path.join(cwd, "docs1");
			fs.mkdirSync(child);
			fs.mkdirSync(sibling);
			const file = path.join(child, "doc.md");
			const siblingFile = path.join(sibling, "doc.md");
			fs.writeFileSync(file, SOURCE);
			fs.writeFileSync(siblingFile, SOURCE);

			await autofix(file, child);

			expect(fs.readFileSync(siblingFile, "utf-8")).toBe(SOURCE);
		});

		it("autofix honors a parent config ignore with nested rules", async () => {
			dropNodeDeclaration();
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				JSON.stringify({ ignores: ["docs/doc.md"] }),
			);
			const child = path.join(cwd, "docs");
			fs.mkdirSync(child);
			fs.writeFileSync(path.join(child, ".markdownlint.json"), "{}\n");
			const file = path.join(child, "doc.md");
			const other = path.join(child, "other.md");
			fs.writeFileSync(file, SOURCE);
			fs.writeFileSync(other, SOURCE);

			await autofix(file, child);

			expect(fs.readFileSync(file, "utf-8")).toBe(SOURCE);
			await autofix(other, child);
			expect(fs.readFileSync(other, "utf-8")).toBe(FIXED);
		});

		it("autofix uses a PATH command without a Node package declaration", async () => {
			// A non-Node project can select the tool through its config and PATH.
			dropNodeDeclaration();

			const result = await autofix();

			expect(result.autofixTools).toContain("markdownlint:1");
			expect(fs.readFileSync(filePath, "utf-8")).toBe(FIXED);
		});

		// Recurrence: #5891 r4 (Greptile P1). A trusted project whose only rules
		// file is a `module.exports` `.markdownlint.cjs` lost the autofix master
		// runs, because the admission sent it through the JSON parser. MD012 off
		// in the file proves CLI2 loaded it: MD009 is fixed, the blank lines stay.
		it("autofix applies a module.exports .markdownlint.cjs in a trusted project", async () => {
			fs.rmSync(path.join(cwd, ".markdownlint-cli2.jsonc"));
			fs.writeFileSync(
				path.join(cwd, ".markdownlint.cjs"),
				"module.exports = { MD012: false };\n",
			);
			fs.writeFileSync(filePath, "# Title\n\ntext   \n\n\n\nmore\n");

			const result = await autofix();

			expect(result.autofixTools).toContain("markdownlint:1");
			expect(fs.readFileSync(filePath, "utf-8")).toBe(
				"# Title\n\ntext\n\n\n\nmore\n",
			);
		});

		// Recurrence: a lint path that re-implemented config resolution (stdin,
		// a temp copy) lost a parent directory's config and a nested one. The
		// API must report exactly the lines the CLI reports for the same tree.
		it("reports the same findings, lines and paths as the CLI over parent and nested configs", async () => {
			const nested = path.join(cwd, "docs", "sub");
			fs.mkdirSync(nested, { recursive: true });
			// Parent turns MD041 and MD013 off; the nested config turns MD012 off.
			fs.writeFileSync(
				path.join(cwd, ".markdownlint-cli2.jsonc"),
				'{ "config": { "MD041": false, "MD013": false } }\n',
			);
			fs.writeFileSync(
				path.join(nested, ".markdownlint.jsonc"),
				'{ "MD012": false }\n',
			);
			const doc = path.join(nested, "a.md");
			fs.writeFileSync(
				doc,
				"# Title\n\ntext   \n\n\n\n## Sub\n* item\n- item\nno newline at end",
			);

			const invocation = await readOnlyCheckInvocation({
				tool: "markdownlint",
				command: path.join(cwd, "node_modules", ".bin", "markdownlint-cli2"),
				cwd,
				args: [doc],
			});
			if (invocation.kind !== "spawn") {
				throw new Error(`not checked: ${invocation.reason}`);
			}
			const api = await safeSpawnAsync(invocation.command, invocation.args, {
				timeout: 15000,
				cwd,
			});
			const cli = spawnSync(
				process.execPath,
				[path.join(CLI2_PACKAGE as string, "markdownlint-cli2-bin.mjs"), doc],
				{ cwd, encoding: "utf-8" },
			);

			const findings = (text: string) =>
				text
					.split(/\r?\n/)
					.filter((line) => /:\d+(:\d+)? /.test(line))
					.sort();
			const fromApi = findings(`${api.stdout}${api.stderr}`);
			expect(fromApi.length).toBeGreaterThan(2);
			expect(fromApi.join("\n")).toContain("MD009");
			expect(fromApi.join("\n")).not.toContain("MD012");
			expect(fromApi.join("\n")).not.toContain("MD041");
			expect(fromApi).toEqual(findings(`${cli.stdout}${cli.stderr}`));
			expect(api.status).toBe(cli.status);
		});

		// Recurrence (review r1 F2): cli2 loads a .cjs config by `import(fileUrl)`,
		// which a process caches until restart; the second lint kept the first
		// run's rules after the config was edited to turn one off.
		it("follows an edit of a .markdownlint-cli2.cjs between two lints", async () => {
			const config = path.join(cwd, ".markdownlint-cli2.cjs");
			fs.rmSync(path.join(cwd, ".markdownlint-cli2.jsonc"));
			const lint = async () =>
				(
					await markdownlintRunner.run(
						makeRunnerCtx(filePath, cwd, { kind: "markdown" }) as never,
					)
				).diagnostics.map((d) => d.rule);

			fs.writeFileSync(
				config,
				"module.exports = { config: { MD009: true } };\n",
			);
			const before = await lint();
			fs.writeFileSync(
				config,
				"module.exports = { config: { MD009: false } };\n",
			);
			const after = await lint();

			expect(before).toContain("MD009");
			expect(after).not.toContain("MD009");
		});

		// Recurrence: the package-owned fallback config (`--config core.json`,
		// MD013 off) must still reach `main` when the project has no config.
		it("applies the package-owned fallback config when the project has none", async () => {
			fs.rmSync(path.join(cwd, ".markdownlint-cli2.jsonc"));
			fs.writeFileSync(filePath, `# Title\n\n${"word ".repeat(60)}\n`);

			const result = await markdownlintRunner.run(
				makeRunnerCtx(filePath, cwd, { kind: "markdown" }) as never,
			);

			expect(result.diagnostics.map((d) => d.rule)).not.toContain("MD013");
			expect(fs.readFileSync(filePath, "utf-8")).toContain("word ");
		});
	},
);
