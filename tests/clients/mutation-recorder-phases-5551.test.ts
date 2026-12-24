/**
 * #5551: the mutation recorder's in-process steps, called directly. The cases
 * that drive them through `handleToolResult` are in
 * `runtime-tool-result.test.ts`, which already doubles the pipeline.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	type MutationBridgeDeps,
	recordMutationOutcome,
	recordMutationThroughSeam,
} from "../../clients/mutation-bridge.js";
import { _observedMutationStateForTests } from "../../clients/observed-mutation.js";
import { captureReadContentBinding } from "../../clients/read-guard.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
	const env = setupTestEnvironment("pi-lens-5551-phases-");
	cleanups.push(env.cleanup);
	const filePath = createTempFile(env.tmpDir, "a.ts", "let a = 1;\n");
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = env.tmpDir;
	return { filePath, runtime };
}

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
