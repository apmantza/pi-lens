/**
 * #6430: `lens_diagnostics`' changed-on-disk retire resyncs the persisted
 * git-guard record for the checkout the session root belongs to. Another
 * checkout's live blocker in the same session map must not be written into
 * this checkout's record or gate its commit.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBoundedTelemetry } from "../../clients/bounded-telemetry.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import { recordLatePrimaryBlockers } from "../../clients/deferred-runner-blockers.js";
import { convertLspDiagnostics } from "../../clients/dispatch/utils/lsp-diagnostics.js";
import {
	evaluateGitGuard,
	resolveCommitScope,
	syncGitGuardRecord,
} from "../../clients/git-guard.js";
import { resetOncePerSessionPhases } from "../../clients/latency-logger.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { clearWidgetState } from "../../clients/widget-state.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import { setupTestEnvironment } from "../clients/test-utils.js";

function lspDiagnostic(message: string) {
	return {
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 4 },
		},
		message,
		severity: 1 as const,
		code: "E0382",
		source: "rustc",
	};
}

describe("lens_diagnostics retire resync is checkout-scoped (#6430)", () => {
	beforeEach(() => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		resetBoundedTelemetry();
		resetDegradationLedger();
		resetOncePerSessionPhases();
		clearWidgetState();
	});

	afterEach(() => {
		clearWidgetState();
		resetOncePerSessionPhases();
		resetDegradationLedger();
		resetBoundedTelemetry();
		vi.unstubAllEnvs();
	});

	it("does not persist another checkout's blocker when lens_diagnostics retires a changed file", async () => {
		const env = setupTestEnvironment("pi-lens-6430-lens-resync-");
		try {
			const mainDir = path.join(env.tmpDir, "main");
			const otherDir = path.join(env.tmpDir, "other-checkout");
			for (const dir of [mainDir, otherDir]) {
				fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
				fs.writeFileSync(
					path.join(dir, ".git", "HEAD"),
					"ref: refs/heads/main\n",
				);
			}
			const fileA = path.join(mainDir, "a.ts");
			const fileC = path.join(otherDir, "c.ts");
			for (const file of [fileA, fileC]) {
				fs.writeFileSync(file, "export const value = 1;\n");
				const past = new Date(Date.now() - 10_000);
				fs.utimesSync(file, past, past);
			}
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = mainDir;
			const cacheManager = new CacheManager(false);
			const sessionId = "sess-lens-checkout";
			const recordBlocker = (file: string, message: string) => {
				recordLatePrimaryBlockers(
					runtime,
					file,
					"rust-analyzer",
					convertLspDiagnostics([lspDiagnostic(message)], file),
					Date.now() - 2000,
					fs.readFileSync(file),
					sessionId,
				);
			};
			recordBlocker(fileA, "blocker A in main");
			recordBlocker(fileC, "blocker C in other checkout");
			const scope = resolveCommitScope(
				"bash",
				{ command: "git commit -m x" },
				mainDir,
			);
			expect(scope).toBeDefined();
			const inMain = (target: string) =>
				scope!.contains(path.resolve(mainDir, target));
			syncGitGuardRecord(
				runtime,
				cacheManager,
				mainDir,
				undefined,
				"session",
				false,
				sessionId,
				inMain,
			);

			// A changed on disk after its verdict, so the read retires it and resyncs.
			fs.writeFileSync(fileA, "export const value = 2;\n");
			const future = new Date(Date.now() + 2000);
			fs.utimesSync(fileA, future, future);

			const tool = createLensDiagnosticsTool(
				cacheManager,
				() => mainDir,
				undefined,
				undefined,
				undefined,
				undefined,
				() => runtime,
				() => true,
			);
			await tool.execute(
				"resync-check",
				{ mode: "delta" },
				new AbortController().signal,
				null,
				{
					cwd: mainDir,
					sessionManager: { getSessionId: () => sessionId },
				} as never,
			);

			expect(
				runtime.blockers.getInlineBlockerDiagnostics(fileA)?.length ?? 0,
			).toBe(0);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics(fileC)?.length ?? 0,
			).toBe(1);
			const commit = {
				toolName: "bash",
				input: { command: "git commit -m x" },
			};
			expect(
				evaluateGitGuard(
					runtime,
					cacheManager,
					mainDir,
					"pi",
					sessionId,
					commit,
				).block,
			).toBe(false);
			expect(
				evaluateGitGuard(
					runtime,
					cacheManager,
					otherDir,
					"pi",
					sessionId,
					commit,
				).block,
			).toBe(true);
		} finally {
			env.cleanup();
		}
	});
});
