import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { truncateForLedger } from "../../clients/ledger-bounds.js";
import {
	findMarkdownlintConfigFiles,
	markdownlintCli2AllowsNoGlobs,
	markdownlintCli2DeclineReason,
} from "../../clients/tool-config-presence.js";

describe("markdownlint-cli2 config helpers (F4)", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-md-cli2-cfg-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	describe("markdownlintCli2AllowsNoGlobs", () => {
		it("allows non-cli2 config filenames", () => {
			const cfg = path.join(tmpDir, ".markdownlint.json");
			fs.writeFileSync(cfg, '{"default": true}\n');
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(true);
		});

		it.each([".markdownlint-cli2.cjs", ".markdownlint-cli2.mjs"])(
			"rejects executable %s configs",
			(name) => {
				const cfg = path.join(tmpDir, name);
				fs.writeFileSync(cfg, "module.exports = {};\n");
				expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);
			},
		);

		it("allows JSONC with comments and no globs field", () => {
			const cfg = path.join(tmpDir, ".markdownlint-cli2.jsonc");
			fs.writeFileSync(cfg, '// comment\n{ "config": { "MD013": false } }\n');
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(true);
		});

		it("allows JSONC with only positive globs", () => {
			const cfg = path.join(tmpDir, ".markdownlint-cli2.jsonc");
			fs.writeFileSync(cfg, '{ "globs": ["**/*.md", "docs/*.md"] }\n');
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(true);
		});

		it.each(["!README.md", "#README.md"])(
			"rejects JSONC with negative glob %s",
			(negGlob) => {
				const cfg = path.join(tmpDir, ".markdownlint-cli2.jsonc");
				fs.writeFileSync(cfg, JSON.stringify({ globs: ["**/*.md", negGlob] }));
				expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);
			},
		);

		it("rejects JSONC with non-string or non-array globs or non-object root", () => {
			const cfg = path.join(tmpDir, ".markdownlint-cli2.jsonc");
			fs.writeFileSync(cfg, '{ "globs": [123] }\n');
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);

			fs.writeFileSync(cfg, '{ "globs": "*.md" }\n');
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);

			fs.writeFileSync(cfg, "[]\n");
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);

			fs.writeFileSync(cfg, "null\n");
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);
		});

		it("handles YAML configs with positive and negative globs", () => {
			const cfg = path.join(tmpDir, ".markdownlint-cli2.yaml");
			fs.writeFileSync(cfg, "globs:\n  - '**/*.md'\n");
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(true);

			fs.writeFileSync(cfg, "globs:\n  - '**/*.md'\n  - '!CHANGELOG.md'\n");
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);

			fs.writeFileSync(cfg, "globs:\n  - '#ignored.md'\n");
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);
		});

		it("rejects configs larger than 1 MiB or unreadable", () => {
			const cfg = path.join(tmpDir, ".markdownlint-cli2.jsonc");
			fs.writeFileSync(cfg, " ".repeat(1024 * 1024 + 2) + "{}");
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);

			expect(
				markdownlintCli2AllowsNoGlobs(
					path.join(tmpDir, ".markdownlint-cli2.jsonc.missing"),
				),
			).toBe(false);
		});

		it("rejects an unparseable plain rules file with its degradation record (AFCMD)", () => {
			resetDegradationLedger();
			const cfg = path.join(tmpDir, ".markdownlint.json");
			fs.writeFileSync(cfg, "{ not json\n");
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);
			expect(getDegradationSummary()).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						kind: "autofix-agreement-unavailable",
						latestReasons: expect.arrayContaining([
							expect.objectContaining({
								subject: "node:markdownlint",
							}),
						]),
					}),
				]),
			);
		});

		it("allows a plain rules file that parses and applies the 1 MiB cap to it", () => {
			const cfg = path.join(tmpDir, ".markdownlint.json");
			fs.writeFileSync(cfg, '{ "default": true, "line_length": 80 }\n');
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(true);

			fs.writeFileSync(cfg, " ".repeat(1024 * 1024 + 2) + "{}");
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);
		});

		// Recurrence (#5980): a rules file saved with a UTF-8 BOM (Visual Studio,
		// Windows PowerShell 5.1) must still apply. The negative glob proves the
		// parse happened and its setting took effect: a dropped config would
		// decline as unparseable instead. Not red on the pre-fix head (the JSONC
		// reader dropped the BOM itself); it pins the shared reader's decode.
		it.each([".markdownlint-cli2.jsonc", ".markdownlint-cli2.json"])(
			"applies the globs rule of a %s that starts with a UTF-8 BOM (#5980)",
			(name) => {
				const cfg = path.join(tmpDir, name);
				fs.writeFileSync(cfg, "﻿" + '{ "globs": ["**/*.md", "!x.md"] }');
				expect(markdownlintCli2DeclineReason(cfg)).toBe(
					"the markdownlint config cannot be used without its globs",
				);
				fs.writeFileSync(cfg, "﻿" + '// c\n{ "globs": ["**/*.md"], }');
				expect(markdownlintCli2DeclineReason(cfg)).toBeUndefined();
			},
		);

		it("admits a plain .markdownlint.json that starts with a UTF-8 BOM (#5980)", () => {
			const cfg = path.join(tmpDir, ".markdownlint.json");
			fs.writeFileSync(cfg, "﻿" + '{ "default": true, "MD013": false }');
			expect(markdownlintCli2DeclineReason(cfg)).toBeUndefined();
		});

		// Recurrence (#5980): UTF-16 text reached the parser as NUL-interleaved
		// garbage and declined as "cannot be parsed", so the user was told to fix
		// JSON that was fine. The decline names the encoding, and the shared
		// reader records it once.
		it("declines a UTF-16 rules file by its encoding, with one record (#5980)", () => {
			resetDegradationLedger();
			const cfg = path.join(tmpDir, ".markdownlint.json");
			fs.writeFileSync(
				cfg,
				Buffer.concat([
					Buffer.from([0xff, 0xfe]),
					Buffer.from('{ "default": true }\n', "utf16le"),
				]),
			);
			const reason = markdownlintCli2DeclineReason(cfg);
			expect(reason).toContain("UTF-16LE");
			expect(reason).not.toContain("cannot be parsed");
			expect(markdownlintCli2AllowsNoGlobs(cfg)).toBe(false);
			const summary = getDegradationSummary();
			const encoding = summary.filter(
				(entry) => entry.kind === "project-json-unreadable-encoding",
			);
			expect(encoding).toHaveLength(1);
			expect(encoding[0]?.count).toBe(1);
			expect(encoding[0]?.latestReasons[0]?.subject).toBe(
				truncateForLedger(cfg),
			);
			expect(
				summary.find((entry) => entry.kind === "autofix-agreement-unavailable")
					?.latestReasons[0]?.reason,
			).toContain("UTF-16LE");
		});

		// The YAML parser (js-yaml) drops a BOM itself, so a BOM YAML rules file
		// applies its globs without the JSON reader.
		it("applies the globs rule of a .markdownlint-cli2.yaml that starts with a UTF-8 BOM (#5980)", () => {
			const cfg = path.join(tmpDir, ".markdownlint-cli2.yaml");
			fs.writeFileSync(cfg, "\uFEFF" + "globs:\n  - '**/*.md'\n  - '!x.md'\n");
			expect(markdownlintCli2DeclineReason(cfg)).toBe(
				"the markdownlint config cannot be used without its globs",
			);
		});

		// A rules file the reader cannot open (here a directory) keeps the read
		// reason, not "cannot be parsed": the decline names which stage failed.
		it("keeps the read reason when the JSON rules file cannot be opened (#5980)", () => {
			const cfg = path.join(tmpDir, ".markdownlint.json");
			fs.mkdirSync(cfg);
			expect(markdownlintCli2DeclineReason(cfg)).toMatch(
				/^failed to read markdownlint-cli2 config: /,
			);
		});

		// Recurrence: #5891 r4 (Greptile P1). The parser was chosen by a
		// fallback, so a JavaScript rules file reached the JSON parser. A name
		// outside the parser allowlist now declines with its own reason, even
		// when its bytes would parse.
		// #5891 r5 (verifier F14): YAML-only bytes pin each YAML name to the
		// YAML parser; JSONC would reject them.
		it.each([".markdownlint.yaml", ".markdownlint.yml"])(
			"admits %s through the YAML parser",
			(name) => {
				const cfg = path.join(tmpDir, name);
				fs.writeFileSync(cfg, "MD013: false\n");
				expect(markdownlintCli2DeclineReason(cfg)).toBeUndefined();
			},
		);

		it.each([".markdownlintrc", ".markdownlint.toml"])(
			"declines %s, outside the parser allowlist, with its own reason",
			(name) => {
				const cfg = path.join(tmpDir, name);
				fs.writeFileSync(cfg, "{}\n");
				expect(markdownlintCli2DeclineReason(cfg)).toBe(
					"the markdownlint rules config format is not recognised",
				);
			},
		);
	});

	describe("findMarkdownlintConfigFiles", () => {
		it("finds a cli2 config at the project root even when called from a nested directory", () => {
			fs.mkdirSync(path.join(tmpDir, ".git"));
			const rootCfg = path.join(tmpDir, ".markdownlint-cli2.jsonc");
			fs.writeFileSync(rootCfg, "{}\n");
			const nested = path.join(tmpDir, "docs", "sub");
			fs.mkdirSync(nested, { recursive: true });
			fs.writeFileSync(
				path.join(nested, ".markdownlint-cli2.yaml"),
				"config: {}\n",
			);

			expect(findMarkdownlintConfigFiles(nested)).toEqual({
				files: [fs.realpathSync(rootCfg)],
			});
		});

		it("ignores a nested cli2 config when the project root has none", () => {
			fs.mkdirSync(path.join(tmpDir, ".git"));
			const nested = path.join(tmpDir, "docs");
			fs.mkdirSync(nested, { recursive: true });
			fs.writeFileSync(path.join(nested, ".markdownlint-cli2.jsonc"), "{}\n");

			expect(findMarkdownlintConfigFiles(nested)).toBeUndefined();
		});

		it("returns undefined when no config name is present", () => {
			fs.mkdirSync(path.join(tmpDir, ".git"));
			expect(findMarkdownlintConfigFiles(tmpDir)).toBeUndefined();
		});

		// Recurrence: #5891 r5 (CodeRabbit ALcJU). A directory at a later
		// family's name returned undefined, which callers read as no config.
		it("reports a directory at a config name as unusable, not absent", () => {
			fs.mkdirSync(path.join(tmpDir, ".git"));
			fs.writeFileSync(path.join(tmpDir, ".markdownlint-cli2.jsonc"), "{}\n");
			fs.mkdirSync(path.join(tmpDir, ".markdownlint.json"));
			expect(findMarkdownlintConfigFiles(tmpDir)).toEqual({
				unusable:
					"the markdownlint config .markdownlint.json is not a regular file",
			});
		});

		// Recurrence: #5891 r4 (CodeRabbit AKWZf). The finder returned only the
		// first name across both families, so a cli2 options file hid the plain
		// rules file CLI2 also loads, and that file skipped admission.
		it("returns the effective file of each family, by CLI2's precedence", () => {
			fs.mkdirSync(path.join(tmpDir, ".git"));
			for (const name of [
				".markdownlint-cli2.yaml",
				".markdownlint-cli2.yml",
				".markdownlint.json",
				".markdownlint.yaml",
			]) {
				fs.writeFileSync(path.join(tmpDir, name), "{}\n");
			}
			const root = fs.realpathSync(tmpDir);
			expect(findMarkdownlintConfigFiles(tmpDir)).toEqual({
				files: [
					path.join(root, ".markdownlint-cli2.yaml"),
					path.join(root, ".markdownlint.json"),
				],
			});
		});
	});
});
