import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	cacheKeyFor,
	loadWorkspaceDiagnosticsCache,
} from "../../../clients/lsp/workspace-diagnostics-cache.js";
import { removeTempDirSync } from "../test-utils.js";

vi.mock("../../../clients/lsp/client.js", () => ({
	createLSPClient: vi.fn(),
}));

describe("#1549 workspace sweep per-server verdict", () => {
	let root: string;

	beforeEach(async () => {
		vi.resetModules();
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-sweep-verdict-"));
	});

	afterEach(() => removeTempDirSync(root));

	it("keeps a fast primary finding when one auxiliary is silent and names only that lane", async () => {
		const filePath = path.join(root, "answer.ts");
		fs.writeFileSync(filePath, "const answer: string = 42;\n");

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		vi.spyOn(service, "ensureWarmForSweep").mockResolvedValue({
			performedWarmup: false,
			failedServerIds: [],
		});
		vi.spyOn(service, "getClientsForFile").mockResolvedValue({
			clients: [],
			primarySpawnInFlight: false,
		} as never);
		vi.spyOn(service, "touchFile").mockResolvedValue({
			diags: [
				{
					severity: 1,
					message: "Type 'number' is not assignable to type 'string'.",
					source: "typescript",
					range: {
						start: { line: 0, character: 6 },
						end: { line: 0, character: 12 },
					},
				},
			],
			confirmation: "partial",
			unconfirmedServerIds: ["typos"],
		} as never);

		const [result] = await service.runWorkspaceDiagnostics(root, {
			files: [filePath],
		});

		expect(result.diagnostics.map((diag) => diag.message)).toEqual([
			"Type 'number' is not assignable to type 'string'.",
		]);
		expect(result.timedOut).toBeUndefined();
		expect(result.unconfirmedServerIds).toEqual(["typos"]);
	});

	// #6083: a collecting touch whose custom primary never publishes carries
	// neither `inconclusive` nor a coverage gap — reading only those two
	// persisted it as a confirmed clean in the workspace cache and replayed
	// it on later sweeps. The touch's own `primaryAnswered: false` is the
	// third disqualifier, and the sweep names its reason.
	it("never writes an unpublished custom primary as clean or cached", async () => {
		const filePath = path.join(root, "unpublished.ts");
		fs.writeFileSync(filePath, "const value = 1;\n");

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		vi.spyOn(service, "ensureWarmForSweep").mockResolvedValue({
			performedWarmup: false,
			failedServerIds: [],
		});
		vi.spyOn(service, "getClientsForFile").mockResolvedValue({
			clients: [],
			primarySpawnInFlight: false,
		} as never);
		const touchFile = vi.spyOn(service, "touchFile").mockResolvedValue({
			diags: [],
			primaryAnswered: false,
			diagnosticsUnsupportedServerIds: ["dexter"],
		} as never);

		const [result] = await service.runWorkspaceDiagnostics(root, {
			files: [filePath],
		});

		expect(result.timedOut).toBe(true);
		expect(result.unconfirmedReason).toBe("primary_no_diagnostics");
		expect(result.diagnostics).toEqual([]);

		// A timed-out result is never persisted, so a later sweep asks again
		// instead of replaying this empty answer as a confirmed clean. Assert
		// the persisted cache directly: this fixture has no project snapshot,
		// so cache replay is not imports-eligible and a second touch would
		// happen even if the result had been (incorrectly) admitted — the
		// touch count alone cannot detect incorrect admission (CodeRabbit).
		expect(
			loadWorkspaceDiagnosticsCache(root)?.entries[cacheKeyFor(filePath)],
		).toBeUndefined();
		await service.runWorkspaceDiagnostics(root, { files: [filePath] });
		expect(touchFile.mock.calls.length).toBeGreaterThanOrEqual(2);
	});

	it("names a declared no-diagnostics touch with master's timed-out reason and never caches it", async () => {
		const filePath = path.join(root, "CMakeLists.txt");
		fs.writeFileSync(filePath, "cmake_minimum_required(VERSION 3.10)\n");

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		vi.spyOn(service, "ensureWarmForSweep").mockResolvedValue({
			performedWarmup: false,
			failedServerIds: [],
		});
		vi.spyOn(service, "getClientsForFile").mockResolvedValue({
			clients: [],
			primarySpawnInFlight: false,
		} as never);
		vi.spyOn(service, "touchFile").mockResolvedValue({
			diags: [],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryAnswered: false,
			primaryNoDiagnostics: true,
		} as never);

		const [result] = await service.runWorkspaceDiagnostics(root, {
			files: [filePath],
		});

		expect(result.timedOut).toBe(true);
		expect(result.unconfirmedReason).toBe("inconclusive");
		expect(result.primaryNoDiagnostics).toBe(true);
		expect(
			loadWorkspaceDiagnosticsCache(root)?.entries[cacheKeyFor(filePath)],
		).toBeUndefined();
	});

	it("keeps an unconfirmed auxiliary on a no-diagnostics row (#6175)", async () => {
		const filePath = path.join(root, "CMakeLists.txt");
		fs.writeFileSync(filePath, "cmake_minimum_required(VERSION 3.10)\n");

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		vi.spyOn(service, "ensureWarmForSweep").mockResolvedValue({
			performedWarmup: false,
			failedServerIds: [],
		});
		vi.spyOn(service, "getClientsForFile").mockResolvedValue({
			clients: [],
			primarySpawnInFlight: false,
		} as never);
		vi.spyOn(service, "touchFile").mockResolvedValue({
			diags: [],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryNoDiagnostics: true,
			primaryAnswered: false,
			unconfirmedServerIds: ["opengrep"],
			deferredServerIds: ["opengrep"],
		} as never);

		const [result] = await service.runWorkspaceDiagnostics(root, {
			files: [filePath],
		});

		expect(result.timedOut).toBe(true);
		expect(result.unconfirmedReason).toBe("inconclusive");
		expect(result.primaryNoDiagnostics).toBe(true);
		expect(result.unconfirmedServerIds).toEqual(["opengrep"]);
	});

	it("keeps an auxiliary clean answer beside a no-diagnostics primary out of the cache (#6175)", async () => {
		const filePath = path.join(root, "CMakeLists.txt");
		fs.writeFileSync(filePath, "cmake_minimum_required(VERSION 3.10)\n");

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		vi.spyOn(service, "ensureWarmForSweep").mockResolvedValue({
			performedWarmup: false,
			failedServerIds: [],
		});
		vi.spyOn(service, "getClientsForFile").mockResolvedValue({
			clients: [],
			primarySpawnInFlight: false,
		} as never);
		const touchFile = vi.spyOn(service, "touchFile").mockResolvedValue({
			diags: [],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryNoDiagnostics: true,
			primaryAnswered: false,
			answeredServerIds: ["opengrep"],
		} as never);

		const [result] = await service.runWorkspaceDiagnostics(root, {
			files: [filePath],
		});

		expect(result.timedOut).toBe(true);
		expect(result.unconfirmedReason).toBe("inconclusive");
		expect(result.primaryNoDiagnostics).toBe(true);
		expect(result.answeredServerIds).toEqual(["opengrep"]);
		expect(
			loadWorkspaceDiagnosticsCache(root)?.entries[cacheKeyFor(filePath)],
		).toBeUndefined();
		await service.runWorkspaceDiagnostics(root, { files: [filePath] });
		expect(touchFile.mock.calls.length).toBeGreaterThanOrEqual(2);
	});

	it("keeps an answered auxiliary beside a no-diagnostics primary unconfirmed and uncached (#6175)", async () => {
		const filePath = path.join(root, "CMakeLists.txt");
		fs.writeFileSync(filePath, "cmake_minimum_required(VERSION 3.10)\n");

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		vi.spyOn(service, "ensureWarmForSweep").mockResolvedValue({
			performedWarmup: false,
			failedServerIds: [],
		});
		vi.spyOn(service, "getClientsForFile").mockResolvedValue({
			clients: [],
			primarySpawnInFlight: false,
		} as never);
		vi.spyOn(service, "touchFile").mockResolvedValue({
			diags: [
				{
					severity: 1,
					message: "aux finding",
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
					source: "opengrep",
					serverId: "opengrep",
				},
			],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryNoDiagnostics: true,
			primaryAnswered: false,
			answeredServerIds: ["opengrep"],
			unconfirmedServerIds: ["typos"],
		} as never);

		const [result] = await service.runWorkspaceDiagnostics(root, {
			files: [filePath],
		});

		expect(result.timedOut).toBe(true);
		expect(result.unconfirmedReason).toBe("inconclusive");
		expect(result.diagnostics).toHaveLength(1);
		expect(result.unconfirmedServerIds).toEqual(["typos"]);
		expect(
			loadWorkspaceDiagnosticsCache(root)?.entries[cacheKeyFor(filePath)],
		).toBeUndefined();
	});

	it("keeps an answered primary's empty sweep result confirmed", async () => {
		const filePath = path.join(root, "answered.ts");
		fs.writeFileSync(filePath, "const value = 1;\n");

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		vi.spyOn(service, "ensureWarmForSweep").mockResolvedValue({
			performedWarmup: false,
			failedServerIds: [],
		});
		vi.spyOn(service, "getClientsForFile").mockResolvedValue({
			clients: [],
			primarySpawnInFlight: false,
		} as never);
		vi.spyOn(service, "touchFile").mockResolvedValue({
			diags: [],
			confirmation: "confirmed",
			primaryAnswered: true,
		} as never);

		const [result] = await service.runWorkspaceDiagnostics(root, {
			files: [filePath],
		});

		expect(result.timedOut).toBeUndefined();
		expect(result.unconfirmedReason).toBeUndefined();
	});
});
