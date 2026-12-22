/**
 * #5551: the phases the classified chain hands to the mutation recorder, held
 * through `handleToolResult` with a real `RuntimeCoordinator`, `CacheManager`
 * and change log. The pipeline is the one double: each case needs a result the
 * real runners cannot be told to give (a failure, a rewrite, a deletion).
 *
 * Recurrence prevented: moving a queue predicate or the pipeline's own-file
 * rewrite row out of the chain drops one of them and every other suite stays
 * green. Before this file, neutering the `isError`, autofix-mode, existence,
 * `no-autoformat`, `immediate-format`, publish or own-file receipt step in the
 * built chain left the tool-result suites passing.
 */
import * as fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CacheManager } from "../../clients/cache-manager.js";
import {
	_resetFormatEventsPublishForTests,
	wireFormatEventsBusEmitter,
} from "../../clients/format-events-publish.js";
import {
	type MutationBridgeDeps,
	recordMutationOutcome,
	recordMutationThroughSeam,
} from "../../clients/mutation-bridge.js";
import { captureReadContentBinding } from "../../clients/read-guard.js";
import { _observedMutationStateForTests } from "../../clients/observed-mutation.js";
import { runPipeline } from "../../clients/pipeline.js";
import { readChangesSince } from "../../clients/project-changes.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	clearLastAnalyzedStateCache,
	handleToolResult,
} from "../../clients/runtime-tool-result.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

vi.mock("../../clients/pipeline.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/pipeline.js")>()),
	runPipeline: vi.fn(),
}));

const CLEAN = {
	output: "",
	hasBlockers: false,
	isError: false,
	fileModified: false,
	checkedClean: false,
};

const cleanups: Array<() => void> = [];
const published: Array<{ kinds: string[] }> = [];

beforeEach(async () => {
	await installLspServiceDouble({});
	clearLastAnalyzedStateCache();
	published.length = 0;
	wireFormatEventsBusEmitter((_event, payload) => {
		published.push(payload as { kinds: string[] });
	});
	vi.mocked(runPipeline).mockReset();
	vi.mocked(runPipeline).mockResolvedValue(CLEAN);
});

afterEach(() => {
	_resetFormatEventsPublishForTests();
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
	const env = setupTestEnvironment("pi-lens-5551-phases-");
	cleanups.push(env.cleanup);
	const filePath = createTempFile(env.tmpDir, "a.ts", "let a = 1;\n");
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = env.tmpDir;
	const cacheManager = new CacheManager(false);
	const run = async (
		toolName: "write" | "edit",
		flags: string[] = [],
		content = `let a = ${Math.random()};\n`,
	) => {
		fs.writeFileSync(filePath, content);
		await handleToolResult({
			event: {
				toolName,
				input: { path: filePath },
				content: [{ type: "text", text: "ok" }],
			},
			getFlag: (name: string) => flags.includes(name),
			dbg: () => {},
			runtime,
			cacheManager,
			readGuard: runtime.readGuard,
			biomeClient: {},
			ruffClient: {},
			resetLSPService: () => {},
			agentBehaviorRecord: () => [],
			formatBehaviorWarnings: () => "",
		} as never);
	};
	const queuedKinds = () =>
		runtime
			.consumeDeferredFormatFiles()
			.flatMap((record) => [...record.kinds])
			.sort();
	return { env, filePath, runtime, cacheManager, run, queuedKinds };
}

describe("#5551: the after-analysis queue", () => {
	it("queues autofix and format for an edit and publishes both kinds once", async () => {
		const { run, queuedKinds } = fixture();
		await run("edit");
		await run("edit");
		expect(published.map((p) => p.kinds)).toEqual([["autofix", "format"]]);
		expect(queuedKinds()).toEqual(["autofix", "format"]);
	});

	it("queues no autofix for a whole-file write", async () => {
		const { run, queuedKinds } = fixture();
		await run("write");
		expect(queuedKinds()).toEqual(["format"]);
		expect(published.map((p) => p.kinds)).toEqual([["format"]]);
	});

	it("queues nothing when the pipeline reports an error", async () => {
		vi.mocked(runPipeline).mockResolvedValue({ ...CLEAN, isError: true });
		const { run, queuedKinds } = fixture();
		await run("edit");
		expect(queuedKinds()).toEqual([]);
		expect(published).toEqual([]);
	});

	it("queues nothing for a file the pipeline removed", async () => {
		const { run, filePath, queuedKinds } = fixture();
		vi.mocked(runPipeline).mockImplementation(async () => {
			fs.rmSync(filePath);
			return CLEAN;
		});
		await run("edit");
		expect(queuedKinds()).toEqual([]);
		expect(published).toEqual([]);
	});

	it("queues and publishes only the autofix under --no-autoformat", async () => {
		const { run, queuedKinds } = fixture();
		await run("edit", ["no-autoformat"]);
		expect(published.map((p) => p.kinds)).toEqual([["autofix"]]);
		expect(queuedKinds()).toEqual(["autofix"]);
	});

	it("queues no format for a write under --immediate-format", async () => {
		const { run, queuedKinds } = fixture();
		await run("write", ["immediate-format"]);
		expect(queuedKinds()).toEqual([]);
		expect(published).toEqual([]);
	});
});

describe("#5551: the pipeline's rewrite of the dispatched file", () => {
	it("adds its own autofix change-log row and no second turn range", async () => {
		const { run, env, filePath, cacheManager } = fixture();
		vi.mocked(runPipeline).mockResolvedValue({
			...CLEAN,
			fileModified: true,
			changedFiles: [filePath],
		});
		await run("write");
		expect(readChangesSince(env.tmpDir, 0).map((row) => row.source)).toEqual([
			"agent-write",
			"autofix",
		]);
		const state = cacheManager.readTurnState(env.tmpDir);
		expect(Object.values(state.files).map((f) => f.modifiedRanges)).toEqual([
			[{ start: 1, end: 2 }],
		]);
	});
});

describe("#5551: the second own-write stamp", () => {
	it("is skipped under --no-read-guard", async () => {
		const { run, runtime } = fixture();
		const stamps = vi.spyOn(runtime.readGuard, "recordWritten");
		await run("write", ["no-read-guard"]);
		expect(stamps).toHaveBeenCalledTimes(1);
	});
});

describe("#5551: the recorder's steps are in-process only", () => {
	const handled = () => _observedMutationStateForTests().handled;

	it("runs a step called alone", () => {
		const { filePath } = fixture();
		recordMutationOutcome({ phase: "handled", filePath });
		expect(handled().some((key) => key.endsWith("a.ts"))).toBe(true);
	});

	it("drops a producer's entry that names a step", () => {
		const env = setupTestEnvironment("pi-lens-5551-forged-");
		cleanups.push(env.cleanup);
		const filePath = createTempFile(env.tmpDir, "forged.ts", "let f = 1;\n");
		// Recurrence: dispatching on the entry's own `phase` would let a
		// co-process producer mark a file handled and hide its write from the sweep.
		const taken = recordMutationThroughSeam({ phase: "handled", filePath }, {
			dbg: () => {},
		} as unknown as MutationBridgeDeps);
		expect(taken).toBe(false);
		expect(handled().some((key) => key.endsWith("forged.ts"))).toBe(false);
	});
});

describe("#5551: the stamp step after the dispatch claim", () => {
	it("drops the pre-image the first stamp already spent", () => {
		const { filePath, runtime } = fixture();
		const stamps = vi.spyOn(runtime.readGuard, "recordWritten");
		const step = {
			phase: "stamp" as const,
			readGuard: runtime.readGuard,
			filePath,
			kind: "write" as const,
			authoredRanges: undefined,
			stamp: {
				stampFileTime: true,
				preWriteBinding: captureReadContentBinding(filePath, 1, 1),
			},
			contentHash: "hash",
			bytesAuthored: true,
		};
		recordMutationOutcome(step);
		recordMutationOutcome({
			...step,
			afterClaim: {
				noReadGuard: false,
				sessionLive: true,
				session: runtime.captureSessionGeneration(),
			},
		});
		expect(
			stamps.mock.calls.map(([, opts]) => !!opts?.preWriteBinding),
		).toEqual([true, false]);
	});
});
