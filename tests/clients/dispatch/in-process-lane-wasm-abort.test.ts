/**
 * #5258: after the tree-sitter WASM runtime aborts, the two lanes that read
 * its trees say so instead of reading clean.
 *
 * Recurrence prevented: a runtime that aborted answered every query and every
 * fact provider with nothing, so the tree-sitter lane returned a clean file
 * (once the abort landed mid-run, `runQueriesOnFile` answered `[]`) and the
 * fact rules, handed the providers' empty defaults, did too (#4484 r3 fixed the
 * skip's verdict; this is the run that never started).
 *
 * A file of its own: the abort is process-lifetime by design
 * (`markTreeSitterWasmAborted`), so it must not reach another test file's
 * module graph. The other outcomes of these lanes are in
 * `in-process-lane-matrix.test.ts`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	clearCoverageNoticeState,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { runProviders } from "../../../clients/dispatch/fact-runner.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import "../../../clients/dispatch/integration.js";
import { registerDefaultRunners } from "../../../clients/dispatch/runners/index.js";
import {
	reachedNoVerdict,
	type RunnerResult,
} from "../../../clients/dispatch/types.js";
import {
	_resetSharedTreeSitterClientForTests,
	markTreeSitterWasmAborted,
} from "../../../clients/tree-sitter-shared.js";
import { setupTestEnvironment } from "../test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
beforeEach(() => {
	env = setupTestEnvironment("pi-lens-lane-abort-");
	clearCoverageNoticeState();
});
afterEach(() => {
	_resetSharedTreeSitterClientForTests();
	env.cleanup();
});

async function dispatchAfterAbort(
	lane: "tree-sitter" | "fact-rules",
): Promise<RunnerResult | undefined> {
	const filePath = path.join(env.tmpDir, "aborted.ts");
	fs.writeFileSync(
		filePath,
		"export function g() {\n\ttry {\n\t\tJSON.parse('x');\n\t} catch (e) {}\n}\n",
	);
	markTreeSitterWasmAborted();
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
	await runProviders(ctx);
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

async function expectFault(lane: "tree-sitter" | "fact-rules") {
	const outcome = await dispatchAfterAbort(lane);
	expect(outcome?.status).toBe("skipped");
	expect(outcome?.skipFault).toBe("did-not-run");
	expect(outcome?.diagnostics).toEqual([]);
	expect(outcome && reachedNoVerdict(outcome)).toBe(true);
}

describe("in-process lanes after a WASM abort", () => {
	it("tree-sitter: aborted is a fault that reaches no verdict", async () => {
		await expectFault("tree-sitter");
	});

	it("fact-rules: aborted is a fault that reaches no verdict", async () => {
		await expectFault("fact-rules");
	});
});
