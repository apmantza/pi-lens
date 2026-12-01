/**
 * `languages.<id>.format.formatter` (#195) names a formatter that is
 * installed, and the project has no config file for it. The same holds for a
 * fixer the policy chose through `autofix.tools` or `lint.tools`.
 *
 * docs/languages.md says pi-lens does not look for formatter config files for
 * a named formatter. Before #5838 r4 the named formatter still went through
 * its own `detect()`, and for rubocop and the formatters built the same way
 * that also asks for the project's config file, so a named, installed
 * formatter formatted nothing. Before #5838 r5 it was selected, and then the
 * execution-time tool agreement asked for the same config file again:
 * `formatFile` returned `unavailable` ("project tool agreement could not be
 * established") and `runAutofix` skipped the named fixer.
 *
 * The doubles: a real executable on `PATH` (the formatter's availability
 * probe runs the real `which`, and no seam answers it; the formatter and the
 * fixer then run it, and it appends one line to the file it is given) and the
 * real fixture filesystem. The config files, the policy cache,
 * `getFormattersForFile`, `formatFile`, `runAutofix` and the agreement cache
 * are production code.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	formatFile,
	getFormattersForFile,
	rubocopFormatter,
} from "../../clients/formatters.js";
import { runAutofix } from "../../clients/pipeline.js";
import { useLanguageConfigFixture } from "../support/language-config-fixture.js";

const fx = useLanguageConfigFixture("pi-lens-language-format-named-");

const names = async (file: string): Promise<string[]> =>
	(await getFormattersForFile(file, fx.projectDir)).map((f) => f.name);

// The fixture also unstubs; this file's own teardown keeps the PATH stub
// visibly paired (tests/config/test-env-restore-sweep.test.ts).
afterEach(() => {
	vi.unstubAllEnvs();
});

/** A real executable `tool` on PATH that appends `ran` to its last argument. */
function plantOnPath(tool: string): void {
	const bin = path.join(fx.home, "bin");
	fs.mkdirSync(bin, { recursive: true });
	fs.writeFileSync(
		path.join(bin, tool),
		'#!/bin/sh\nfor a; do f="$a"; done\n[ -f "$f" ] && echo ran >> "$f"\nexit 0\n',
		{ mode: 0o755 },
	);
	vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
}

/** Format `file` the way `FormatService` does: select, then run. */
async function formatSelected(file: string) {
	const [chosen] = await getFormattersForFile(file, path.dirname(file));
	if (!chosen) throw new Error(`no formatter selected for ${file}`);
	return formatFile(file, chosen);
}

const autofix = (file: string) =>
	runAutofix(
		file,
		fx.projectDir,
		() => undefined,
		() => {},
		{
			biomeClient: { isSupportedFile: () => false } as never,
			ruffClient: { isPythonFile: () => false } as never,
			fixedThisTurn: new Set<string>(),
		},
	);

describe.skipIf(process.platform === "win32")(
	"languages.<id>.format — a named formatter without its config file (#5838 r4 F8)",
	() => {
		// One row per way a formatter's `detect()` asks for project config: its
		// own check (rubocop), a config walk after the binary (clang-format),
		// and the shared managed-tool probe (stylua).
		it.each([
			["rubocop", "ruby", "a.rb"],
			["clang-format", "c", "a.c"],
			["stylua", "lua", "a.lua"],
		])("runs a named %s found on PATH", async (tool, language, name) => {
			plantOnPath(tool);
			fx.writeProject({
				languages: { [language]: { format: { formatter: tool } } },
			});
			expect(await names(fx.writeFile(name, "x\n"))).toEqual([tool]);
		});

		// rubocop is the row whose automatic choice reaches `detect()`: `.c` and
		// `.lua` take a formatter only through its config (`config-first`), so
		// their automatic choice never asks the probe this file changes.
		it("keeps the config check for the automatic choice of rubocop", async () => {
			plantOnPath("rubocop");
			expect(await names(fx.writeFile("a.rb", "x\n"))).not.toContain("rubocop");
		});
	},
);

describe.skipIf(process.platform === "win32")(
	"languages.<id> — the tool agreement for a named tool without its config file (#5838 r5 N1)",
	() => {
		// One row per form of the agreement's project-config check: a config
		// file (rubocop, clang-format), a project marker (gleam), and no check
		// at all (nixfmt, declined for every project before r5).
		it.each([
			["rubocop", "ruby", "a.rb"],
			["clang-format", "c", "a.c"],
			["gleam", "gleam", "a.gleam"],
			["nixfmt", "nix", "a.nix"],
		])("formats with a named %s", async (tool, language, name) => {
			plantOnPath(tool);
			fx.writeProject({
				languages: { [language]: { format: { formatter: tool } } },
			});
			const file = fx.writeFile(name, "x\n");
			expect(await formatSelected(file)).toMatchObject({
				outcome: "formatted",
				changed: true,
			});
			expect(fs.readFileSync(file, "utf8")).toBe("x\nran\n");
		});

		it("still declines a formatter the policy did not choose", async () => {
			plantOnPath("rubocop");
			const file = fx.writeFile("a.rb", "x\n");
			expect(await formatFile(file, rubocopFormatter)).toMatchObject({
				outcome: "unavailable",
				error: "rubocop: project tool agreement could not be established",
			});
			expect(fs.readFileSync(file, "utf8")).toBe("x\n");
		});

		it.each([
			["autofix.tools", { autofix: { tools: ["rubocop"] } }],
			["lint.tools", { lint: { tools: ["rubocop"] } }],
		])("fixes with a rubocop named through %s", async (_field, ruby) => {
			plantOnPath("rubocop");
			fx.writeProject({ languages: { ruby } });
			const file = fx.writeFile("a.rb", "x\n");
			expect((await autofix(file)).autofixTools).toEqual(["rubocop:1"]);
			expect(fs.readFileSync(file, "utf8")).toBe("x\nran\n");
		});

		// detekt's fixer passes `--config`, so it cannot run without that file.
		// The named detekt keeps the agreement's decline and its record; left
		// to the fixer, it fixed nothing and recorded nothing.
		it("records the decline of a named detekt that has no config file", async () => {
			resetDegradationLedger();
			fx.writeProject({
				languages: { kotlin: { autofix: { tools: ["detekt"] } } },
			});
			const fixed = await autofix(fx.writeFile("a.kt", "x\n"));
			expect(fixed.autofixTools).toEqual([]);
			expect(getDegradationSummary()).toContainEqual(
				expect.objectContaining({
					kind: "autofix-agreement-unavailable",
					latestReasons: [
						expect.objectContaining({ subject: "project:detekt" }),
					],
				}),
			);
		});

		// The production order of one write at the project root: the format
		// phase asks for the named formatter, then the automatic autofix choice
		// for `.rb` (rubocop) asks for the same tool in the same folder. The
		// named answer must not reach the fixer nobody chose.
		it("keeps declining the automatic fixer after the named formatter ran in the same folder", async () => {
			plantOnPath("rubocop");
			fx.writeProject({
				languages: { ruby: { format: { formatter: "rubocop" } } },
			});
			const file = fx.writeFile("a.rb", "x\n");
			expect((await formatSelected(file)).outcome).toBe("formatted");
			const fixed = await autofix(file);
			expect(fixed.attemptedTools).toEqual(["rubocop"]);
			expect(fixed.autofixTools).toEqual([]);
			expect(fs.readFileSync(file, "utf8")).toBe("x\nran\n");
		});
	},
);
