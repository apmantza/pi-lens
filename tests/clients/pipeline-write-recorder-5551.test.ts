/**
 * #5551: a file pi-lens's in-band pipeline rewrote as a side effect of an
 * agent's write records through the one writer recorder
 * (`recordMutationOutcome`, the `pipeline` writer), so it reaches every
 * consumer that recorder reaches.
 *
 * Recurrence this prevents: the classified chain's own side-effect loop took
 * the change-log row and the turn-state range by hand and skipped the handled
 * mark (`noteMutationHandled`). The next `agent_settled` sweep then read
 * pi-lens's own autofix of the sibling as drift no tool call explains and
 * replayed it through the bridge as `settled-sweep`: a second change-log row,
 * a deferred pass over pi-lens's own bytes, and an end to the authorship the
 * dispatch had just credited (#3520 no-drop).
 *
 * Driven through the production `handleToolResult` with a real
 * `RuntimeCoordinator` and `CacheManager`, then the real
 * `runObservedSettledSweep` as `index.ts` wires it. The pipeline is the one
 * double: a real whole-package fixer needs a toolchain. Each sweep carries a
 * control file an outside writer changed in the same window, so a sweep that
 * reports nothing is not mistaken for the fix.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CacheManager } from "../../clients/cache-manager.js";
import { isRecordableProjectPath } from "../../clients/file-utils.js";
import {
	resetObservedMutationNet,
	runObservedSettledSweep,
} from "../../clients/observed-mutation.js";
import { readChangesSince } from "../../clients/project-changes.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleToolResult } from "../../clients/runtime-tool-result.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

vi.mock("../../clients/pipeline.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/pipeline.js")>()),
	runPipeline: vi.fn(),
}));

beforeEach(() => {
	resetObservedMutationNet();
});

interface Fixture {
	root: string;
	main: string;
	sibling: string;
	control: string;
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
}

function fixture(root: string): Fixture {
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = root;
	return {
		root,
		main: createTempFile(root, "src/main.rs", "mod helper;\n"),
		sibling: createTempFile(root, "src/helper.rs", "pub fn h() {}\n"),
		control: createTempFile(root, "src/control.rs", "pub fn c() {}\n"),
		runtime,
		cacheManager: new CacheManager(false),
	};
}

/** One settle's sweep over the sibling and the control, as index.ts runs it. */
async function sweep(f: Fixture, turnIndex: number): Promise<string[]> {
	const result = await runObservedSettledSweep({
		turnIndex,
		getTrackedPaths: () => [f.sibling, f.control],
		record: () => true,
		isRecordable: (candidate) => isRecordableProjectPath(candidate, f.root),
	});
	return result.drifted;
}

/** The agent writes main.rs; the pipeline's fixer rewrites helper.rs too. */
async function writeWithSiblingFix(f: Fixture): Promise<void> {
	const { runPipeline } = await import("../../clients/pipeline.js");
	vi.mocked(runPipeline).mockImplementationOnce((async () => {
		fs.writeFileSync(f.sibling, "pub fn h() -> u32 { 1 }\n");
		return {
			output: "",
			hasBlockers: false,
			isError: false,
			fileModified: false,
			checkedClean: false,
			changedFiles: [f.sibling],
		};
	}) as never);
	await handleToolResult({
		event: {
			toolName: "write",
			input: { path: f.main, content: "mod helper;\n" },
			content: [{ type: "text", text: "wrote" }],
		},
		getFlag: () => false,
		dbg: () => {},
		runtime: f.runtime,
		cacheManager: f.cacheManager,
		resetLSPService: () => {},
		readGuard: f.runtime.readGuard,
		agentBehaviorRecord: () => [],
		formatBehaviorWarnings: () => "",
	} as never);
	expect(vi.mocked(runPipeline)).toHaveBeenCalled();
}

describe("#5551: the in-band pipeline's side-effect writes record as the pipeline writer", () => {
	it("leaves a sibling the pipeline rewrote out of the next settled sweep's drift", async () => {
		const env = setupTestEnvironment("pi-lens-5551-pipeline-handled-");
		try {
			const f = fixture(env.tmpDir);
			expect(await sweep(f, 1)).toEqual([]);
			await writeWithSiblingFix(f);
			fs.writeFileSync(f.control, "pub fn c() -> u32 { 2 }\n");
			const drifted = await sweep(f, 2);
			expect(drifted).toContain(path.resolve(f.control));
			expect(drifted).not.toContain(path.resolve(f.sibling));
		} finally {
			env.cleanup();
		}
	});

	it("records the sibling's change-log row and its whole-file turn-state range", async () => {
		const env = setupTestEnvironment("pi-lens-5551-pipeline-records-");
		try {
			const f = fixture(env.tmpDir);
			await writeWithSiblingFix(f);
			const rows = readChangesSince(f.root, 0).map((row) => [
				path.basename(row.filePath),
				row.source,
			]);
			expect(rows).toContainEqual(["helper.rs", "autofix"]);
			const files = f.cacheManager.readTurnState(f.root).files;
			const sibling = Object.entries(files).find(
				([file]) => path.basename(file) === "helper.rs",
			)?.[1];
			expect(sibling?.modifiedRanges).toEqual([{ start: 1, end: 2 }]);
		} finally {
			env.cleanup();
		}
	});
});
