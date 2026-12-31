// flake-shape: real-process-spawn — which loader evaluates the installed package is decided by a real pi over a real npm layout; an in-process import resolves the checkout's own typebox and pi-tui and cannot show it
// lane: windows-vitest
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vitest";
import {
	claimScratchDir,
	SCRATCH_DIR_ROOT,
} from "../../scripts/lib/scratch-dir.mjs";
import { removeTempDirSync } from "../clients/test-utils.js";
import { createNpmLayout, distEntry } from "../support/npm-layout.js";
import {
	realHarnessFixtureRoot,
	withRealPi,
} from "../support/real-pi-harness.js";

// The row below is written at the drain's first format write. When it is absent
// these rows say which step of the drain stopped short (refs #4909).
const DRAIN_PHASES = new Set([
	"deferred_format_queued",
	"agent_end_deferred_format_start",
	"availability_decision",
	"formatter_selected",
	"deferred_format_file",
	"agent_end_deferred_format_done",
	"degradation_ledger",
]);

function drainEvidence(rows: ReadonlyArray<Record<string, unknown>>): string {
	const kept = rows
		.filter((row) => {
			const metadata = row.metadata as Record<string, unknown> | undefined;
			return (
				DRAIN_PHASES.has(String(row.phase)) &&
				// Config notices and other tools' probes would crowd the drain out.
				metadata?.subsystem !== "lsp-config" &&
				(row.phase !== "availability_decision" || metadata?.tool === "rustfmt")
			);
		})
		.slice(-30)
		.map(({ ts, phase, metadata }) =>
			JSON.stringify({ ts, phase, metadata }).slice(0, 300),
		);
	return ["latency.log rows of the after-settle format drain:", ...kept].join(
		"\n",
	);
}

// Recurrence prevented (#6473): every npm user's first start took 7 to 9 s,
// because pi's loader ran Babel over the whole bundle. Each path below also
// needs something the split can lose: the host's own SDK (the write queue), a
// language server spawn, and a core that /reload really evaluates again.
it.runIf(fs.existsSync(distEntry))(
	"loads the installed package without transforming its core, edits, and reloads it",
	async () => {
		const home = claimScratchDir(SCRATCH_DIR_ROOT, "npm-layout-home");
		const packageDir = createNpmLayout(path.join(home, "npm"));
		const marker = path.join(home, "reloaded-core");
		fs.writeFileSync(
			path.join(home, "lsp.json"),
			JSON.stringify({
				serverOverrides: {
					rust: {
						command: [
							process.execPath,
							path.join(realHarnessFixtureRoot, "..", "fake-lsp-server.mjs"),
						],
					},
				},
				disabledServers: ["ast-grep", "typos", "opengrep"],
			}),
		);
		await withRealPi(
			{
				fixture: "npm-layout",
				script: "script.json",
				home,
				entry: packageDir,
				args: ["--approve"],
				env: {
					PI_LENS_TEST_MODE: "0",
					PI_LENS_DISABLE_LSP_INSTALL: "1",
					FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:12",
					// The suite turns pi's loader cache off (tests/support/vitest-setup.ts);
					// what lands in it is the evidence here.
					JITI_FS_CACHE: "1",
				},
				extensions: [path.join(realHarnessFixtureRoot, "reload-extension.mjs")],
			},
			async (pi) => {
				// The loader caches every file it transforms: the entry is there, and
				// nothing the size of the core is.
				const cache = path.join(pi.childTempDir(), "jiti");
				const transformed = fs
					.readdirSync(cache)
					.filter((name) => name.startsWith("dist-"));
				expect(transformed).toEqual([
					expect.stringMatching(/^dist-index\.[0-9a-f]+\.mjs$/),
				]);
				expect(
					fs.statSync(path.join(cache, transformed[0] ?? "")).size,
				).toBeLessThan(100_000);

				await pi.prompt("break src/main.rs");
				await pi.awaitToolResult("read");
				const edit = await pi.awaitToolResult("edit");
				expect(JSON.stringify(edit)).toContain("actual diagnostic");
				const diagnostics = await pi.awaitToolResult("lens_diagnostics");
				expect(JSON.stringify(diagnostics)).toContain("FAKE1001");
				await pi.events("agent_settled");

				fs.appendFileSync(
					path.join(packageDir, "dist", "core.cjs"),
					[
						"",
						`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");`,
						"",
					].join("\n"),
				);
				await pi.prompt("/real-harness-reload");
				expect(fs.existsSync(marker)).toBe(true);
				expect(
					pi.lens.extensionLog(),
					drainEvidence(pi.lens.latencyRows()),
				).toContainEqual(
					expect.objectContaining({
						message: "resolved the host's withFileMutationQueue",
						metadata: { hostCopy: "verified" },
					}),
				);
			},
		);
		// 20 MB of copied dist and loader cache; a failed run keeps it as evidence.
		removeTempDirSync(home);
	},
	90_000,
);
