/**
 * #5258 (#6272 F1): a tree-sitter lane whose bundled rules never loaded did
 * not check the file, and says so.
 *
 * Recurrence prevented: the lane answered `skipped("no-files-matched")` for
 * every language with no rules, which `reachedNoVerdict` counts as a verdict,
 * so a missing or unreadable bundled rule root (an install-layout failure,
 * #2587) retired the lane's recorded blockers (master answered `succeeded`;
 * the first fix answered a verdict-reaching skip). A root that does not load is
 * `did-not-run`.
 *
 * Its own file because it replaces `readdirSync` for the one real bundled root
 * path, the process boundary the loader's own health test uses
 * (`tree-sitter-query-loader.test.ts`); every other path reads the real disk,
 * and the lane, the loader and the classification are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const real = vi.hoisted(() => ({
	readdirSync: undefined as unknown as typeof import("node:fs").readdirSync,
	existsSync: undefined as unknown as typeof import("node:fs").existsSync,
}));
const rootGone = vi.hoisted(() => ({
	on: false,
	match: "tree-sitter-queries",
}));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	real.readdirSync = actual.readdirSync;
	real.existsSync = actual.existsSync;
	return {
		...actual,
		existsSync: ((...args: Parameters<typeof actual.existsSync>) =>
			rootGone.on && String(args[0]).includes(rootGone.match)
				? false
				: real.existsSync(...args)) as typeof actual.existsSync,
		readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
			const target = String(args[0]);
			if (rootGone.on && target.includes(rootGone.match)) {
				throw Object.assign(new Error("ENOENT: rules moved aside"), {
					code: "ENOENT",
				});
			}
			return (real.readdirSync as (...a: unknown[]) => unknown)(...args);
		}) as typeof actual.readdirSync,
	};
});

import * as fs from "node:fs";
import * as path from "node:path";
import { resetDegradationLedger } from "../../../clients/degradation-ledger.js";
import {
	clearCoverageNoticeState,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import "../../../clients/dispatch/integration.js";
import { registerDefaultRunners } from "../../../clients/dispatch/runners/index.js";
import {
	reachedNoVerdict,
	type RunnerResult,
} from "../../../clients/dispatch/types.js";
import { _resetBundledQueriesRootHealthForTests } from "../../../clients/tree-sitter-query-loader.js";
import { setupTestEnvironment } from "../test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
beforeEach(() => {
	env = setupTestEnvironment("pi-lens-lane-rules-missing-");
	clearCoverageNoticeState();
	resetDegradationLedger();
	_resetBundledQueriesRootHealthForTests();
});
afterEach(() => {
	rootGone.on = false;
	rootGone.match = "tree-sitter-queries";
	_resetBundledQueriesRootHealthForTests();
	env.cleanup();
});

async function treeSitterOutcome(
	lane = "tree-sitter",
): Promise<RunnerResult | undefined> {
	const filePath = path.join(env.tmpDir, "a.ts");
	fs.writeFileSync(filePath, "export function f() {\n\tdebugger;\n}\n");
	const registry = new RunnerRegistry();
	registerDefaultRunners(registry);
	const ctx = createDispatchContext(
		filePath,
		env.tmpDir,
		{ getFlag: () => undefined },
		new FactStore(),
		false,
		undefined,
		env.tmpDir,
	);
	const outcomes = new Map<string, RunnerResult>();
	await dispatchForFile(
		ctx,
		[{ mode: "all", runnerIds: [lane] }],
		registry,
		(id, r) => outcomes.set(id, r),
		{ dedupeCoverageNotice: false },
	);
	return outcomes.get(lane);
}

describe("tree-sitter lane when its bundled rules never loaded", () => {
	// Control: the same file with the root readable finds the debugger blocker,
	// so the skip below is the missing root and nothing else.
	it("a readable rule root checks the file", async () => {
		const outcome = await treeSitterOutcome();
		expect(outcome?.diagnostics.map((d) => d.rule)).toContain(
			"debugger-statement",
		);
	});

	it("a missing rule root is a fault that reaches no verdict", async () => {
		rootGone.on = true;
		const outcome = await treeSitterOutcome();
		expect(outcome?.status).toBe("skipped");
		expect(outcome?.skipFault).toBe("did-not-run");
		expect(outcome && reachedNoVerdict(outcome)).toBe(true);
	});
});

describe("ast-grep-napi lane when no rules loaded", () => {
	// Recurrence: an empty catalog ran nothing and answered `succeeded`.
	it("an empty catalog is a fault that reaches no verdict", async () => {
		rootGone.match = "ast-grep-rules";
		rootGone.on = true;
		const outcome = await treeSitterOutcome("ast-grep-napi");
		expect(outcome?.status).toBe("skipped");
		expect(outcome?.skipFault).toBe("did-not-run");
	});
});
