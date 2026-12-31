/**
 * #387: the workspace-diagnostics sweep must serialize touches WITHIN a single
 * language server (tsserver et al. are single-threaded per project — concurrent
 * touches only queue, inflate the working set, and cascade budget timeouts) but
 * still parallelize ACROSS distinct servers. Guards against a regression back to
 * the old flat 8-wide pool that flooded one server.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTempDirSync } from "../test-utils.js";

const getServersForFileWithConfig = vi.fn();
const createLSPClient = vi.fn();
vi.mock("../../../clients/lsp/client.js", () => ({ createLSPClient }));

function makeServer(id: string, ext: string) {
	return {
		id,
		name: id,
		extensions: [ext],
		idleEviction: "resident",
		root: async () => "C:/repo",
		spawn: vi.fn(async () => ({ process: {}, source: "test" })),
	};
}

describe("runWorkspaceDiagnostics — per-server serialization (#387)", () => {
	let tmp: string;
	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-wsd-perserver-"));
	});
	afterEach(() => removeTempDirSync(tmp));

	it("never runs two concurrent touches against one server, but overlaps distinct servers", async () => {
		for (const n of ["a.py", "b.py", "c.py"])
			fs.writeFileSync(path.join(tmp, n), "x\n");
		for (const n of ["d.ts", "e.ts", "f.ts"])
			fs.writeFileSync(path.join(tmp, n), "x\n");

		// Stable server objects (client resolution keys off server identity).
		const pyServer = makeServer("python", ".py");
		const tsServer = makeServer("typescript", ".ts");
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".py") ? [pyServer] : fp.endsWith(".ts") ? [tsServer] : [],
		);

		const live = new Map<string, number>();
		const maxPerServer = new Map<string, number>();
		let crossServerOverlap = false;

		const mkClient = (serverId: string) => ({
			isAlive: () => true,
			shutdown: async () => {},
			getWorkspaceDiagnosticsSupport: () => ({
				advertised: false,
				mode: "push-only" as const,
				diagnosticProviderKind: "none",
			}),
			getOperationSupport: () => ({}),
			serverId,
			notify: {
				announceCreated: () => undefined,
				open: vi.fn(async () => {
					const n = (live.get(serverId) ?? 0) + 1;
					live.set(serverId, n);
					maxPerServer.set(
						serverId,
						Math.max(maxPerServer.get(serverId) ?? 0, n),
					);
					if ([...live.values()].filter((v) => v > 0).length > 1)
						crossServerOverlap = true;
					await new Promise((r) => setTimeout(r, 20));
					live.set(serverId, (live.get(serverId) ?? 1) - 1);
				}),
			},
			waitForDiagnostics: vi.fn().mockResolvedValue(undefined),
			getDiagnostics: vi.fn(() => []),
		});

		const clients = new Map<string, ReturnType<typeof mkClient>>();
		createLSPClient.mockImplementation(
			async ({ serverId }: { serverId: string }) => {
				if (!clients.has(serverId)) clients.set(serverId, mkClient(serverId));
				return clients.get(serverId);
			},
		);

		const progress: Array<[number, number]> = [];
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const results = await new LSPService().runWorkspaceDiagnostics(tmp, {
			onProgress: (completed, total) => progress.push([completed, total]),
		});

		expect(results.length).toBe(6);
		// Progress streamed once per file, monotonically increasing, ending at 6/6.
		expect(progress.length).toBe(6);
		expect(progress.map(([c]) => c)).toEqual([1, 2, 3, 4, 5, 6]);
		expect(progress.at(-1)).toEqual([6, 6]);
		// Serial within each server: at most one in-flight touch at a time.
		expect(maxPerServer.get("python")).toBe(1);
		expect(maxPerServer.get("typescript")).toBe(1);
		// But the two distinct servers ran concurrently.
		expect(crossServerOverlap).toBe(true);
	});

	it("opens each file when the server is pull-capable", async () => {
		fs.writeFileSync(path.join(tmp, "a.py"), "x\n");
		const pyServer = makeServer("python", ".py");
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".py") ? [pyServer] : [],
		);
		const notifyOpen = vi.fn(async () => {});
		createLSPClient.mockResolvedValue({
			isAlive: () => true,
			shutdown: async () => {},
			serverId: "python",
			getWorkspaceDiagnosticsSupport: () => ({
				advertised: true,
				mode: "pull" as const,
				workspaceDiagnostics: true,
				diagnosticProviderKind: "object",
			}),
			getOperationSupport: () => ({}),
			notify: {
				announceCreated: () => undefined,
				open: notifyOpen,
			},
			waitForDiagnostics: vi.fn().mockResolvedValue(undefined),
			getDiagnostics: vi.fn(() => []),
		});

		const { LSPService } = await import("../../../clients/lsp/index.js");
		await new LSPService().runWorkspaceDiagnostics(tmp);

		expect(notifyOpen).toHaveBeenCalled();
	});
});
