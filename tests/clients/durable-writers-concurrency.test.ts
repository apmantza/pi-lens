/**
 * #6381: two-writer fixtures through the real writer functions. Each fixture
 * interleaves writer B at writer A's read boundary through the real
 * filesystem read; on master (no lock) B's update is lost, after the fold to
 * commitDurableStore both survive. The interleave is skipped while A holds
 * the durable-store lock so the fixed path exercises sequential merge.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ hooks: new Map<string, () => void>() }));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		readFileSync: ((p: unknown, ...args: unknown[]) => {
			const result = (actual.readFileSync as (...a: unknown[]) => unknown)(
				p,
				...args,
			);
			const key = String(p);
			const hook = io.hooks.get(key);
			if (
				hook &&
				!actual.existsSync(`${key}.lock`) &&
				!actual.existsSync(`${key}.locks`)
			) {
				io.hooks.delete(key);
				hook();
			}
			return result;
		}) as typeof actual.readFileSync,
	};
});

import {
	publishActionableWarningsReport,
	type ActionableWarningsReport,
} from "../../clients/actionable-warnings.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import {
	mergeTurnEndFindings,
	retireSettledGitGuardRecord,
	syncGitGuardRecord,
	writeGitGuardRecord,
} from "../../clients/git-guard.js";
import { consumeSessionStartGuidance } from "../../clients/runtime-context.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	commitTestRunRecord,
	beginTurnDeferrals,
} from "../../clients/test-run-record.js";
import {
	MUTATION_ATTRIBUTION_FILE,
	noteObservedMutation,
	resetMutationAttribution,
} from "../../clients/mutation-attribution.js";
import { setupTestEnvironment } from "./test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
let cache: CacheManager;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-6381-");
	cache = new CacheManager(false);
	resetMutationAttribution();
});

afterEach(() => {
	io.hooks.clear();
	env.cleanup();
	vi.restoreAllMocks();
});

function pathFor(scanner: string): string {
	return path.join(getProjectDataDir(env.tmpDir), "cache", `${scanner}.json`);
}

function interleave(
	target: string,
	between: () => void,
	runA: () => void,
	runB: () => void,
): void {
	let fired = false;
	io.hooks.set(target, () => {
		fired = true;
		between();
	});
	try {
		runA();
	} finally {
		io.hooks.delete(target);
	}
	if (!fired) runB();
}

describe("#6381 two writers keep both durable updates", () => {
	it("turn-state: two addModifiedRange writers keep both files", () => {
		const dir = getProjectDataDir(env.tmpDir);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, "turn-state.json"),
			JSON.stringify({
				files: {},
				turnCycles: 0,
				maxCycles: 3,
				lastUpdated: "",
			}),
		);
		const fileA = path.join(env.tmpDir, "a.ts");
		const fileB = path.join(env.tmpDir, "b.ts");
		fs.writeFileSync(fileA, "export const a = 1;\n");
		fs.writeFileSync(fileB, "export const b = 2;\n");
		const writeA = () =>
			cache.addModifiedRange(
				fileA,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"s1",
			);
		const writeB = () =>
			cache.addModifiedRange(
				fileB,
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"s1",
			);
		interleave(path.join(dir, "turn-state.json"), writeB, writeA, writeB);
		expect(Object.keys(cache.readTurnState(env.tmpDir).files).sort()).toEqual([
			"a.ts",
			"b.ts",
		]);
	});

	it("turn-end-findings: two session blockers keep both sections", () => {
		const target = pathFor("turn-end-findings");
		cache.writeCache(
			"turn-end-findings",
			{
				content: "seed",
				hasBlockers: false,
				affectedFiles: [],
				sessionId: "seed",
				projectSeqStart: 0,
				projectSeqEnd: 0,
				fileSeqByPath: {},
				fileContentHashes: {},
			},
			env.tmpDir,
		);
		const fileA = path.join(env.tmpDir, "a.ts");
		const fileB = path.join(env.tmpDir, "b.ts");
		fs.writeFileSync(fileA, "x;\n");
		fs.writeFileSync(fileB, "x;\n");
		const runtimeA = new RuntimeCoordinator();
		runtimeA.projectRoot = env.tmpDir;
		runtimeA.setTelemetryIdentity({ sessionId: "session-A" });
		const runtimeB = new RuntimeCoordinator();
		runtimeB.projectRoot = env.tmpDir;
		runtimeB.setTelemetryIdentity({ sessionId: "session-B" });
		runtimeA.blockers.recordInlineBlockers(fileA, "🔴 STOP — a is unsafe");
		runtimeB.blockers.recordInlineBlockers(fileB, "🔴 STOP — b is unsafe");
		const writeA = () =>
			syncGitGuardRecord(
				runtimeA,
				cache,
				env.tmpDir,
				fileA,
				"session",
				false,
				"session-A",
			);
		const writeB = () =>
			syncGitGuardRecord(
				runtimeB,
				cache,
				env.tmpDir,
				fileB,
				"session",
				false,
				"session-B",
			);
		interleave(target, writeB, writeA, writeB);
		const stored = cache.readCache<{
			blockerContent?: string;
			carriedBlockers?: unknown[];
		}>("turn-end-findings", env.tmpDir, Number.POSITIVE_INFINITY)?.data;
		const all = JSON.stringify(stored);
		expect(all).toContain("a.ts");
		expect(all).toContain("b.ts");
	});

	it("session-start-guidance: consuming a taken record keeps a newer guide", () => {
		const target = pathFor("session-start-guidance");
		cache.writeCache(
			"session-start-guidance",
			{ content: "GUIDE-OLD", sessionId: "session-A" },
			env.tmpDir,
		);
		const reader = { sessionId: "session-A", coordinatorId: "session-A" };
		const writeB = () =>
			cache.writeCache(
				"session-start-guidance",
				{ content: "GUIDE-NEW", sessionId: "session-B" },
				env.tmpDir,
			);
		interleave(
			target,
			writeB,
			() => consumeSessionStartGuidance(cache, env.tmpDir, reader),
			writeB,
		);
		expect(JSON.parse(fs.readFileSync(target, "utf8"))).toMatchObject({
			content: expect.any(String),
		});
		expect(JSON.parse(fs.readFileSync(target, "utf8")).content).not.toBe("");
	});

	it("actionable-warnings: two deferred publishes keep both file entries", () => {
		const target = pathFor("actionable-warnings");
		const report = (name: string): ActionableWarningsReport => {
			const file = path.join(env.tmpDir, name);
			return {
				generatedAt: new Date().toISOString(),
				scope: "turn_delta",
				sessionId: "s",
				turnIndex: 1,
				deltaOnly: true,
				includeLspCodeActions: false,
				files: [
					{
						filePath: file,
						displayPath: name,
						fileSeq: 0,
						warnings: [
							{
								id: `aw:${name}`,
								filePath: file,
								displayPath: name,
								severity: "warning",
								tool: "test",
								origin: "dispatch",
								message: `warning in ${name}`,
								actions: [],
								suppressed: false,
							},
						],
					},
				],
				summary: {
					warnings: 1,
					unsuppressed: 1,
					suppressed: 0,
					files: 1,
					actions: 0,
					autoFixEligible: 0,
				},
			};
		};
		// Seed an existing report so writer A reads the target on master; an
		// absent file would make A skip its read and let B merge after A.
		cache.writeCache<ActionableWarningsReport>(
			"actionable-warnings",
			{
				generatedAt: new Date().toISOString(),
				scope: "turn_delta",
				sessionId: "s",
				turnIndex: 0,
				deltaOnly: true,
				includeLspCodeActions: false,
				files: [],
				summary: {
					warnings: 0,
					unsuppressed: 0,
					suppressed: 0,
					files: 0,
					actions: 0,
					autoFixEligible: 0,
				},
			},
			env.tmpDir,
		);
		const writeA = () =>
			publishActionableWarningsReport(cache, env.tmpDir, report("a.ts"), {
				origin: "deferred",
			});
		const writeB = () =>
			publishActionableWarningsReport(cache, env.tmpDir, report("b.ts"), {
				origin: "deferred",
			});
		interleave(target, writeB, writeA, writeB);
		const stored = JSON.parse(fs.readFileSync(target, "utf8")) as {
			files: Array<{ displayPath: string }>;
		};
		expect(stored.files.map((f) => f.displayPath).sort()).toEqual([
			"a.ts",
			"b.ts",
		]);
	});

	it("test-runner-findings: a launch bump keeps a concurrent batch result", () => {
		const target = pathFor("test-runner-findings");
		cache.writeCache(
			"test-runner-findings",
			{ content: "SEED", testRunGeneration: 1 },
			env.tmpDir,
		);
		const turn = (sessionId: string) =>
			beginTurnDeferrals({
				cwd: env.tmpDir,
				sessionId,
				prior: undefined,
				dbg: () => {},
			});
		const writeA = () =>
			commitTestRunRecord(cache, env.tmpDir, {
				kind: "launch",
				turn: turn("s"),
				generation: 2,
			});
		const writeB = () =>
			commitTestRunRecord(cache, env.tmpDir, {
				kind: "publish-clean",
				turn: turn("s"),
				fields: { content: "B-RESULT" },
			});
		interleave(target, writeB, writeA, writeB);
		const stored = JSON.parse(fs.readFileSync(target, "utf8")) as {
			content?: string;
			testRunGeneration?: number;
		};
		expect(stored.content).toBe("B-RESULT");
		expect(stored.testRunGeneration).toBe(2);
	});

	it("mutation-attribution: two learned tools both persist", () => {
		const dir = getProjectDataDir(env.tmpDir);
		fs.mkdirSync(dir, { recursive: true });
		const target = path.join(dir, MUTATION_ATTRIBUTION_FILE);
		fs.writeFileSync(target, JSON.stringify({ version: 1, tools: [] }));
		const writeA = () => {
			noteObservedMutation("tool_a", env.tmpDir);
			noteObservedMutation("tool_a", env.tmpDir);
		};
		const writeB = () => {
			noteObservedMutation("tool_b", env.tmpDir);
			noteObservedMutation("tool_b", env.tmpDir);
		};
		interleave(target, writeB, writeA, writeB);
		const stored = JSON.parse(fs.readFileSync(target, "utf8")) as {
			tools: Array<{ name: string }>;
		};
		expect(stored.tools.map((tool) => tool.name).sort()).toEqual([
			"tool_a",
			"tool_b",
		]);
	});
});

describe("#6398 fix round 4: locked merge invariants", () => {
	it("F1: a no-claim retirement keeps a concurrently written blocker", () => {
		const target = pathFor("turn-end-findings");
		cache.writeCache(
			"turn-end-findings",
			{ content: "old advisory" },
			env.tmpDir,
		);
		const runtimeA = new RuntimeCoordinator();
		runtimeA.projectRoot = env.tmpDir;
		runtimeA.setTelemetryIdentity({ sessionId: "session-A" });
		const runtimeB = new RuntimeCoordinator();
		runtimeB.projectRoot = env.tmpDir;
		runtimeB.setTelemetryIdentity({ sessionId: "session-B" });
		const fileB = path.join(env.tmpDir, "b.ts");
		fs.writeFileSync(fileB, "x;\n");
		runtimeB.blockers.recordInlineBlockers(fileB, "🔴 STOP — b is unsafe");
		const writeB = () =>
			writeGitGuardRecord(cache, runtimeB, env.tmpDir, {
				content: "🔴 STOP — b is unsafe",
				hasBlockers: true,
				affectedFiles: [fileB],
				sessionId: "session-B",
				projectSeqStart: 0,
				projectSeqEnd: 0,
				fileSeqByPath: {},
				fileContentHashes: {},
				blockerContent: "b.ts: 🔴 STOP — b is unsafe",
				blockingFiles: [fileB],
				blockerWrittenAt: Date.now(),
			});
		interleave(
			target,
			writeB,
			() => {
				expect(
					retireSettledGitGuardRecord(runtimeA, cache, env.tmpDir, "session-A"),
				).toBe(false);
			},
			writeB,
		);
		const stored = JSON.parse(fs.readFileSync(target, "utf8")) as {
			blockingFiles?: string[];
			blockerContent?: string;
		};
		expect(stored.blockerContent).toContain("b is unsafe");
	});

	it("F2: a declined test-run change does not refresh the meta sidecar", () => {
		const target = pathFor("test-runner-findings");
		const metaPath = target.replace(/\.json$/, ".meta.json");
		cache.writeCache(
			"test-runner-findings",
			{ content: "OLD", testRunGeneration: 1 },
			env.tmpDir,
		);
		fs.writeFileSync(
			metaPath,
			JSON.stringify({ timestamp: "2000-01-01T00:00:00.000Z" }, null, 2),
		);
		commitTestRunRecord(cache, env.tmpDir, {
			kind: "mark-eligible",
			sessionId: "s",
			generation: 2,
			eligibleAt: 1,
		});
		expect(JSON.parse(fs.readFileSync(metaPath, "utf8")).timestamp).toBe(
			"2000-01-01T00:00:00.000Z",
		);
	});

	it("F4: a wrong-version attribution starts fresh and malformed entries are filtered", () => {
		const dir = getProjectDataDir(env.tmpDir);
		fs.mkdirSync(dir, { recursive: true });
		const target = path.join(dir, MUTATION_ATTRIBUTION_FILE);
		fs.writeFileSync(
			target,
			JSON.stringify({
				version: 2,
				tools: [{ name: "old_tool", observations: 2, lastSeen: 1 }],
			}),
		);
		noteObservedMutation("tool_new", env.tmpDir);
		noteObservedMutation("tool_new", env.tmpDir);
		const first = JSON.parse(fs.readFileSync(target, "utf8")) as {
			version: number;
			tools: Array<{ name: string }>;
		};
		expect(first.tools.map((t) => t.name)).toEqual(["tool_new"]);
		fs.writeFileSync(
			target,
			JSON.stringify({
				version: 1,
				tools: [null, { name: "kept_tool", observations: 1, lastSeen: 1 }],
			}),
		);
		noteObservedMutation("tool_second", env.tmpDir);
		noteObservedMutation("tool_second", env.tmpDir);
		const second = JSON.parse(fs.readFileSync(target, "utf8")) as {
			tools: Array<{ name: string }>;
		};
		expect(second.tools.map((t) => t.name).sort()).toEqual([
			"kept_tool",
			"tool_second",
		]);
	});

	it("TR: an expired test-run record is not live in the locked merge", () => {
		const target = pathFor("test-runner-findings");
		const metaPath = target.replace(/\.json$/, ".meta.json");
		cache.writeCache(
			"test-runner-findings",
			{ content: "EXPIRED", testRunGeneration: 1 },
			env.tmpDir,
		);
		fs.writeFileSync(
			metaPath,
			JSON.stringify({ timestamp: "2000-01-01T00:00:00.000Z" }, null, 2),
		);
		const turn = beginTurnDeferrals({
			cwd: env.tmpDir,
			sessionId: "s",
			prior: undefined,
			dbg: () => {},
		});
		commitTestRunRecord(cache, env.tmpDir, {
			kind: "launch",
			turn,
			generation: 2,
		});
		const stored = JSON.parse(fs.readFileSync(target, "utf8")) as {
			content?: string;
			testRunGeneration?: number;
		};
		expect(stored.content).toBe("");
		expect(stored.testRunGeneration).toBe(2);
	});

	it("TK/TN: a new no-claim delivery resets consumed and adds no test-claim fields", () => {
		const current = {
			content: "old",
			consumed: true,
			deliverTo: "s",
			testFailures: false,
			testFailureFiles: [],
		};
		const merged = mergeTurnEndFindings(
			current,
			{ content: "new", deliverTo: "s" } as never,
			env.tmpDir,
		);
		expect(merged.consumed).not.toBe(true);
		expect(merged.testFailures).toBeUndefined();
		expect(merged.testFailureFiles).toBeUndefined();
		expect(merged.content).toBe("new");
		const kept = mergeTurnEndFindings(
			{
				content: "old",
				testFailures: true,
				testFailureContent: "FAIL",
				testFailureFiles: ["a.test.ts"],
			},
			{ content: "new" } as never,
			env.tmpDir,
		);
		expect(kept.testFailures).toBe(true);
		expect(kept.testFailureFiles).toEqual(["a.test.ts"]);
	});

	it("Sk: a malformed testFailureFiles record is recovered by the locked read", () => {
		cache.writeCache("turn-end-findings", { testFailureFiles: {} }, env.tmpDir);
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = env.tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "session-A" });
		const file = path.join(env.tmpDir, "a.ts");
		fs.writeFileSync(file, "x;\n");
		const ok = writeGitGuardRecord(cache, runtime, env.tmpDir, {
			content: "blocker",
			hasBlockers: true,
			affectedFiles: [file],
			sessionId: "session-A",
			projectSeqStart: 0,
			projectSeqEnd: 0,
			fileSeqByPath: {},
			fileContentHashes: {},
			blockerContent: "a.ts: blocker",
			blockingFiles: [file],
			blockerWrittenAt: Date.now(),
		});
		expect(ok).toBe(true);
	});
});
