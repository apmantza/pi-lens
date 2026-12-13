// mutation-lane: exclude
/**
 * #6051 (#6066 review F3): the `pilens_effective_config` text a host agent
 * reads names the paths a missing server's launch tried.
 *
 * Recurrence guarded: `docs/agent-tools.md` says `tried` lists the paths, as
 * `lsp_diagnostics` names them, but `effectiveServerLine` printed
 * `✗ fsharp — tool-not-found` alone, so an MCP host (which reads the text, not
 * the JSON in `structuredContent`) learned that a binary was absent and not
 * where it was looked for.
 *
 * A real MCP server child runs the production launcher against a PATH of one
 * empty directory and a temp home, with the install kill switch on, so the
 * launch record is made by a real failed spawn, never seeded.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { McpHarness } from "./harness.js";

describe("pilens_effective_config names the paths tried (#6051)", () => {
	it("renders the tool-not-found row with the candidate paths", async () => {
		const env = setupTestEnvironment("effcfg6051-mcp-");
		try {
			const home = path.join(env.tmpDir, "home");
			const bin = path.join(env.tmpDir, "empty-bin");
			const project = path.join(env.tmpDir, "proj");
			for (const dir of [home, bin, project]) fs.mkdirSync(dir);
			fs.writeFileSync(path.join(project, "App.fsproj"), "<Project />\n");
			const file = path.join(project, "Program.fs");
			fs.writeFileSync(file, "let x = 1\n");
			const child = new McpHarness({
				cwd: project,
				env: {
					PI_LENS_HOME: path.join(home, ".pi-lens"),
					HOME: home,
					USERPROFILE: home,
					PATH: bin,
					PI_LENS_TEST_MODE: "0",
					PI_LENS_DISABLE_LSP_INSTALL: "1",
				},
			});
			try {
				const call = async (
					id: number,
					name: string,
					args: Record<string, unknown>,
				) =>
					(
						(
							await child.request(
								id,
								"tools/call",
								{ name, arguments: args },
								60_000,
							)
						).result as { content: { text: string }[] }
					).content[0].text;
				const before = await call(61, "pilens_effective_config", {
					path: file,
				});
				expect(before).toContain("✓ fsharp — selected");
				expect(before).not.toContain("tried:");

				// The real launch, which fails: no binary on the empty PATH.
				await call(62, "pilens_diagnostics", {
					source: "lsp",
					scope: "paths",
					serverScope: "primary",
					waitMs: 1500,
					paths: [file],
				});

				const after = await call(63, "pilens_effective_config", { path: file });
				const row = after
					.split("\n")
					.find((line) => line.includes(" fsharp — "));
				expect(row).toContain("✗ fsharp — tool-not-found");
				// Home-relative, like every path in the view, in the launcher's order.
				expect(row).toContain("(tried: ~/.pi-lens/bin/fsautocomplete.exe, ");
				expect(row).toContain(
					"~/.dotnet/tools/fsautocomplete.exe, ~/.dotnet/tools/fsautocomplete",
				);
				expect(row).not.toContain(home);
			} finally {
				child.dispose();
			}
		} finally {
			env.cleanup();
		}
	}, 120_000);
});
