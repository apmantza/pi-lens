// flake-shape: in-process-mock — lens_diagnostics mode=full builds its fresh
// project-runner evidence through fetchFreshProjectDiagnostics, which spawns
// real analyzers; the settlement decision is driven by that evidence shape, so
// only that module and the bootstrap loader are doubled.
/**
 * #5790: freshly clean knip, trivy and secrets project-lane rows clear the
 * held commit record in the same step, while a failed, aborted, incomplete or
 * still-finding scan never retires them.
 *
 * Driven through the real `lens_diagnostics` tool and `formatFullMode`; only
 * the fresh project-runner fetch is stubbed so it returns scan evidence.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	evaluateGitGuard,
	writeGitGuardRecord,
} from "../../clients/git-guard.js";
import { trivyResultToProjectDiagnostics } from "../../clients/project-diagnostics/runner-adapters/trivy.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import { clearWidgetState } from "../../clients/widget-state.js";
import {
	_setRecentPhasesForTest,
	getRecentLoggedPhases,
} from "../../clients/latency-logger.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { setupTestEnvironment } from "./test-utils.js";

const freshFetch = vi.hoisted(() => ({
	fetchFreshProjectDiagnostics: vi.fn(),
}));

vi.mock(
	"../../clients/project-diagnostics/fresh-fetch.js",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("../../clients/project-diagnostics/fresh-fetch.js")
			>();
		return {
			...actual,
			fetchFreshProjectDiagnostics: freshFetch.fetchFreshProjectDiagnostics,
		};
	},
);

vi.mock("../../clients/bootstrap.js", () => ({
	loadBootstrapClients: vi.fn().mockResolvedValue({}),
}));

const KNIP =
	"🔴 New unresolved imports/deps in modified code (Knip):\n  src/a.ts:1 — unlisted: left-pad";
const TRIVY =
	"🔴 STOP — CRITICAL dependency CVEs (trivy, 1h old). Upgrade before shipping:\n  CVE-2026-0001 (pkg@1.0.0) — upgrade to 1.0.1 or later";
const SECRETS =
	"🔴 STOP — hardcoded secrets detected. Rotate the credentials and remove them from source:\n  src/a.ts:2 — aws-access-token [gitleaks]";

const TEXT_BY_SOURCE = { knip: KNIP, trivy: TRIVY, secrets: SECRETS };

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

function evidence(overrides: Record<string, unknown> = {}) {
	return {
		diagnostics: [],
		runners: [],
		analyzed: [],
		cold: [],
		timings: {},
		failed: [],
		...overrides,
	};
}

async function runFullScan(
	env: { tmpDir: string },
	runtime: RuntimeCoordinator,
	cache: CacheManager,
	scan: ReturnType<typeof evidence>,
	options: { lensGuardEnabled?: boolean } = {},
) {
	freshFetch.fetchFreshProjectDiagnostics.mockResolvedValue(scan);
	const lsp = makeLspServiceDouble({
		runWorkspaceDiagnostics: vi.fn(async () => []),
	});
	const lensGuardEnabled = options.lensGuardEnabled ?? true;
	const tool = createLensDiagnosticsTool(
		cache,
		() => env.tmpDir,
		() => lsp as never,
		undefined,
		undefined,
		undefined,
		() => runtime,
		() => lensGuardEnabled,
	);
	await tool.execute(
		"1",
		{ mode: "full", refreshRunners: "cached" },
		new AbortController().signal,
		null,
		{ cwd: env.tmpDir },
	);
}

function storedBlockerText(cache: CacheManager, cwd: string): string {
	return (
		cache.readCache<{ blockerContent?: string }>(
			"turn-end-findings",
			cwd,
			Number.POSITIVE_INFINITY,
		)?.data?.blockerContent ?? ""
	);
}

function setupHold(
	env: { tmpDir: string },
	text: string,
): { runtime: RuntimeCoordinator; cache: CacheManager } {
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = env.tmpDir;
	const cache = new CacheManager(false);
	writeGitGuardRecord(
		cache,
		runtime,
		env.tmpDir,
		makeRecord(runtime, env.tmpDir, text),
	);
	return { runtime, cache };
}

beforeEach(() => {
	freshFetch.fetchFreshProjectDiagnostics.mockReset();
	_setRecentPhasesForTest([]);
	clearWidgetState();
});

afterEach(() => {
	clearWidgetState();
});

describe("#5790 project-lane rows retire on a fresh clean scan", () => {
	it.each(["knip", "trivy", "secrets"] as const)(
		"retires the %s section and admits the commit in the same step",
		async (source) => {
			const env = setupTestEnvironment("pi-lens-5790-lane-");
			try {
				const { runtime, cache } = setupHold(env, TEXT_BY_SOURCE[source]);
				expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(true);
				const analyzed =
					source === "knip"
						? ["knip"]
						: source === "trivy"
							? ["trivy"]
							: ["gitleaks", "trivy"];
				await runFullScan(env, runtime, cache, evidence({ analyzed }));
				expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(false);
				expect(storedBlockerText(cache, env.tmpDir)).not.toContain(
					TEXT_BY_SOURCE[source],
				);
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

	it.each([
		[
			"failed",
			{ analyzed: ["knip"], failed: [{ id: "knip", summary: "timed out" }] },
		],
		["aborted", { analyzed: ["knip"], aborted: true, abortedIds: ["trivy"] }],
		["partial", { analyzed: ["knip"], partial: ["knip"] }],
		["cold", { analyzed: [], cold: ["knip"] }],
	] as const)(
		"holds the section when the scan is %s, and retires it on a later clean scan",
		async (_label, scan) => {
			const env = setupTestEnvironment("pi-lens-5790-hold-");
			try {
				const { runtime, cache } = setupHold(env, KNIP);
				await runFullScan(env, runtime, cache, evidence({ ...scan }));
				expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(true);
				expect(storedBlockerText(cache, env.tmpDir)).toContain(KNIP);
				await runFullScan(
					env,
					runtime,
					cache,
					evidence({ analyzed: ["knip"] }),
				);
				expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(false);
			} finally {
				env.cleanup();
			}
		},
	);

	it.each(["knip", "trivy"] as const)(
		"holds the %s section when the fresh scan still reports a blocking finding",
		async (source) => {
			const env = setupTestEnvironment("pi-lens-5790-finding-");
			try {
				const { runtime, cache } = setupHold(env, TEXT_BY_SOURCE[source]);
				const diagnostics =
					source === "knip"
						? [
								{
									filePath: path.join(env.tmpDir, "src", "a.ts"),
									line: 1,
									severity: "error",
									semantic: "blocking",
									tool: "knip",
									runner: "knip",
									rule: "knip:unlisted",
									message: "Unlisted dependency left-pad",
									source: "project-scan",
								},
							]
						: trivyResultToProjectDiagnostics(env.tmpDir, {
								success: true,
								analyzed: true,
								scannedAt: "",
								licenses: [],
								secrets: [],
								findings: [
									{
										vulnerabilityId: "CVE-2026-0001",
										pkgName: "pkg",
										installedVersion: "1.0.0",
										fixedVersion: "1.0.1",
										severity: "CRITICAL",
										target: "package.json",
									},
								],
							});
				await runFullScan(
					env,
					runtime,
					cache,
					evidence({ analyzed: [source], diagnostics }),
				);
				expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(true);
				expect(storedBlockerText(cache, env.tmpDir)).toContain(
					TEXT_BY_SOURCE[source],
				);
				await runFullScan(
					env,
					runtime,
					cache,
					evidence({ analyzed: [source] }),
				);
				expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(false);
			} finally {
				env.cleanup();
			}
		},
	);

	it("retires only the clean source and keeps another held section blocking", async () => {
		const env = setupTestEnvironment("pi-lens-5790-filter-");
		try {
			const { runtime, cache } = setupHold(env, `${KNIP}\n\n${TRIVY}`);
			await runFullScan(env, runtime, cache, evidence({ analyzed: ["knip"] }));
			const text = storedBlockerText(cache, env.tmpDir);
			expect(text).not.toContain(KNIP);
			expect(text).toContain(TRIVY);
			expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(true);
			await runFullScan(env, runtime, cache, evidence({ analyzed: ["trivy"] }));
			expect(storedBlockerText(cache, env.tmpDir)).not.toContain(TRIVY);
			expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("holds secrets when only one of its two lanes was freshly checked", async () => {
		const env = setupTestEnvironment("pi-lens-5790-secrets-lane-");
		try {
			const { runtime, cache } = setupHold(env, SECRETS);
			await runFullScan(
				env,
				runtime,
				cache,
				evidence({ analyzed: ["gitleaks"] }),
			);
			expect(storedBlockerText(cache, env.tmpDir)).toContain(SECRETS);
			expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(true);
			await runFullScan(
				env,
				runtime,
				cache,
				evidence({ analyzed: ["gitleaks", "trivy"] }),
			);
			expect(storedBlockerText(cache, env.tmpDir)).not.toContain(SECRETS);
			expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("leaves the record alone when the host turns the lens guard off", async () => {
		const env = setupTestEnvironment("pi-lens-5790-guard-off-");
		try {
			const { runtime, cache } = setupHold(env, TRIVY);
			await runFullScan(
				env,
				runtime,
				cache,
				evidence({ analyzed: ["trivy"] }),
				{ lensGuardEnabled: false },
			);
			expect(storedBlockerText(cache, env.tmpDir)).toContain(TRIVY);
			expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(true);
			await runFullScan(env, runtime, cache, evidence({ analyzed: ["trivy"] }));
			expect(evaluateGitGuard(runtime, cache, env.tmpDir).block).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("names the fresh clean project-scan step and when the next turn end still clears", async () => {
		const env = setupTestEnvironment("pi-lens-5790-refusal-");
		try {
			const { runtime, cache } = setupHold(env, TRIVY);
			await runFullScan(
				env,
				runtime,
				cache,
				evidence({
					analyzed: ["trivy"],
					failed: [{ id: "trivy", summary: "timed out" }],
				}),
			);
			const reason = evaluateGitGuard(runtime, cache, env.tmpDir).reason ?? "";
			expect(reason).toContain(
				"A fresh clean project scan (knip, trivy or a secrets lane) clears the section it covers in the same step",
			);
			expect(reason).toContain(
				"the next turn end still clears a section no fresh scan covered",
			);
			expect(reason).toContain("this session's next turn end replaces them");
		} finally {
			env.cleanup();
		}
	});
});
