/**
 * #6418: the write-time LSP runner resolves the auxiliary switch for its
 * target file, so a nested project re-enabling ast-grep starts it there while
 * the root's own file stays switched off.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import lspRunner from "../../../../clients/dispatch/runners/lsp.js";
import { hashDiagnosticContent } from "../../../../clients/lsp/diagnostic-binding.js";
import { loadPiLensProjectConfig } from "../../../../clients/project-lens-config.js";
import { resolvePiLensFlag } from "../../../../clients/lens-config.js";
import { setupTestEnvironment } from "../../../clients/test-utils.js";
import { makeLspServiceDouble } from "../../../support/lsp-service-double.js";
import { installLspService } from "../../../support/lsp-service-seam.js";

describe("LSP dispatch runner per-file auxiliary switch (#6418)", () => {
	let workspace: string;
	let cleanup: () => void;
	let touchFile: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		const env = setupTestEnvironment("pi-lens-lsp-runner-nested-6418-");
		workspace = fs.realpathSync(env.tmpDir);
		cleanup = () => env.cleanup();
		const pkg = path.join(workspace, "pkg");
		fs.mkdirSync(pkg, { recursive: true });
		fs.writeFileSync(
			path.join(workspace, ".pi-lens.json"),
			JSON.stringify({ astGrep: { enabled: false } }),
		);
		fs.writeFileSync(
			path.join(pkg, ".pi-lens.json"),
			JSON.stringify({ astGrep: { enabled: true } }),
		);
		for (const file of [
			path.join(workspace, "root.ts"),
			path.join(pkg, "nested.ts"),
		]) {
			fs.writeFileSync(file, "export const x = 1;\n");
		}
		touchFile = vi.fn(async (_file: string, content: string) => ({
			diags: [],
			confirmation: "confirmed",
			primaryAnswered: true,
			binding: {
				contentHash: hashDiagnosticContent(content),
				boundToCurrentDisk: true,
			},
		}));
		installLspService(
			makeLspServiceDouble({
				supportsLSP: vi.fn(() => true),
				touchFile,
				getDiagnosticsHealth: vi.fn(() => undefined),
			}) as never,
		);
	});

	afterEach(() => {
		cleanup();
	});

	function getFlag(
		name: string,
		filePath?: string,
	): boolean | string | undefined {
		return resolvePiLensFlag(
			name,
			undefined,
			undefined,
			loadPiLensProjectConfig(workspace),
			filePath,
			workspace,
		);
	}

	it("starts a nested-enabled auxiliary and leaves the root-disabled file without it", async () => {
		const nested = path.join(workspace, "pkg", "nested.ts");
		const rootFile = path.join(workspace, "root.ts");
		await lspRunner.run({
			filePath: nested,
			cwd: workspace,
			fileRole: "source",
			pi: { getFlag },
		} as never);
		const nestedOptions = touchFile.mock.calls[0]?.[2] as {
			auxiliaryServerIds?: readonly string[];
		};
		expect(nestedOptions.auxiliaryServerIds).toContain("ast-grep");

		touchFile.mockClear();
		await lspRunner.run({
			filePath: rootFile,
			cwd: workspace,
			fileRole: "source",
			pi: { getFlag },
		} as never);
		const rootOptions = touchFile.mock.calls[0]?.[2] as {
			auxiliaryServerIds?: readonly string[];
		};
		expect(rootOptions.auxiliaryServerIds).not.toContain("ast-grep");
	});
});
