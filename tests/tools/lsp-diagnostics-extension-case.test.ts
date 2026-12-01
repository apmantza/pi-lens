/**
 * `lsp_diagnostics` on a directory collects an upper-case source file as it
 * collects its lower-case twin.
 *
 * Recurrence this file prevents: `collectFiles` (tools/lsp-diagnostics.ts)
 * tested `extensions.includes(path.extname(full))` against the registry's
 * lowercase extension list, so `B.PY` was never walked while `a.py` was, and
 * the directory scan reported "1 file checked" over a directory holding two
 * Python files (measured on master 5fef67182). Every other file walker reads
 * the extension case-folded, as does the per-file route.
 *
 * Enters through the tool's own `execute` with a directory `path`, the route a
 * model takes; only the LSP service the singleton hands out is a double.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearWidgetState } from "../../clients/widget-state.js";
import { createLspDiagnosticsTool } from "../../tools/lsp-diagnostics.js";
import { removeTempDirSync } from "../clients/test-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { installLspService } from "../support/lsp-service-seam.js";

describe("lsp_diagnostics directory scan reads an upper-case extension case-folded", () => {
	let tmpDir: string;
	let touchFile: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		clearWidgetState();
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-diag-case-"));
		touchFile = vi.fn().mockResolvedValue([]);
		installLspService(
			makeLspServiceDouble({
				touchFile,
				getDiagnostics: vi.fn().mockResolvedValue([]),
				getDiagnosticsHealth: vi.fn().mockReturnValue(undefined),
				getCapabilitySnapshots: vi.fn().mockResolvedValue([]),
			}),
		);
	});

	afterEach(() => {
		clearWidgetState();
		removeTempDirSync(tmpDir);
	});

	it("checks B.PY beside a.py", async () => {
		for (const name of ["a.py", "B.PY"]) {
			fs.writeFileSync(path.join(tmpDir, name), "x = 1\n");
		}

		const result = (await createLspDiagnosticsTool().execute(
			"diag-extension-case",
			{ path: tmpDir, severity: "all", waitMs: 50 },
			new AbortController().signal,
			null,
			{ cwd: "." },
		)) as any;

		expect(result.isError).toBeUndefined();
		expect(result.details?.filesScanned).toBe(2);
		expect(
			touchFile.mock.calls.map(([file]) => path.basename(String(file))).sort(),
		).toEqual(["B.PY", "a.py"]);
	});
});
