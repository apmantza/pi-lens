/**
 * #6418: `lsp_diagnostics` batch and directory sweeps resolve each target
 * file's auxiliary switch, so a nested project that re-enables a scanner the
 * root switched off gets it, while the root's own file stays switched off.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	_setServersForFileForTests,
	resetLSPConfigStateForTests,
} from "../../clients/lsp/config.js";
import { clearWorkspaceDiagnosticsCache } from "../../clients/lsp/workspace-diagnostics-cache.js";
import { hashDiagnosticContent } from "../../clients/lsp/diagnostic-binding.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { loadPiLensProjectConfig } from "../../clients/project-lens-config.js";
import { resolvePiLensFlag } from "../../clients/lens-config.js";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { createLspDiagnosticsTool } from "../../tools/lsp-diagnostics.js";

const getServersForFileWithConfig = vi.fn();

type ToolResult = {
	content: Array<{ text?: string }>;
	details?: Record<string, unknown>;
};

describe("lsp_diagnostics batch and directory per-file auxiliary switch (#6418)", () => {
	let workspace: string;
	let rootFile: string;
	let nestedFile: string;
	let touchCalls: Array<{
		filePath: string;
		options?: { excludeServerIds?: ReadonlySet<string> };
	}>;
	let runTool: (params: Record<string, unknown>) => Promise<ToolResult>;
	let cleanup: () => void;

	beforeEach(() => {
		const env = setupTestEnvironment("pi-lens-lsp-diag-nested-6418-");
		workspace = fs.realpathSync(env.tmpDir);
		cleanup = () => env.cleanup();
		fs.mkdirSync(path.join(workspace, ".pi-lens"), { recursive: true });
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
		rootFile = path.join(workspace, "root.json");
		nestedFile = path.join(pkg, "nested.json");
		fs.writeFileSync(rootFile, '{"a": 1}\n');
		fs.writeFileSync(nestedFile, '{"b": 2}\n');
		resetLSPConfigStateForTests();
		_setServersForFileForTests(getServersForFileWithConfig);
		getServersForFileWithConfig.mockReset();
		getServersForFileWithConfig.mockImplementation((filePath: string) =>
			filePath.endsWith(".json")
				? [{ id: "json", root: async () => workspace }]
				: [],
		);
		clearWorkspaceDiagnosticsCache(workspace);
		touchCalls = [];
		const service = makeLspServiceDouble({
			supportsLSP: vi.fn(() => true),
			touchFile: vi.fn(async (filePath: string, content: string, options) => {
				touchCalls.push({
					filePath,
					options: options as {
						excludeServerIds?: ReadonlySet<string>;
					},
				});
				return {
					diags: [],
					confirmation: "confirmed",
					primaryAnswered: true,
					binding: {
						contentHash: hashDiagnosticContent(content),
						boundToCurrentDisk: true,
					},
				};
			}),
			getDiagnostics: vi.fn(async () => []),
			getDiagnosticsHealth: vi.fn(() => undefined),
			getCapabilitySnapshots: vi.fn(async () => []),
			ensureWarmForSweep: vi.fn(async () => ({ performedWarmup: false })),
		});
		const tool = createLspDiagnosticsTool(
			undefined,
			undefined,
			() => service as never,
			(name, filePath, projectRoot) =>
				resolvePiLensFlag(
					name,
					undefined,
					undefined,
					loadPiLensProjectConfig(projectRoot ?? workspace),
					filePath,
					projectRoot ?? workspace,
				),
		);
		runTool = (params) =>
			tool.execute("nested-6418", params, undefined, null, {
				cwd: workspace,
			}) as Promise<ToolResult>;
	});

	afterEach(() => {
		resetLSPConfigStateForTests();
		clearWorkspaceDiagnosticsCache(workspace);
		cleanup();
	});

	function excludeFor(filePath: string): ReadonlySet<string> | undefined {
		// The batch route touches the normalized key; the directory walk builds
		// each file with native path.join. Compare both as the same file identity.
		return touchCalls.find(
			(entry) => normalizeMapKey(entry.filePath) === normalizeMapKey(filePath),
		)?.options?.excludeServerIds;
	}

	it("resolves the auxiliary switch per file in a batch", async () => {
		await runTool({
			paths: [rootFile, nestedFile],
			serverScope: "all",
			waitMs: 50,
		});
		expect(excludeFor(rootFile)?.has("ast-grep")).toBe(true);
		expect(excludeFor(nestedFile)).toBeDefined();
		expect(excludeFor(nestedFile)?.has("ast-grep")).toBe(false);
	});

	it("resolves the auxiliary switch per file in a directory scan", async () => {
		await runTool({ path: workspace, serverScope: "all", waitMs: 50 });
		expect(excludeFor(rootFile)?.has("ast-grep")).toBe(true);
		expect(excludeFor(nestedFile)).toBeDefined();
		expect(excludeFor(nestedFile)?.has("ast-grep")).toBe(false);
	});
});
