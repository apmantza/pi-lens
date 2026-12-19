/**
 * #5790: freshly clean knip, trivy and secrets project-lane rows clear the
 * held commit record in the same step, while a failed or timed-out scan never
 * retires them.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	evaluateGitGuard,
	retireProjectLaneBlockersAndResyncGuard,
	writeGitGuardRecord,
} from "../../clients/git-guard.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { setupTestEnvironment } from "./test-utils.js";
import { getRecentLoggedPhases } from "../../clients/latency-logger.js";

const KNIP =
	"🔴 New unresolved imports/deps in modified code (Knip):\n  src/a.ts:1 — unlisted: left-pad";
const TRIVY =
	"🔴 STOP — CRITICAL dependency CVEs (trivy, 1h old). Upgrade before shipping:\n  CVE-2026-0001 (pkg@1.0.0) — upgrade to 1.0.1 or later";
const SECRETS =
	"🔴 STOP — hardcoded secrets detected. Rotate the credentials and remove them from source:\n  src/a.ts:2 — aws-access-token [gitleaks]";

function makeRecord(runtime: RuntimeCoordinator, cwd: string, text: string) {
	const file = path.join(cwd, "src", "a.ts");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "const a = 1;\n");
	return {
		content: text,
		blockerContent: text,
		hasBlockers: true,
		affectedFiles: [file],
		blockingFiles: [file],
		sessionId: runtime.telemetrySessionId,
		projectSeqStart: runtime.turnStartProjectSeq,
		projectSeqEnd: runtime.projectSeq,
		fileSeqByPath: {},
		fileContentHashes: {},
	};
}

describe("#5790 project-lane rows retire on a fresh clean scan", () => {
	it.each(["knip", "trivy", "secrets"] as const)(
		"retires the %s section and admits the commit in the same step",
		(source) => {
			const env = setupTestEnvironment("pi-lens-5790-lane-");
			try {
				const file = path.join(env.tmpDir, "src", "a.ts");
				const runtime = new RuntimeCoordinator();
				const cache = new CacheManager(false);
				const text =
					source === "knip" ? KNIP : source === "trivy" ? TRIVY : SECRETS;
				writeGitGuardRecord(
					cache,
					runtime,
					env.tmpDir,
					makeRecord(runtime, env.tmpDir, text),
				);
				fs.writeFileSync(file, "const a = 1;\n");
				expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(true);
				const result = retireProjectLaneBlockersAndResyncGuard({
					runtime,
					cacheManager: cache,
					cwd: env.tmpDir,
					sources: [source],
					lensGuardEnabled: true,
				});
				expect(result.retired).toEqual([source]);
				expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(false);
				expect(
					getRecentLoggedPhases().some(
						(row) =>
							row.phase === "project_lane_blockers_retired" &&
							Array.isArray(row.metadata?.sources) &&
							(row.metadata.sources as string[]).includes(source),
					),
				).toBe(true);
			} finally {
				env.cleanup();
			}
		},
	);

	it("leaves the section held when the scan failed or timed out (no clean source)", () => {
		const env = setupTestEnvironment("pi-lens-5790-lane-failed-");
		try {
			const file = path.join(env.tmpDir, "src", "a.ts");
			const runtime = new RuntimeCoordinator();
			const cache = new CacheManager(false);
			writeGitGuardRecord(
				cache,
				runtime,
				env.tmpDir,
				makeRecord(runtime, env.tmpDir, TRIVY),
			);
			fs.writeFileSync(file, "const a = 1;\n");
			const result = retireProjectLaneBlockersAndResyncGuard({
				runtime,
				cacheManager: cache,
				cwd: env.tmpDir,
				sources: [],
				lensGuardEnabled: true,
			});
			expect(result.retired).toEqual([]);
			expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(true);
		} finally {
			env.cleanup();
		}
	});
});
