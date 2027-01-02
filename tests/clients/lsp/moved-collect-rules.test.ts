/**
 * Recurrence (#6758): these rules moved out of the two diagnostics tools into
 * their own modules, and no tool test reached them: dropping any of them left
 * the suite green.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { collectDiagnosticsForFile } from "../../../clients/lsp/collect-file.js";
import {
	lspSeverityName,
	analyzerNotes,
} from "../../../tools/lens-diagnostics-notes.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-moved-rules-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function write(relative: string, text = "export const a = 1;\n"): string {
	const file = path.join(root, relative);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
	return file;
}

describe("how long a server was waited for", () => {
	async function lapsed(inconclusiveReason: string) {
		const file = write("wait/a.ts");
		const result = await collectDiagnosticsForFile(
			file,
			{
				touchFile: async () => ({
					diags: [],
					inconclusive: true,
					inconclusiveReason,
				}),
			} as never,
			root,
			{ tooLarge: (why) => String(why), primaryUnavailable: () => undefined },
			undefined,
		);
		return result.waitLapsed;
	}

	it("says the wait lapsed only when the wait is what ran out", async () => {
		expect(await lapsed("diagnostics-wait")).toBe(true);
		expect(await lapsed("server-loading")).toBe(false);
	});
});

describe("lane notes", () => {
	it("keeps an information row apart from a hint", () => {
		expect(lspSeverityName(3)).toBe("info");
		expect(lspSeverityName(4)).toBe("hint");
	});

	it("says how to run a lane it skipped, and what the walk left out", () => {
		const notes = analyzerNotes({
			extracted: {
				diagnostics: [],
				runners: [],
				analyzed: [],
				authoritativeCoverage: [],
				cold: ["knip"],
				failed: [],
				timings: {},
			},
			projectRunnersRequested: false,
			host: "pi",
			explicitFiles: [],
			cwd: root,
			projectSnapshot: { generatedNameOnlySkips: 2 } as never,
			rawProjectSnapshot: undefined,
			projectScan: undefined,
			refreshRunners: undefined,
		});
		expect(notes.coldNote).toContain("pass refreshRunners=cheap/all/cached to");
		expect(notes.generatedSkipNote).toContain("2 file(s) excluded");
	});
});
