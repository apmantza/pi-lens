/**
 * What the reply to an edit says of the files that depend on it, on a host
 * whose turn end its agent does not hear (#6776). The setup no existing file
 * has: `publishEditVerdict` over a cascade whose end the test decides, on a
 * fake clock.
 */
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CacheManager } from "../../clients/cache-manager.js";
import { noteCascadeWrite } from "../../clients/cascade-format.js";
import type { CascadeRun } from "../../clients/cascade-types.js";
import {
	CLASSIFIED_EDIT_ROUTE,
	HOOK_EDIT_ROUTE,
	publishEditVerdict,
} from "../../clients/edit-verdict.js";
import { toldOf } from "../../clients/host/edit-report.js";
import { releaseOncePerSessionPhase } from "../../clients/latency-logger.js";
import { replyDeadline } from "../../clients/mcp/hook-edit.js";
import type { PipelineResult } from "../../clients/pipeline.js";
import { flushAllNdjsonWriters } from "../../clients/ndjson-logger.js";
import { getGlobalPiLensLogDir } from "../../clients/probe-home-state.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { setupTestEnvironment } from "./test-utils.js";

const GAP = "\u26a0 dependents not fully checked: ";
const OWN = "OWN-FINDING";

describe("the dependents in the reply to an edit (#6776)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let runtime: RuntimeCoordinator;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		env = setupTestEnvironment("edit-dependents-");
		runtime = new RuntimeCoordinator();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		releaseOncePerSessionPhase("reply_cascade_cap");
		env.cleanup();
	});

	const run = (fields: Partial<CascadeRun> = {}): CascadeRun => ({
		filePath: path.join(env.tmpDir, "a.ts"),
		result: undefined,
		neighborCount: 0,
		diagnosticCount: 0,
		...fields,
	});
	/** How the cascade log says each run of this case ended. */
	async function deliveries() {
		await flushAllNdjsonWriters();
		const { rows, skipped } = readNdjsonRows<{
			phase?: string;
			filePath?: string;
			reason?: string;
			metadata?: { outcome?: string };
		}>(path.join(getGlobalPiLensLogDir(), "cascade.log"));
		expect(skipped).toBe(0);
		const mine = path.basename(env.tmpDir);
		return rows
			.filter((row) => row.phase === "cascade_delivery")
			.filter((row) => row.filePath?.includes(mine))
			.map((row) => [row.reason, row.metadata?.outcome]);
	}
	/** Publishes an edit whose own checks said `OWN`. */
	function publish(
		cascadePromise: Promise<CascadeRun> | undefined,
		{ file = "a.ts", route = HOOK_EDIT_ROUTE, extraMs = 2_000 } = {},
	) {
		const filePath = path.join(env.tmpDir, file);
		const result = {
			output: OWN,
			hasBlockers: true,
			inlineBlockerSummary: OWN,
			isError: false,
			cascadePromise,
		} as unknown as PipelineResult;
		const { dependents } = publishEditVerdict({
			runtime,
			cacheManager: new CacheManager(false),
			filePath,
			result,
			route,
			cascadeWrite: noteCascadeWrite(filePath, []),
			writeSession: runtime.captureSessionGeneration(),
			writeIndex: runtime.nextWriteIndex(),
			writeOrderTurn: runtime.writeOrderTurn,
			authored: true,
			getFlag: () => undefined,
			turnStateCwd: env.tmpDir,
			analysisRootMode: "session",
			sessionId: undefined,
			replyBy: Date.now() + extraMs,
		} as Parameters<typeof publishEditVerdict>[0]);
		return {
			filePath,
			dependents,
			told: dependents?.then((reply) => toldOf(result, reply)),
		};
	}

	it("replies at its deadline with the edit's own findings, and logs the late run", async () => {
		let finish: (late: CascadeRun) => void = () => {};
		const { told, filePath } = publish(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		// The edit's verdict does not wait for them.
		expect(runtime.blockers.hasInlineBlocker(filePath)).toBe(true);
		let reply: string | undefined;
		void told?.then((text) => {
			reply = text;
		});
		await vi.advanceTimersByTimeAsync(1_999);
		expect(reply).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		expect(reply).toBe(
			`${OWN}\n\n${GAP}they were still being checked at reply time`,
		);
		expect(vi.getTimerCount()).toBe(0);

		finish(run());
		await vi.advanceTimersByTimeAsync(0);
		expect(await deliveries()).toEqual([["reply-late", "dropped"]]);
	});

	it("says nothing more when every dependent was checked", async () => {
		const { told } = publish(Promise.resolve(run({ skipReason: "clean" })));
		expect(await told).toBe(OWN);
		expect(await deliveries()).toEqual([["reply", "delivered"]]);
		// Nor is it kept for the turn end, which would tell it a second time.
		await runtime.settleCascadeRuns(100);
		expect(runtime.consumeCascadeRuns()).toEqual([]);
	});

	it.each<[string, Partial<CascadeRun>, string]>([
		[
			"a failed compute",
			{ indeterminate: { reason: "error", detail: "it threw" } },
			`${GAP}it threw`,
		],
		[
			"a blocked edit",
			{ skipReason: "blockers" },
			`${GAP}the edited file has blocking errors; they are checked once it has none`,
		],
		[
			"findings that a silent primary does not cover",
			{
				result: {
					filePath: "a.ts",
					impact: {} as never,
					neighbors: [
						{ filePath: "b.ts", diagnostics: [{ severity: 1 }] } as never,
					],
					formatted: "\u26a0\ufe0f ts did not answer\nB-FINDING",
					unansweredPrimaries: {
						notes: [
							{
								serverIds: ["typescript"],
								line: "\u26a0\ufe0f ts did not answer",
							},
						],
						formattedWithoutNotes: "B-FINDING",
					},
				},
			},
			`B-FINDING\n\n${GAP}ts did not answer`,
		],
		[
			"a file the graph leaves out by design",
			{ indeterminate: { reason: "excluded_by_role", detail: "a test" } },
			"",
		],
		// Recurrence (#6924 F1): missing_node carries no detail; use the turn end's
		// words instead of leaking the raw enum.
		[
			"a file missing from the review graph",
			{ indeterminate: { reason: "missing_node" } },
			`${GAP}changed file not in the review graph`,
		],
		// Recurrence (#6924 F3): diagnostics-wait with a known waitMs must not double "within".
		[
			"a diagnostics-wait timeout without doubled within",
			{
				unconfirmed: {
					count: 1,
					servers: [
						{
							serverId: "typescript",
							reason: "diagnostics-wait",
							waitMs: 2000,
							paths: ["b.ts"],
						},
					],
				},
			},
			`${GAP}Cascade asked typescript about 1 dependent(s) of a.ts, but no document diagnostics arrived within 2000 ms; a clean cascade result does not cover them.\n  • typescript: b.ts`,
		],
		// Recurrence (#6924 F6): with PI_LENS_TIER_AWARE_CASCADE=0, an inconclusive
		// touch sets neighbor.inconclusive with no run.unconfirmed; the reply must
		// keep the turn end's formatted inconclusive warning instead of going silent.
		[
			"an inconclusive dependent with no unconfirmed group (tier-aware off)",
			{
				result: {
					filePath: "a.ts",
					impact: {} as never,
					neighbors: [
						{
							filePath: "b.ts",
							reason: "imports",
							diagnostics: [],
							lspTouched: true,
							inconclusive: true,
						},
					],
					formatted:
						"⚠️ Cascade diagnostics inconclusive for 1 neighbor file(s) — no clean result was confirmed:\n  b.ts",
					layout: {
						cwd: "/tmp",
						noun: "neighbor",
						includeReason: true,
						header: "",
						truncationLine: "",
						coverageLine: "",
						policySuppressed: 0,
					},
				},
			},
			"⚠️ Cascade diagnostics inconclusive for 1 neighbor file(s) — no clean result was confirmed:\n  b.ts",
		],
		[
			"an inconclusive dependent already named in unconfirmed (tier-aware on)",
			{
				result: {
					filePath: "a.ts",
					impact: {} as never,
					neighbors: [
						{
							filePath: "b.ts",
							reason: "imports",
							diagnostics: [],
							lspTouched: true,
							inconclusive: true,
						},
					],
					formatted:
						"⚠️ Cascade diagnostics inconclusive for 1 neighbor file(s) — no clean result was confirmed:\n  b.ts",
					layout: {
						cwd: "/tmp",
						noun: "neighbor",
						includeReason: true,
						header: "",
						truncationLine: "",
						coverageLine: "",
						policySuppressed: 0,
					},
				},
				unconfirmed: {
					count: 1,
					servers: [
						{
							serverId: "typescript",
							reason: "no-answer",
							waitMs: 2000,
							paths: ["b.ts"],
						},
					],
				},
			},
			`${GAP}Cascade sent 1 dependent(s) of a.ts to typescript, but no answer arrived within 2000 ms; a clean cascade result does not cover them.\n  • typescript: b.ts`,
		],
	])("words %s", async (_name, fields, line) => {
		const { told } = publish(Promise.resolve(run(fields)));
		expect(await told).toBe([OWN, line].filter(Boolean).join("\n\n"));
	});

	it("drops a run when the file was written again meanwhile", async () => {
		let finish: (done: CascadeRun) => void = () => {};
		const { told, filePath } = publish(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		const origin = { projectSeq: runtime.projectSeq };
		runtime.recordProjectMutation({ filePath, source: "agent-tool:Edit" });
		finish(run({ skipReason: "clean", origin }));
		expect(await told).toBe(
			`${OWN}\n\n${GAP}a file was edited again during the check`,
		);
		expect(await deliveries()).toEqual([["superseded", "dropped"]]);
	});

	it("says when language servers are off, and nothing for a kind without importers", async () => {
		expect(await publish(undefined).told).toBe(
			`${OWN}\n\n${GAP}language servers are turned off`,
		);
		expect(await publish(undefined, { file: "a.md" }).told).toBe(OWN);
	});

	it("leaves them to the turn end of a host that can speak there", async () => {
		const { dependents } = publish(Promise.resolve(run()), {
			route: CLASSIFIED_EDIT_ROUTE,
		});
		expect(dependents).toBeUndefined();
		await runtime.settleCascadeRuns(100);
		expect(runtime.consumeCascadeRuns()).toHaveLength(1);
	});

	// Recurrence (#6924 F2): a size cap is a choice of scope, not a failed check.
	// State what was checked once per edited file per session; keep real gaps on
	// every reply.
	it("states a cap-only scope once per file per session, and keeps real gaps every time", async () => {
		const budgetRun = run({
			indeterminate: {
				reason: "budget_truncated",
				detail:
					"cascade neighbor budget checked 40 of 179 eligible dependents (139 omitted)",
				budget: {
					candidateCount: 200,
					eligibleCount: 179,
					selectedCount: 40,
					truncatedCount: 139,
				},
			},
		});
		const first = await publish(Promise.resolve(budgetRun)).told;
		expect(first).toBe(
			`${OWN}\n\ncheck limited to the 40 most connected of 179 files that depend on this one`,
		);
		expect(first).not.toContain(GAP);

		// Second edit of the same file in the same session stays quiet about the cap.
		expect(await publish(Promise.resolve(budgetRun)).told).toBe(OWN);

		// A different file in the same session still states its own scope once.
		const other = await publish(Promise.resolve(budgetRun), { file: "b.ts" })
			.told;
		expect(other).toBe(
			`${OWN}\n\ncheck limited to the 40 most connected of 179 files that depend on this one`,
		);

		// Transitive cap alone also uses scope wording once per file.
		const transitiveRun = run({
			indeterminate: {
				reason: "budget_truncated",
				detail:
					"transitive expansion was capped before all eligible dependents were enumerated",
				budget: {
					candidateCount: 12,
					eligibleCount: 12,
					selectedCount: 12,
					truncatedCount: 0,
					transitiveTruncated: true,
				},
			},
		});
		expect(
			await publish(Promise.resolve(transitiveRun), { file: "c.ts" }).told,
		).toBe(
			`${OWN}\n\ncheck limited to 12 dependent(s); transitive expansion was capped`,
		);
		expect(
			await publish(Promise.resolve(transitiveRun), { file: "c.ts" }).told,
		).toBe(OWN);

		// Real gaps (like no-answer) stay on every reply even beside a cap.
		const withRealGap = run({
			indeterminate: budgetRun.indeterminate,
			unconfirmed: {
				count: 1,
				servers: [
					{
						serverId: "typescript",
						reason: "no-answer",
						waitMs: 2000,
						paths: [path.join(env.tmpDir, "u.ts")],
					},
				],
			},
		});
		const gap1 = await publish(Promise.resolve(withRealGap), { file: "d.ts" })
			.told;
		const gap2 = await publish(Promise.resolve(withRealGap), { file: "d.ts" })
			.told;
		expect(gap1).toContain(`${GAP}Cascade sent 1 dependent(s)`);
		// The gap names one file; the 139 left out are said beside it, once.
		const scope = "check limited to the 40 most connected of 179 files";
		expect(gap1).toContain(scope);
		expect(gap2).not.toContain(scope);
		expect(gap2).toContain(`${GAP}Cascade sent 1 dependent(s)`);
	});

	// Recurrence (#6776): the hook bin waits 30 s and then checks again without a
	// language server, so a reply past that loses the edit's own findings.
	it("gives the dependents 2 s after the checks, and none past 27 s of the request", () => {
		expect(replyDeadline(0, 1_000)).toBe(3_000);
		expect(replyDeadline(0, 26_500)).toBe(27_000);
	});
});
