/**
 * `languages.<id>.format.formatter` (#195) names a formatter that is
 * installed, and the project has no config file for it.
 *
 * docs/languages.md says pi-lens does not look for formatter config files for
 * a named formatter. Before #5838 r4 the named formatter still went through
 * its own `detect()`, and for rubocop and the formatters built the same way
 * that also asks for the project's config file, so a named, installed
 * formatter formatted nothing.
 *
 * The doubles: a real executable on `PATH` (the formatter's availability
 * probe runs the real `which`, and no seam answers it) and the real fixture
 * filesystem. The config files, the policy cache and `getFormattersForFile`
 * are production code.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getFormattersForFile } from "../../clients/formatters.js";
import { useLanguageConfigFixture } from "../support/language-config-fixture.js";

const fx = useLanguageConfigFixture("pi-lens-language-format-named-");

const names = async (file: string): Promise<string[]> =>
	(await getFormattersForFile(file, fx.projectDir)).map((f) => f.name);

// The fixture also unstubs; this file's own teardown keeps the PATH stub
// visibly paired (tests/config/test-env-restore-sweep.test.ts).
afterEach(() => {
	vi.unstubAllEnvs();
});

/** A real executable `tool` on PATH. */
function plantOnPath(tool: string): void {
	const bin = path.join(fx.home, "bin");
	fs.mkdirSync(bin, { recursive: true });
	fs.writeFileSync(path.join(bin, tool), "#!/bin/sh\nexit 0\n", {
		mode: 0o755,
	});
	vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
}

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
