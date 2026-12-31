/**
 * #6105 F3 — a deferred runner that settles SKIPPED says nothing at turn end.
 *
 * The edit result reads "⏳ Pending runners (reported at turn end): lsp". When
 * that run later settles skipped — no verdict: the server never started, the
 * diagnostics wait budget ended, or the file is outside the session's project —
 * the turn-end report had no line for it. No false clean, no blocker lifted,
 * but the agent never learned the run settled without a verdict, let alone why.
 *
 * Every case drives the real turn-end drain (`handleTurnEnd`) over the real
 * pending-runner store, and the premise case drives the real dispatcher
 * (`dispatchForFile` with a collect-later runner) end to end, then reads the
 * turn-end text the agent would receive.
 */

import {
	resetLateDelta,
	setRequirePreExistingFixes,
} from "../../clients/dispatch/late-delta.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	CacheManager,
	DEFAULT_MAX_AGE_MS,
} from "../../clients/cache-manager.js";
import {
	COLLECT_LATER_THRESHOLD_MS,
	observeRunnerLatency,
	resetObservedRunnerLatency,
} from "../../clients/dispatch/collect-later-tier.js";
import {
	clearCoverageNoticeState,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import { installPreEditAnswer } from "../../clients/dispatch/pre-edit-seed.js";
import {
	deferRunnerFindings,
	resetPendingRunnerFindings,
} from "../../clients/dispatch/pending-runner-findings.js";
import { skipped } from "../../clients/dispatch/types.js";
import type { RunnerResult } from "../../clients/dispatch/types.js";
import { consumeTurnEndFindings } from "../../clients/runtime-context.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	cancelLSPIdleReset,
	handleTurnEnd,
} from "../../clients/runtime-turn.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { setupTestEnvironment } from "./test-utils.js";
import { asRunner } from "../support/runner-double.js";

const SESSION_ID = "turn-end-deferred-skip-cause-session";

// biome-ignore lint/suspicious/noExplicitAny: the dep surface is a dozen
// client interfaces; these tests state only what they exercise.
type Deps = any;

function makeTurnEndDeps(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	cwd: string,
): Deps {
	return {
		ctxCwd: cwd,
		getFlag: () => false,
		dbg: () => {},
		runtime,
		cacheManager,
		knipClient: {
			ensureAvailable: async () => false,
			analyze: async () => ({
				success: true,
				issues: [],
				unusedExports: [],
				unusedFiles: [],
				unusedDeps: [],
				unlistedDeps: [],
				summary: "skipped",
			}),
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
	};
}

function turnEndText(
	cacheManager: CacheManager,
	cwd: string,
	runtime: RuntimeCoordinator,
): string {
	return (
		consumeTurnEndFindings(cacheManager, cwd, runtime)?.messages?.[0]
			?.content ?? ""
	);
}

/** A settled deferred entry the real turn-end drain delivers. */
function deferSettled(
	cwd: string,
	filePath: string,
	runnerId: string,
	result: RunnerResult,
): void {
	deferRunnerFindings({
		filePath,
		cwd,
		projectRoot: cwd,
		runnerId,
		markedAtMs: Date.now(),
		promise: Promise.resolve(result),
	});
}

async function settle(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
}

let env: ReturnType<typeof setupTestEnvironment>;
let cwd: string;
let runtime: RuntimeCoordinator;
let cacheManager: CacheManager;

beforeEach(async () => {
	await installLspServiceDouble();
	env = setupTestEnvironment("pi-lens-6105-deferred-skip-");
	cwd = env.tmpDir;
	runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: SESSION_ID });
	cacheManager = new CacheManager(false);
});

afterEach(() => {
	cancelLSPIdleReset();
	resetPendingRunnerFindings();
	resetObservedRunnerLatency();
	env.cleanup();
});

beforeEach(() => resetLateDelta());
beforeEach(() => clearCoverageNoticeState());

const REFUSED = 'lsp rejected /p/.cfg: "boom". It ran on its default settings.';

describe("a deferred runner that settles skipped names its cause at turn end (#6105 F3)", () => {
	it("the premise: a collect-later runner defers off the edit result, then settles skipped", async () => {
		// The real dispatcher path: a slow runner moves off the post-write path,
		// the edit says it will be reported at turn end, and the run settles
		// skipped (the file is outside the session's project: no server asked).
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		observeRunnerLatency({
			projectRoot: cwd,
			runnerId: "lsp",
			durationMs: COLLECT_LATER_THRESHOLD_MS + 1,
		});
		let settleRun!: (result: RunnerResult) => void;
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: "lsp",
				appliesTo: ["jsts"],
				priority: 1,
				run: () =>
					new Promise<RunnerResult>((resolve) => (settleRun = resolve)),
			}),
		);
		const ctx = createDispatchContext(
			filePath,
			cwd,
			{ getFlag: () => false },
			new FactStore(),
		);
		Object.defineProperty(ctx, "writeIndex", { value: 1 });
		const edit = await dispatchForFile(
			ctx,
			[{ mode: "all", runnerIds: ["lsp"] }],
			registry,
		);
		// The premise: the edit result promises the runner is reported at turn
		// end. This half holds on origin/master.
		expect(edit.output).toContain("Pending runners (reported at turn end)");
		expect(edit.output).toContain("lsp");

		settleRun(skipped("outside-project-root"));
		await settle();
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		const text = turnEndText(cacheManager, cwd, runtime);
		// The turn end must name the runner that settled and the cause its
		// result already states. On origin/master nothing is rendered here.
		expect(text).toContain("Deferred runner lsp skipped");
		expect(text).toContain(
			"the file is outside this session's project and no language server was asked",
		);
	});

	/** One turn whose deferred run says its tool refused the same config. */
	const refusedTurn = async (writeIndex: number) => {
		// Another file, so only the once-per-config latch can quiet turn 2.
		const filePath = path.join(cwd, `fixture${writeIndex}.ts`);
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		observeRunnerLatency({
			projectRoot: cwd,
			runnerId: "lsp",
			durationMs: COLLECT_LATER_THRESHOLD_MS + 1,
		});
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: "lsp",
				appliesTo: ["jsts"],
				priority: 1,
				run: async (): Promise<RunnerResult> => ({
					status: "succeeded",
					diagnostics: [
						{
							id: `warn-${writeIndex}`,
							message: `warn-${writeIndex}`,
							filePath,
							line: 1,
							severity: "warning",
							semantic: "warning",
							tool: "lsp",
						},
					],
					semantic: "warning",
					rejectedConfig: { file: "/p/.cfg", detail: "boom", key: "k" },
				}),
			}),
		);
		const ctx = createDispatchContext(
			filePath,
			cwd,
			{ getFlag: () => false },
			new FactStore(),
		);
		Object.defineProperty(ctx, "writeIndex", { value: writeIndex });
		await dispatchForFile(ctx, [{ mode: "all", runnerIds: ["lsp"] }], registry);
		await settle();
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
	};

	// Recurrence (#6735 round 2): a deferred run on default settings delivered
	// its findings without naming the config its tool refused.
	it("names a refused config for a deferred runner, once", async () => {
		await refusedTurn(1);
		expect(turnEndText(cacheManager, cwd, runtime)).toContain(REFUSED);
		await refusedTurn(2);
		const again = turnEndText(cacheManager, cwd, runtime);
		// A second finding keeps turn 2's message from being a repeat of turn 1's.
		expect(again).toContain("fixture2.ts");
		expect(again).not.toContain("lsp rejected");
	});

	// Recurrence (#6735 round 3): the notice counted as said when it was staged,
	// so a message nobody read took the explanation with it.
	it("names a refused config again when the first message expired unread", async () => {
		await refusedTurn(1);
		vi.useFakeTimers({
			toFake: ["Date"],
			now: Date.now() + 2 * DEFAULT_MAX_AGE_MS,
		});
		try {
			await refusedTurn(2);
			const text = turnEndText(cacheManager, cwd, runtime);
			expect(text).toContain("fixture2.ts");
			expect(text).not.toContain("fixture1.ts");
			expect(text).toContain(REFUSED);
		} finally {
			vi.useRealTimers();
		}
	});

	it("names the server-never-started cause the review's example carries", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		deferSettled(cwd, filePath, "lsp", {
			status: "skipped",
			diagnostics: [],
			semantic: "none",
			primaryUnavailableCause: "unstarted",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		const text = turnEndText(cacheManager, cwd, runtime);
		expect(text).toContain("Deferred runner lsp skipped");
		expect(text).toContain("it could not be started, or was still starting");
	});

	it("names the wait-budget cause when the deferred run settled inconclusive", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		deferSettled(cwd, filePath, "lsp", {
			status: "skipped",
			diagnostics: [],
			semantic: "none",
			inconclusiveReason: "diagnostics-wait",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		const text = turnEndText(cacheManager, cwd, runtime);
		expect(text).toContain("Deferred runner lsp skipped");
		expect(text).toContain(
			"no document diagnostics arrived within the wait budget",
		);
	});

	it("still names the runner when the skip states no reason", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const fixture = 1;\n");
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		deferSettled(cwd, filePath, "biome", {
			status: "skipped",
			diagnostics: [],
			semantic: "none",
		});
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		const text = turnEndText(cacheManager, cwd, runtime);
		expect(text).toContain("Deferred runner biome skipped");
	});

	it("renders one line per runner per turn, not per file", async () => {
		const fileA = path.join(cwd, "a.ts");
		const fileB = path.join(cwd, "b.ts");
		fs.writeFileSync(fileA, "const a = 1;\n");
		fs.writeFileSync(fileB, "const b = 1;\n");
		cacheManager.addModifiedRange(
			fileA,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		cacheManager.addModifiedRange(
			fileB,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		// Two files deferred the same runner; both settled skipped.
		deferSettled(cwd, fileA, "eslint", skipped("not-installed"));
		deferSettled(cwd, fileB, "eslint", skipped("not-installed"));
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		const text = turnEndText(cacheManager, cwd, runtime);
		const lines = text.split("Deferred runner eslint").length - 1;
		expect(lines).toBe(1);
		expect(text).toContain("not installed");
	});

	it("shows a deferred skip line once per runner and cause per session, again when the cause changes", async () => {
		const fileA = path.join(cwd, "a.ts");
		const fileB = path.join(cwd, "b.ts");
		fs.writeFileSync(fileA, "const a = 1;\n");
		fs.writeFileSync(fileB, "const b = 1;\n");
		const runTurn = async (
			file: string,
			runnerId: string,
			result: RunnerResult,
		) => {
			cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				cwd,
				SESSION_ID,
			);
			deferSettled(cwd, file, runnerId, result);
			await settle();
			await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
			return turnEndText(cacheManager, cwd, runtime);
		};

		const first = await runTurn(fileA, "eslint", skipped("not-installed"));
		// A second turn with different content so delivery is not suppressed as
		// the same message: the same eslint cause must stay quiet, while the new
		// biome cause renders.
		const fileC = path.join(cwd, "c.ts");
		fs.writeFileSync(fileC, "const c = 1;\n");
		cacheManager.addModifiedRange(
			fileB,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		cacheManager.addModifiedRange(
			fileC,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		deferSettled(cwd, fileB, "eslint", skipped("not-installed"));
		deferSettled(cwd, fileC, "biome", skipped("not-installed"));
		await settle();
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		const sameCause = turnEndText(cacheManager, cwd, runtime);
		const changedCause = await runTurn(
			fileA,
			"eslint",
			skipped("not-configured"),
		);
		const otherRunner = await runTurn(
			fileB,
			"biome",
			skipped("not-configured"),
		);

		expect(first).toContain("Deferred runner eslint skipped");
		expect(first).toContain("not installed");
		expect(sameCause).toContain("Deferred runner biome skipped");
		expect(sameCause).not.toContain("Deferred runner eslint skipped");
		expect(changedCause).toContain("Deferred runner eslint skipped");
		expect(changedCause).toContain("not configured");
		expect(otherRunner).toContain("Deferred runner biome skipped");
		expect(otherRunner).toContain("not configured");
	});
});

/**
 * #6625: the late drain's delta over rows a real dispatch deferred. Recurrence
 * it prevents: turn end listing a warning the file already held as news, or
 * dropping an old error along with it.
 */
describe("#6625 a deferred run's old rows", () => {
	/** An inline run takes the baseline, then a slow one reports at turn end. */
	async function lateText(noDelta: boolean, moved = false): Promise<string> {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const a = 1;\nconst b = 2;\nconst c = 3;\n");
		const facts = new FactStore();
		const row = (
			line: number,
			severity: "error" | "warning",
			rule: string,
		) => ({
			id: rule,
			tool: "lsp",
			filePath,
			line,
			column: 1,
			severity,
			semantic: "warning" as const,
			message: rule + " message",
			rule,
		});
		let rows = [row(1, "error", "old-error"), row(2, "warning", "old-warn")];
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: "lsp",
				appliesTo: ["jsts"],
				priority: 1,
				run: async (): Promise<RunnerResult> => ({
					status: "succeeded",
					diagnostics: rows,
					semantic: "warning",
				}),
			}),
		);
		const dispatch = (writeIndex: number) => {
			const ctx = createDispatchContext(
				filePath,
				cwd,
				{ getFlag: (name: string) => noDelta && name === "no-delta" },
				facts,
			);
			Object.defineProperty(ctx, "writeIndex", { value: writeIndex });
			return dispatchForFile(
				ctx,
				[{ mode: "all", runnerIds: ["lsp"] }],
				registry,
			);
		};
		await dispatch(1);
		observeRunnerLatency({
			projectRoot: cwd,
			runnerId: "lsp",
			durationMs: COLLECT_LATER_THRESHOLD_MS + 1,
		});
		rows = moved
			? [row(3, "warning", "old-warn")]
			: [...rows, row(3, "warning", "unplaced-warn")];
		await dispatch(2);
		await settle();
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 3 },
			false,
			cwd,
			SESSION_ID,
		);
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));
		return turnEndText(cacheManager, cwd, runtime);
	}

	it("lists the old error, leaves out the old warning and counts the unplaced one", async () => {
		const text = await lateText(false);
		expect(text).toContain(
			"[old-error] old-error message (already in the file before this edit; fix it too)",
		);
		expect(text).not.toContain("old-warn");
		expect(text).not.toContain("unplaced-warn");
		expect(text).toContain("cannot tell whether 1 more note is new");
	});

	it("lists the old error without asking for a fix when the setting is false", async () => {
		setRequirePreExistingFixes(false);
		try {
			const text = await lateText(false);
			expect(text).toContain(
				"[old-error] old-error message (already in the file before this edit)",
			);
			expect(text).not.toContain("fix it too");
		} finally {
			setRequirePreExistingFixes(true);
		}
	});

	it("does not list an old warning an edit above it moved", async () => {
		// RECURRENCE GUARDED: a shifted line misses the snapshot, and the old
		// row came back as new.
		// The count names its tool, which this row's helper calls by the rule.
		const text = await lateText(false, true);
		expect(text).not.toContain("old-warn message");
		expect(text).toContain("cannot tell whether 1 note is new");
	});

	it("leaves out a warning the pre-edit seed holds, and lists another file's row as unplaced", async () => {
		const filePath = path.join(cwd, "fixture.ts");
		fs.writeFileSync(filePath, "const a = 1;\nconst b = 2;\n");
		const facts = new FactStore();
		const ctx = createDispatchContext(
			filePath,
			cwd,
			{ getFlag: () => false },
			facts,
			false,
			[{ start: 1, end: 1 }],
		);
		Object.defineProperty(ctx, "writeIndex", { value: 1 });
		// The integration path's fact providers set this before a dispatch.
		facts.setFileFact(
			ctx.filePath,
			"file.content",
			"const a = 1;\nconst b = 2;\n",
		);
		fs.writeFileSync(path.join(cwd, "other.ts"), "const z = 1;\n");
		const row = (at: string, line: number, rule: string) => ({
			id: rule,
			tool: "eslint",
			filePath: at,
			line,
			column: 1,
			severity: "warning" as const,
			semantic: "warning" as const,
			message: rule + " message",
			rule,
		});
		const seeded = row(ctx.filePath, 1, "seeded-warn");
		installPreEditAnswer(facts, ctx.filePath, false, {
			content: "const a = 1;\nconst b = 2;\n",
			blockers: [],
			warnings: [{ ...seeded, runnerId: "eslint" }],
			asked: ["eslint"],
			answered: new Set(["eslint"]),
		});
		observeRunnerLatency({
			projectRoot: cwd,
			runnerId: "eslint",
			durationMs: COLLECT_LATER_THRESHOLD_MS + 1,
		});
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: "eslint",
				appliesTo: ["jsts"],
				priority: 1,
				run: async (): Promise<RunnerResult> => ({
					status: "succeeded",
					diagnostics: [
						seeded,
						row(path.join(cwd, "other.ts"), 1, "other-warn"),
					],
					semantic: "warning",
				}),
			}),
		);
		await dispatchForFile(
			ctx,
			[{ mode: "all", runnerIds: ["eslint"] }],
			registry,
		);
		await settle();
		cacheManager.addModifiedRange(
			filePath,
			{ start: 1, end: 1 },
			false,
			cwd,
			SESSION_ID,
		);
		await handleTurnEnd(makeTurnEndDeps(runtime, cacheManager, cwd));

		const text = turnEndText(cacheManager, cwd, runtime);
		expect(text).not.toContain("seeded-warn");
		expect(text).not.toContain("other-warn");
		expect(text).toContain("cannot tell whether 1 note is new");
	});

	it("lists every row under --no-delta", async () => {
		const text = await lateText(true);
		expect(text).toContain("[old-error]");
		expect(text).toContain("[old-warn]");
		expect(text).toContain("[unplaced-warn]");
		expect(text).not.toContain("cannot tell");
	});
});
