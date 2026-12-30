/**
 * #1104: the sweep's per-file record site (`runWorkspaceDiagnostics`) must
 * persist the #1095 content binding. `touchFile`'s returned diagnostics array
 * carries it as a NON-ENUMERABLE property, and `applyAuxiliarySuppressions`
 * rebuilds the array via `.filter()`, which does not copy it (AGENTS.md shape
 * 5), so the record site must read the binding off the RAW diagnostics. The
 * consume-side gate is covered by `workspace-diagnostics-cache.test.ts`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashDiagnosticContent } from "../../../clients/lsp/diagnostic-binding.js";
import {
	cacheKeyFor,
	loadWorkspaceDiagnosticsCache,
} from "../../../clients/lsp/workspace-diagnostics-cache.js";
import { removeTempDirSync } from "../test-utils.js";

const getServersForFileWithConfig = vi.fn();
const createLSPClient = vi.fn();
vi.mock("../../../clients/lsp/client.js", () => ({ createLSPClient }));

function makeServer(id: string, ext: string, root: string) {
	return {
		id,
		name: id,
		extensions: [ext],
		idleEviction: "resident",
		root: async () => root,
		spawn: vi.fn(async () => ({ process: {}, source: "test" })),
	};
}

describe("runWorkspaceDiagnostics content binding (#1104)", () => {
	let tmp: string;

	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-wsd-pull-binding-"));
		fs.mkdirSync(path.join(tmp, ".pi-lens"));
	});
	afterEach(() => {
		removeTempDirSync(tmp);
	});

	it("threads a per-file touch's #1095 binding contentHash into the cache, surviving applyAuxiliarySuppressions' .filter() copy (shape 5)", async () => {
		const file = path.join(tmp, "a.ts");
		const content = "const z = 1;\n";
		fs.writeFileSync(file, content);
		const tsServer = makeServer("typescript", ".ts", tmp);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".ts") ? [tsServer] : [],
		);
		const contentHash = hashDiagnosticContent(content);
		createLSPClient.mockResolvedValue({
			isAlive: () => true,
			shutdown: async () => {},
			serverId: "typescript",
			getWorkspaceDiagnosticsSupport: () => ({
				advertised: false,
				mode: "push-only" as const,
				diagnosticProviderKind: "none",
			}),
			getOperationSupport: () => ({}),
			notify: {
				announceCreated: () => undefined,
				open: vi.fn(async () => {}),
			},
			waitForDiagnostics: vi.fn().mockResolvedValue(undefined),
			// touchFile's real merge logic (index.ts, not mocked) composes each
			// spawned client's `getDiagnosticBinding` into the non-enumerable
			// `.binding` it attaches to the returned diagnostics array.
			getDiagnosticBinding: () => ({ contentHash }),
			getDiagnostics: vi.fn(() => [
				{
					severity: 1,
					message: "boom",
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 0 },
					},
				},
			]),
		});

		const { LSPService } = await import("../../../clients/lsp/index.js");
		await new LSPService().runWorkspaceDiagnostics(tmp);

		const cache = loadWorkspaceDiagnosticsCache(tmp);
		const entry = cache?.entries[cacheKeyFor(file)];
		expect(entry).toBeDefined();
		// HEADLINE (fails pre-#1104): `processFile` read `.binding` off the
		// FILTERED copy (or didn't read it at all), which never carries the
		// source array's non-enumerable property.
		expect(entry?.contentHash).toBe(contentHash);
	});
});
