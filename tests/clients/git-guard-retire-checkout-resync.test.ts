/**
 * #6430: `retireInlineBlockerAndResyncGuard` is the shared confirmed-clean
 * retire path (lens_diagnostics source=lsp). Its resync must scope the
 * persisted git-guard record to the checkout holding its cwd, so another
 * checkout's live blocker in the session map neither enters this checkout's
 * record nor blocks its commit.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	evaluateGitGuard,
	resolveCommitScope,
	retireInlineBlockerAndResyncGuard,
	syncGitGuardRecord,
} from "../../clients/git-guard.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { setupTestEnvironment } from "./test-utils.js";

function row(filePath: string, message: string) {
	return {
		id: `lsp:${path.basename(filePath)}:1`,
		message,
		filePath,
		line: 1,
		severity: "error" as const,
		semantic: "blocking" as const,
		tool: "lsp",
		runnerId: "lsp",
		rule: "lsp",
	};
}

describe("retireInlineBlockerAndResyncGuard resync is checkout-scoped (#6430)", () => {
	it("does not persist another checkout's blocker when a confirmed clean retires a file", () => {
		const env = setupTestEnvironment("pi-lens-6430-retire-resync-");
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
			}
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = mainDir;
			const cacheManager = new CacheManager(false);
			const sessionId = "sess-retire-checkout";
			for (const [file, message] of [
				[fileA, "blocker A in main"],
				[fileC, "blocker C in other checkout"],
			] as const) {
				runtime.blockers.recordInlineBlockers(
					file,
					`🔴 STOP — ${message}`,
					undefined,
					["lsp"],
					[1],
					undefined,
					[row(file, message)],
					undefined,
					Date.now() - 2000,
					sessionId,
				);
			}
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

			expect(
				retireInlineBlockerAndResyncGuard({
					runtime,
					cacheManager,
					cwd: mainDir,
					filePath: fileA,
					writeIndex: 2,
					coveredSources: ["lsp"],
					lensGuardEnabled: true,
				}),
			).toBe(true);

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
