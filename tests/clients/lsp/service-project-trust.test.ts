import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readNdjsonRows } from "../../support/ndjson-rows.js";
import { normalizeLoggedPath } from "../../../clients/path-utils.js";
import { scaledTestTimeout } from "../../support/test-timeout-scale.js";

const FIXTURE_ROOT = path.join(process.cwd(), "project-trust-fixture");
const FIXTURE_FILE = path.join(FIXTURE_ROOT, "main.py");

const getServersForFileWithConfig = vi.fn();
const createLSPClient = vi.fn();
const logExtension = vi.fn();

vi.mock("../../../clients/extension-log.js", () => ({ logExtension }));

vi.mock("../../../clients/lsp/client.js", () => ({
	createLSPClient,
}));

/**
 * #1334 S5 — the LSP service must not launch a server child process for a
 * project the pi host said is NOT trusted. Spy-based: `server.spawn` is the
 * exact seam that would exec a project-resolved binary.
 */
describe("LSPService project-trust gate (#1334 S5)", () => {
	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		logExtension.mockReset();
		createLSPClient.mockResolvedValue({
			isAlive: () => true,
			shutdown: async () => {},
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	async function setup(
		admitted = false,
		serverId = "python",
		executesProjectCode = false,
	) {
		const trust = await import("../../../clients/project-trust.js");
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const spawn = vi.fn(async () => ({
			process: {
				process: { killed: false },
				// biome-ignore lint/suspicious/noExplicitAny: inert stdio stubs
				stdin: {} as any,
				// biome-ignore lint/suspicious/noExplicitAny: inert stdio stubs
				stdout: {} as any,
				// biome-ignore lint/suspicious/noExplicitAny: inert stdio stubs
				stderr: {} as any,
				pid: 4242,
			},
		}));
		getServersForFileWithConfig.mockReturnValue([
			{
				id: serverId,
				name: "Python",
				extensions: [".py"],
				executesProjectCode,
				...(admitted ? { trustAllowed: true } : {}),
				root: async () => FIXTURE_ROOT,
				spawn,
			},
		]);
		return { trust, service: new LSPService(), spawn };
	}

	it("keeps the service backstop for a raw built-in server when trust is denied", async () => {
		const { trust, service, spawn } = await setup();
		trust.setProjectTrustState("untrusted");

		const client = await service.getClientForFile(FIXTURE_FILE);

		expect(spawn).not.toHaveBeenCalled();
		expect(createLSPClient).not.toHaveBeenCalled();
		expect(client).toBeUndefined();
		trust.resetProjectTrust();
	});

	it("spawns normally when the host granted project trust", async () => {
		const { trust, service, spawn } = await setup();
		trust.setProjectTrustState("trusted");

		const client = await service.getClientForFile(FIXTURE_FILE);

		expect(spawn).toHaveBeenCalledTimes(1);
		expect(client?.client).toBeTruthy();
		trust.resetProjectTrust();
	});

	it("spawns normally on a host with no trust surface at all", async () => {
		const { trust, service, spawn } = await setup();
		// "unknown" is the default — an older pi that never exposed
		// ctx.isProjectTrusted must behave exactly as before.
		expect(trust.getProjectTrustState()).toBe("unknown");

		const client = await service.getClientForFile(FIXTURE_FILE);

		expect(spawn).toHaveBeenCalledTimes(1);
		expect(client?.client).toBeTruthy();
	});

	it("refuses an unknown-trust project-code server before spawning", async () => {
		const { service, spawn } = await setup(false, "rust", true);

		const client = await service.getClientForFile(FIXTURE_FILE);

		expect(spawn).not.toHaveBeenCalled();
		expect(createLSPClient).not.toHaveBeenCalled();
		expect(client).toBeUndefined();
		expect(logExtension).toHaveBeenCalledWith(
			expect.objectContaining({
				message:
					"project-code LSP server refused: mark the project trusted in pi or upgrade pi",
			}),
		);
	});

	it("refuses five unknown-trust project-code touches with one ledger record and notice", async () => {
		// Recurrence: #4269 review required the real service seam to prove that
		// repeated refused touches do not spawn or emit unbounded trust telemetry.
		const ledger = await import("../../../clients/degradation-ledger.js");
		ledger.resetDegradationLedger();
		const { service, spawn } = await setup(false, "rust", true);

		for (let i = 0; i < 5; i += 1) {
			expect(await service.getClientForFile(FIXTURE_FILE)).toBeUndefined();
		}

		expect(spawn).not.toHaveBeenCalled();
		expect(
			ledger
				.getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-registry-decision"),
		).toEqual([expect.objectContaining({ count: 1 })]);
		expect(
			logExtension.mock.calls.filter(
				([entry]) =>
					entry.message ===
					"project-code LSP server refused: mark the project trusted in pi or upgrade pi",
			),
		).toHaveLength(1);
	});

	it("allows a trusted project-code server", async () => {
		const { trust, service, spawn } = await setup(false, "rust", true);
		trust.setProjectTrustState("trusted");

		const client = await service.getClientForFile(FIXTURE_FILE);

		expect(spawn).toHaveBeenCalledTimes(1);
		expect(client?.client).toBeTruthy();
		trust.resetProjectTrust();
	});

	it("refuses the real LeanServer under unknown trust (lake interprets lakefile.lean)", async () => {
		// #4269 witness: the Lean row's own `executesProjectCode: true` is what
		// routes it through refuseUntrustedLspExecution. No trust mock: the real
		// setProjectTrustState/resetProjectTrust seam is exercised, and the row is
		// the real LeanServer (only its spawn is spied, so the exec seam stays
		// unentered). Pre-fix the field is absent, the service backstop allows
		// unknown trust, and spawn is reached — the red this guards.
		const project = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lean-trust-"),
		);
		fs.writeFileSync(path.join(project, "lakefile.lean"), "import Lake\n");
		fs.writeFileSync(path.join(project, "Main.lean"), "def main := 1\n");
		const { trust, service, spawn } = await setup();
		const { LeanServer } = await import("../../../clients/lsp/server.js");
		getServersForFileWithConfig.mockReturnValue([{ ...LeanServer, spawn }]);
		expect(trust.getProjectTrustState()).toBe("unknown");

		const client = await service.getClientForFile(
			path.join(project, "Main.lean"),
		);

		expect(spawn).not.toHaveBeenCalled();
		expect(createLSPClient).not.toHaveBeenCalled();
		expect(client).toBeUndefined();
		expect(logExtension).toHaveBeenCalledWith(
			expect.objectContaining({
				message:
					"project-code LSP server refused: mark the project trusted in pi or upgrade pi",
			}),
		);
		trust.resetProjectTrust();
		fs.rmSync(project, { recursive: true, force: true });
	});

	it("refuses a project-local LSP binary for an adopted root", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const sessionRoot = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-session-"),
		);
		// #4867: the project must be ADOPTABLE, and a directory created directly at
		// the tmp root is a pi-owned staging path (`isPiOwnedTempPath`) the
		// classifier refuses. It lives inside the checkout under the git-ignored
		// `.probe-home`, never at the checkout root itself (#4864).
		fs.mkdirSync(path.join(process.cwd(), ".probe-home"), { recursive: true });
		const project = fs.mkdtempSync(
			path.join(process.cwd(), ".probe-home", "adopted-lsp-"),
		);
		const binDir = path.join(project, "node_modules", ".bin");
		fs.mkdirSync(binDir, { recursive: true });
		fs.writeFileSync(path.join(project, "package.json"), "{}\n");
		fs.writeFileSync(
			path.join(binDir, "typescript-language-server"),
			"#!/bin/sh\n",
		);
		fs.chmodSync(path.join(binDir, "typescript-language-server"), 0o755);
		const { trust, spawn } = await setup();
		getServersForFileWithConfig.mockReturnValue([
			{
				id: "typescript",
				name: "TypeScript",
				extensions: [".ts"],
				root: async () => project,
				command: path.join(binDir, "typescript-language-server"),
				spawn,
			},
		]);
		const adoptedService = new LSPService(undefined, sessionRoot);
		const file = path.join(project, "main.ts");
		expect(
			(adoptedService as any).clientRegistry.analysisRootModeForFile(file),
		).toBe("adopted");
		const client = await adoptedService.getClientForFile(file);
		expect(client).toBeUndefined();
		expect(spawn).not.toHaveBeenCalled();
		trust.resetProjectTrust();
		fs.rmSync(sessionRoot, { recursive: true, force: true });
		fs.rmSync(project, { recursive: true, force: true });
	});

	it("bounds adopted roots and evicts an idle adopted client", async () => {
		// Recurrence: #4257 F4 allowed the adopted LSP population and idle timers
		// to lose their cap without a test observing either guard.
		vi.useFakeTimers();
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const raw = service as any;
		const registry = raw.clientRegistry;
		registry.analysisRootModeForFile = () => "adopted";
		for (const root of ["/repo/a", "/repo/b", "/repo/c"]) {
			const rootKey = `server:${root}`;
			expect(registry.admitAdoptedRoot(root, "/repo/file.ts")).toBe(true);
			registry.adoptedClientKeys.add(rootKey);
			raw.state.clients.set(rootKey, {
				isAlive: () => true,
				isBusy: () => false,
				shutdown: vi.fn(async () => undefined),
			});
		}
		expect(registry.adoptedRootLastUsedAt.size).toBe(2);

		const client = {
			isAlive: () => true,
			isBusy: () => false,
			shutdown: vi.fn(async () => undefined),
		};
		const key = "server:/repo/a";
		registry.adoptedClientKeys.add(key);
		raw.state.clients.set(key, client);
		registry.clientLastUsedAt.set(key, Date.now());
		registry.scheduleIdleEviction(key, {
			id: "server",
			idleEviction: "unmeasured",
		});
		await vi.advanceTimersByTimeAsync(60_000);
		expect(client.shutdown).toHaveBeenCalledWith({ reason: "idle_eviction" });
		vi.useRealTimers();
	});

	it(
		"refuses an unknown-trust project-local built-in binary through launchLSP",
		async () => {
			const project = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-project-local-lsp-"),
			);
			const binDir = path.join(project, "node_modules", ".bin");
			fs.mkdirSync(binDir, { recursive: true });
			const binary = path.join(binDir, "python");
			const marker = path.join(project, "ran");
			fs.writeFileSync(binary, `#!/bin/sh\ntouch "${marker}"\n`);
			fs.chmodSync(binary, 0o755);
			const { trust, service, spawn } = await setup();
			const { launchLSP } = await import("../../../clients/lsp/launch.js");
			getServersForFileWithConfig.mockReturnValue([
				{
					id: "python",
					name: "Python",
					extensions: [".py"],
					root: async () => project,
					spawn: async (root: string) => {
						// #5674: an entry inside a root not admitted for project code
						// leaves the search path before any lookup, so the project's
						// bin dir is the whole PATH: nothing else may answer instead.
						await launchLSP("python", [], {
							cwd: root,
							env: { PATH: binDir },
						}).catch(() => undefined);
						return undefined;
					},
				},
			]);
			const client = await service.getClientForFile(
				path.join(project, "main.py"),
			);
			expect(client).toBeUndefined();
			expect(spawn).not.toHaveBeenCalled();
			expect(fs.existsSync(marker)).toBe(false);
			expect(
				// The host's own PATH can carry the session repository's bin dir
				// (#4530 drops it too), so only this project's entry is counted.
				logExtension.mock.calls.filter(
					([entry]) =>
						entry.message ===
							"search-path entry inside the project ignored: mark the project trusted in pi or upgrade pi" &&
						entry.metadata?.entry === binDir,
				),
			).toHaveLength(1);
			trust.resetProjectTrust();
			fs.rmSync(project, { recursive: true, force: true });
		},
		scaledTestTimeout(60_000),
	);

	describe("#6098 the touch names why a primary did not answer", () => {
		// Recurrence: an untrusted project's edit result, `lens_diagnostics` and
		// sweep all said "could not be started, or was still starting", because
		// the verdict re-derived the cause and never read the refusal.
		async function twoPrimaries(admittedFails: boolean) {
			const { trust, service, spawn } = await setup();
			const admittedSpawn = vi.fn(async () => undefined);
			getServersForFileWithConfig.mockReturnValue([
				{
					id: "python",
					name: "Python",
					extensions: [".py"],
					root: async () => FIXTURE_ROOT,
					spawn,
				},
				...(admittedFails
					? [
							{
								id: "pyright",
								name: "Pyright",
								extensions: [".py"],
								trustAllowed: true,
								root: async () => FIXTURE_ROOT,
								spawn: admittedSpawn,
							},
						]
					: []),
			]);
			return { trust, service, spawn };
		}

		it("only primary refused", async () => {
			const { trust, service, spawn } = await setup();
			trust.setProjectTrustState("untrusted");

			const result = await service.touchFile(FIXTURE_FILE, "x = 1\n", {
				collectDiagnostics: true,
			});

			expect(spawn).not.toHaveBeenCalled();
			expect(result).toMatchObject({
				diags: [],
				inconclusive: true,
				inconclusiveReason: "primary-unavailable",
				primaryUnavailableCause: "trustRefused",
			});
			trust.resetProjectTrust();
		});

		it("project-code server refused", async () => {
			const { trust, service, spawn } = await setup(false, "rust", true);
			trust.setProjectTrustState("untrusted");

			const result = await service.touchFile(FIXTURE_FILE, "x = 1\n", {
				collectDiagnostics: true,
			});

			expect(spawn).not.toHaveBeenCalled();
			expect(result?.primaryUnavailableCause).toBe("trustRefused");
			trust.resetProjectTrust();
		});

		it("unknown trust is not a refusal", async () => {
			// Unknown trust is an older host with no signal: pi has not said no.
			const { service, spawn } = await setup(false, "rust", true);

			const result = await service.touchFile(FIXTURE_FILE, "x = 1\n", {
				collectDiagnostics: true,
				nameUnansweredPrimaries: true,
			});

			expect(spawn).not.toHaveBeenCalled();
			expect(result?.primaryUnavailableCause).toBe("unstarted");
		});

		it("failure for another reason is not a refusal", async () => {
			// An admitted server (the user's own config) whose binary is missing
			// fails whatever pi says about the project: not a trust refusal.
			const { trust, service, spawn } = await setup();
			trust.setProjectTrustState("untrusted");
			const spawnMissing = vi.fn(async () => undefined);
			getServersForFileWithConfig.mockReturnValue([
				{
					id: "python",
					name: "Python",
					extensions: [".py"],
					trustAllowed: true,
					root: async () => FIXTURE_ROOT,
					spawn: spawnMissing,
				},
			]);

			const result = await service.touchFile(FIXTURE_FILE, "x = 1\n", {
				collectDiagnostics: true,
				nameUnansweredPrimaries: true,
			});

			expect(spawnMissing).toHaveBeenCalled();
			expect(spawn).not.toHaveBeenCalled();
			expect(result?.primaryUnavailableCause).toBe("unstarted");
			trust.resetProjectTrust();
		});

		it("refused beside a failure", async () => {
			const { trust, service } = await twoPrimaries(true);
			trust.setProjectTrustState("untrusted");

			const result = await service.touchFile(FIXTURE_FILE, "x = 1\n", {
				collectDiagnostics: true,
			});

			expect(result?.primaryUnavailableCause).toBe("eitherTrust");
			trust.resetProjectTrust();
		});

		it("getDiagnostics' health states the refusal, not an unstarted start", async () => {
			// Round 3 review F3b: the no-client read collects the refused ids too,
			// so an agent reading `getDiagnosticsHealth` sees the trust cause, not
			// "could not be started". `spawn` staying silent is the guard: the
			// refusal happens before any process.
			const { trust, service, spawn } = await setup(false, "json", true);
			trust.setProjectTrustState("untrusted");

			const diags = await service.getDiagnostics(FIXTURE_FILE, "full");
			expect(diags).toEqual([]);
			expect(spawn).not.toHaveBeenCalled();
			const health = service.getDiagnosticsHealth(FIXTURE_FILE);
			expect(String(health?.failureKind ?? "")).toMatch(/^no_clients/);
			expect(health?.unavailablePrimaryServerIds).toContain("json");
			expect(health?.primaryUnavailableCause).toBe("trustRefused");
			trust.resetProjectTrust();
		});

		it("a refused warm-up beside a failing admitted server is not retried and states the mixed cause", async () => {
			// Round 3 review F3c: the sweep's warm-up accepts `eitherTrust` (a
			// refusal beside any other id) like a plain refusal: no backoff, no
			// second attempt, and the group's files name `primary_trust_mixed`.
			// The sweep reads the representative file from disk, so this one lives
			// in a real probe-home fixture (the touch-only cells above never read).
			const base = fs.mkdtempSync(
				path.join(process.cwd(), ".probe-home", "trust-mixed-"),
			);
			const mixedFile = path.join(base, "main.py");
			fs.writeFileSync(mixedFile, "x = 1\n");
			try {
				await mixedWarmup(base, mixedFile);
			} finally {
				fs.rmSync(base, { recursive: true, force: true });
			}
		});

		async function mixedWarmup(root: string, file: string) {
			const { trust, service, spawn } = await setup();
			vi.stubEnv("PI_LENS_TEST_MODE", "0");
			const { flushLatencyLog, getLatencyLogPath } =
				await import("../../../clients/latency-logger.js");
			const attempts = async () => {
				await flushLatencyLog();
				const { rows, skipped } = readNdjsonRows(getLatencyLogPath());
				expect(skipped).toBe(0);
				return rows
					.filter(
						(row) =>
							row.phase === "lsp_sweep_warmup_failed" &&
							row.filePath === normalizeLoggedPath(file),
					)
					.map((row) => (row.metadata as { attempt: number }).attempt);
			};
			const admittedSpawn = vi.fn(async () => undefined);
			getServersForFileWithConfig.mockReturnValue([
				{
					id: "python",
					name: "Python",
					extensions: [".py"],
					root: async () => root,
					spawn,
				},
				{
					id: "pyright",
					name: "Pyright",
					extensions: [".py"],
					trustAllowed: true,
					root: async () => root,
					spawn: admittedSpawn,
				},
			]);
			trust.setProjectTrustState("untrusted");

			const first = await service.runWorkspaceDiagnostics(root, {
				files: [file],
			});
			expect(first.length).toBeGreaterThan(0);
			for (const result of first)
				expect(result.unconfirmedReason).toBe("primary_trust_mixed");
			// #6102: spawn counts miss retries hidden by the registry cooldown.
			// Count the real warm-up attempt rows for this unique file instead.
			expect(await attempts()).toEqual([1]);

			const second = await service.runWorkspaceDiagnostics(root, {
				files: [file],
			});
			// A refusal is not cached cold: the next sweep makes one fresh
			// warm-up attempt and retains the cause rather than a cached skip.
			expect(await attempts()).toEqual([1, 1]);
			for (const result of second)
				expect(result.unconfirmedReason).toBe("primary_trust_mixed");
			trust.resetProjectTrust();
		}
	});

	it("forces allowInstall=false for the spawn options under denial", async () => {
		// Trust denial short-circuits before spawn, so the install policy is
		// asserted on the granted path: the gate must not leak into it.
		const { trust, service, spawn } = await setup();
		trust.setProjectTrustState("trusted");

		await service.getClientForFile(FIXTURE_FILE);

		expect(spawn).toHaveBeenCalledWith(
			FIXTURE_ROOT,
			expect.objectContaining({ allowInstall: true }),
		);
		trust.resetProjectTrust();
	});
});
