import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { editDriverDouble } from "../support/edit-driver-double.js";

// The script is plain .mjs with no types.
const specifier = "../../scripts/smoke-tools.mjs";
const { runLspBudgets } = (await import(specifier)) as {
	runLspBudgets: (args: unknown) => Promise<number>;
};

describe("budget smoke edits reach the disk (#6469)", () => {
	// Recurrence (#6469): the harness sent buffer text it never wrote, the drift
	// backstop saw disk and server disagree and sent didSave, and gleam read the
	// older disk file and published nothing. 8 of 11 nightlies lost the finding.
	// Recurrence (#6472 review F1): the touch omitted `saved`, which production
	// post-write touches pass, so a save-only server (fallow) got didSave only
	// when the drift backstop fired. F2: cmake pins the traced call site.
	it.each([
		["gleam", 6],
		["cmake", 4],
	])(
		"writes each %s text to the file and touches it as saved",
		async (lang, expected) => {
			const unwritten: string[] = [];
			const unsaved: string[] = [];
			let touches = 0;
			const workspace = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-budgets-disk-"),
			);
			const absFile = path.join(workspace, "smoke.gleam");
			fs.writeFileSync(absFile, "seeded dirty\n");
			vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				const deps: Record<string, unknown> = {
					population: [
						{
							lang,
							serverHint: "gleam lsp",
							finding: { server: "gleam", line: 1, message: "x" },
							file: "smoke.gleam",
							tools: ["gleam"],
							kit: { cleanText: "clean\n" },
						},
					],
					ensureTool: async () => "/bin/tool",
					getInstallAttempt: () => undefined,
					initLSPConfig: async () => undefined,
					CacheManager: class {},
					bootstrapFixtureWorkspace: async () => ({
						workspace,
						absFile,
						cleanup: () => {},
					}),
					lsp: makeLspServiceDouble({
						supportsLSP: () => true,
						touchFile: async (
							file: string,
							text: string,
							options?: { saved?: boolean; source?: string },
						) => {
							touches += 1;
							if (fs.readFileSync(file, "utf8") !== text) unwritten.push(text);
							// The harness's own touches only: the double writes the
							// runner's options, so a judged touch's save is pinned on the
							// real seam, by the self-test's save-only server.
							if (
								options?.source !== "dispatch-lsp-runner" &&
								options?.saved !== true
							)
								unsaved.push(text);
							const diags = text.startsWith("clean")
								? []
								: [
										{
											message: "x",
											serverId: "gleam",
											range: { start: { line: 0 } },
										},
									];
							return { diags, confirmation: "confirmed" };
						},
						getAliveServerIds: () => ["gleam"],
					}),
					budgetsFor: () => ({ primaryMs: 1500 }),
					createLensDiagnosticsTool: () => ({
						execute: async () => ({ details: {}, content: [] }),
					}),
					drainPendingAuxiliaryCoverage: () => [],
					dirtyTailSamples: 2,
					sleep: async () => undefined,
				};
				deps.driveEdit = editDriverDouble(() => deps.lsp);
				await runLspBudgets({ langs: [lang], verbose: false, deps });
			} finally {
				vi.restoreAllMocks();
				fs.rmSync(workspace, { recursive: true, force: true });
			}
			// Warm-up, clean landing, judged clean, edit; gleam adds two tail samples.
			expect(touches).toBe(expected);
			expect(unwritten).toEqual([]);
			expect(unsaved).toEqual([]);
		},
	);
});
