// flake-shape: real-process-spawn — the sweep bracket runs over a real JSON-RPC connection with real workspace pulls; the framing and capability negotiation are production code under test
/**
 * #2332: exercise the #2272 sweep bracket through a real JSON-RPC connection.
 * The fake server is programmable, but client creation, framing, capability
 * negotiation, workspace pull, fallback touch, and the sweep are production code.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "../interleaving-kit.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { removeTempDirSync } from "../test-utils.js";

const getServersForFileWithConfig = vi.fn();

describe("runWorkspaceDiagnostics sweep bracket on the real wire (#2332)", () => {
	let root: string;
	let file: string;
	let traceFile: string;
	let service: import("../../../clients/lsp/index.js").LSPService | undefined;

	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-wsd-2332-"));
		fs.mkdirSync(path.join(root, ".pi-lens"));
		file = path.join(root, "subject.ts");
		traceFile = path.join(root, "wire.trace");
		fs.writeFileSync(file, "export const subject = 1;\n");
		process.env.PI_LENS_LSP_WORKSPACE_PULL = "1";

		getServersForFileWithConfig.mockReturnValue([
			{
				id: "typescript",
				name: "typescript",
				extensions: [".ts"],
				idleEviction: "resident",
				root: async () => root,
				spawn: async () => ({
					process: await spawnFakeLspServer({
						cwd: root,
						env: {
							...process.env,
							FAKE_LSP_TRACE_FILE: traceFile,
							FAKE_LSP_WORKSPACE_DIAGNOSTICS: "1",
							FAKE_LSP_WORKSPACE_DIAGNOSTIC_URI: pathToFileURL(file).href,
						},
					}),
					source: "test" as const,
				}),
			},
		]);

		const roots = await import("../../../clients/lsp/session-roots.js");
		roots.resetSessionRootsForTests();
		roots.registerSessionRoot(root);
		const latency = await import("../../../clients/latency-logger.js");
		latency.resetCurrentPhaseForSession();
	});

	afterEach(async () => {
		delete process.env.FAKE_LSP_SYNC_BARE_NUMBER;
		delete process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER;
		delete process.env.FAKE_LSP_PUBLISH_ON_CHANGE;
		delete process.env.PI_LENS_LSP_WORKSPACE_PULL;
		delete process.env.FAKE_LSP_WORKSPACE_DIAGNOSTIC_ERROR;
		delete process.env.FAKE_LSP_WORKSPACE_DIAGNOSTIC_DELAY_MS;
		await service?.shutdown({ reason: "test" });
		const roots = await import("../../../clients/lsp/session-roots.js");
		roots.resetSessionRootsForTests();
		removeTempDirSync(root);
		vi.restoreAllMocks();
	});

	it("opens one attributable phase pair for one real workspace pull sweep", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const latency = await import("../../../clients/latency-logger.js");
		service = new LSPService();

		// Keep the real child request open long enough to observe the live bracket.
		process.env.FAKE_LSP_WORKSPACE_DIAGNOSTIC_DELAY_MS = "250";
		const startedAt = Date.now();
		const sweep = service.runWorkspaceDiagnostics(root, { files: [file] });
		await waitFor(
			() =>
				fs.existsSync(traceFile) ? fs.readFileSync(traceFile, "utf8") : "",
			(trace) => trace.includes("recv workspace/diagnostic"),
		);
		expect(latency.getCurrentPhase()?.phase).toBe(
			"lsp_workspace_diagnostics_touch",
		);

		const results = await sweep;
		const finishedAt = Date.now();
		expect(results).toHaveLength(1);
		expect(results[0]?.timedOut).toBe(false);
		expect(latency.getCurrentPhase()).toBeUndefined();
		expect(latency._closedBracketsStorageLengthForTest()).toBe(1);
		expect(latency.getPhaseForWindow(startedAt, finishedAt)?.phase).toBe(
			"lsp_workspace_diagnostics_touch",
		);
	}, 30_000);

	// #6173 round 2 (thread 3): a workspace sweep is a background touch. Even
	// against a save-only server (bare-number sync, fallow row) whose change
	// answer arrives only via didSave, the sweep's landed didChange must NOT
	// be followed by a didSave — the invariant names sweep touches explicitly.
	// Round 1's client-side auto-save sent one here.
	it("sends no didSave for a changed file in a workspace sweep (#6173)", async () => {
		process.env.FAKE_LSP_SYNC_BARE_NUMBER = "1";
		process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER = "1";
		// Publish (empty) on open/change so the sweep settles on the push;
		// the assertion is about the save, not about publish behaviour.
		process.env.FAKE_LSP_PUBLISH_ON_CHANGE = "every";
		getServersForFileWithConfig.mockReturnValue([
			{
				id: "fallow",
				name: "fallow",
				extensions: [".ts"],
				idleEviction: "resident",
				root: async () => root,
				spawn: async () => ({
					process: await spawnFakeLspServer({
						cwd: root,
						env: {
							...process.env,
							FAKE_LSP_TRACE_FILE: traceFile,
							FAKE_LSP_SYNC_BARE_NUMBER: "1",
							FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
							FAKE_LSP_PUBLISH_ON_CHANGE: "every",
						},
					}),
					source: "test" as const,
				}),
			},
		]);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		service = new LSPService();

		// Pre-open through a judged foreground touch, then change the bytes:
		// the one sweep below lands a didChange for them (a prior sweep would
		// leave a cache entry the second sweep replays instead of touching).
		await service.touchFile(file, "export const subject = 1;\n", {
			source: "test-preopen",
		});
		fs.writeFileSync(file, "export const subject = 22;\n");
		await service.runWorkspaceDiagnostics(root, { files: [file] });

		const trace = fs.readFileSync(traceFile, "utf8");
		expect(trace).toContain("recv textDocument/didChange");
		expect(trace).not.toContain("textDocument/didSave");
	}, 30_000);

	it("continues on the real document pull when the workspace pull rejects", async () => {
		process.env.FAKE_LSP_WORKSPACE_DIAGNOSTIC_ERROR = "1";
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const latency = await import("../../../clients/latency-logger.js");
		service = new LSPService();

		const results = await service.runWorkspaceDiagnostics(root, {
			files: [file],
		});
		const trace = fs.readFileSync(traceFile, "utf8");
		expect(trace).toContain("recv workspace/diagnostic");
		// The rejected project pull falls back to the real document pull.
		expect(trace).toContain("recv textDocument/diagnostic");
		expect(results).toHaveLength(1);
		expect(latency.getCurrentPhase()).toBeUndefined();
		expect(latency._closedBracketsStorageLengthForTest()).toBe(1);
	}, 30_000);

	it("closes the phase when warm-up throws out of the server-group runner", async () => {
		process.env.FAKE_LSP_WORKSPACE_DIAGNOSTIC_ERROR = "1";
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const latency = await import("../../../clients/latency-logger.js");
		service = new LSPService();
		const escapedError = new Error("fake escaping warm-up failure");
		vi.spyOn(service, "ensureWarmForSweep").mockRejectedValueOnce(escapedError);

		await expect(
			service.runWorkspaceDiagnostics(root, { files: [file] }),
		).rejects.toBe(escapedError);
		const trace = fs.readFileSync(traceFile, "utf8");
		// The real-wire pull error is absorbed before the warm-up rejection escapes.
		expect(trace).toContain("recv workspace/diagnostic");
		expect(latency.getCurrentPhase()).toBeUndefined();
		expect(latency._closedBracketsStorageLengthForTest()).toBe(1);
	}, 30_000);
});
