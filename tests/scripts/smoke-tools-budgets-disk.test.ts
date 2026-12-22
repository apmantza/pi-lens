import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";

// The script is plain .mjs with no types.
const specifier = "../../scripts/smoke-tools.mjs";
const { runLspBudgets } = (await import(specifier)) as {
	runLspBudgets: (args: unknown) => Promise<number>;
};

describe("budget smoke edits reach the disk (#6469)", () => {
	// Recurrence (#6469): the harness sent buffer text it never wrote, the drift
	// backstop saw disk and server disagree and sent didSave, and gleam read the
	// older disk file and published nothing. 8 of 11 nightlies lost the finding.
	it("writes each touched text to the file before the server sees it", async () => {
		const unwritten: string[] = [];
		let touches = 0;
		const workspace = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-budgets-disk-"),
		);
		const absFile = path.join(workspace, "smoke.gleam");
		fs.writeFileSync(absFile, "seeded dirty\n");
		vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			await runLspBudgets({
				langs: ["gleam"],
				verbose: false,
				deps: {
					population: [
						{
							lang: "gleam",
							serverHint: "gleam lsp",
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
						touchFile: async (file: string, text: string) => {
							touches += 1;
							if (fs.readFileSync(file, "utf8") !== text) unwritten.push(text);
							const diags = text.startsWith("clean") ? [] : [{ message: "x" }];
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
				},
			});
		} finally {
			vi.restoreAllMocks();
			fs.rmSync(workspace, { recursive: true, force: true });
		}
		// Warm-up, clean landing, judged clean, edit and two tail samples.
		expect(touches).toBe(6);
		expect(unwritten).toEqual([]);
	});
});
