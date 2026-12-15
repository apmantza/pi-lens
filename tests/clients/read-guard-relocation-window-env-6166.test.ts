/**
 * #6166: `PI_LENS_READ_GUARD_RELOCATION_WINDOW_PER_EDIT` is a non-negative knob
 * (zero is a value: no per-edit growth, a fixed window at the floor), read once
 * at module load. The owner's two readers differ on exactly zero, so this pins
 * the reader choice at its consumer, the adaptive relocation window in
 * `ReadGuard.checkEdit`.
 *
 * Recurrence: the pre-fold parse was `Math.max(0, parseInt(raw) || 20)`, which
 * read an explicit `0` as the default 20, so the knob could not switch the
 * growth off. Swapping `nonNegativeIntEnv` for `positiveIntEnv` would restore
 * that and stayed green: the zero row was unpinned (#6202 review F4).
 *
 * The scene: three applied edits widen the window to 3 x PER_EDIT lines
 * (floored at 40). The edited lines move 49 lines down and a decoy copy sits far
 * below, so the whole-file scan sees two matches and only the window can pick
 * the near one. A window of 60 reaches the near copy; a window of 40 does not.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setupTestEnvironment } from "./test-utils.js";

vi.mock("../../clients/read-guard-logger.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../clients/read-guard-logger.js")
	>()),
	logReadGuardEvent: vi.fn(),
	getReadGuardLogPath: vi.fn(() => "/dev/null"),
}));

vi.mock("../../clients/file-time.js", () => ({
	createFileTime: (_sessionId: string) => ({
		read: vi.fn(),
		hasChanged: vi.fn(() => false),
		assert: vi.fn(),
		get: vi.fn(),
	}),
	FileTimeError: class FileTimeError extends Error {},
}));

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetModules();
});

async function relocationAfterThreeEdits(
	raw: string | undefined,
): Promise<{ from: [number, number]; to: [number, number] } | undefined> {
	vi.stubEnv("PI_LENS_READ_GUARD_RELOCATION_WINDOW_PER_EDIT", raw);
	vi.resetModules();
	const { createReadGuard } = await import("../../clients/read-guard.js");
	const env = setupTestEnvironment("read-guard-window-env-");
	try {
		const filePath = path.join(env.tmpDir, "api.ts");
		fs.writeFileSync(filePath, "alpha\nbeta\nneedleOne\nneedleTwo\ngamma\n");
		const guard = createReadGuard("window-env-session");
		guard.recordRead({
			filePath,
			requestedOffset: 1,
			requestedLimit: 5,
			effectiveOffset: 1,
			effectiveLimit: 5,
			expandedByLsp: false,
			turnIndex: 1,
			writeIndex: 1,
			timestamp: Date.now(),
		});
		// Three applied edits on the unchanged file: each is an `allow` record.
		for (let i = 0; i < 3; i++)
			expect(guard.checkEdit(filePath, [3, 4]).action).toBe("allow");
		const pad = (n: number, tag: string) =>
			Array.from({ length: n }, (_, i) => `${tag}${i}`).join("\n");
		fs.writeFileSync(
			filePath,
			`${pad(49, "pad")}\nalpha\nbeta\nneedleOne\nneedleTwo\ngamma\n${pad(150, "far")}\nneedleOne\nneedleTwo\n`,
		);
		const verdict = guard.checkEdit(filePath, [3, 4]);
		expect(verdict.action).toBe("block");
		return verdict.relocation;
	} finally {
		env.cleanup();
	}
}

describe("PI_LENS_READ_GUARD_RELOCATION_WINDOW_PER_EDIT reaches the adaptive window (#6166)", () => {
	it.each([
		["unset (the default 20 per edit)", undefined],
		["a negative (refused, the default)", "-5"],
		["seconds (refused, the default)", "10s"],
		["a ms suffix (read as 40 per edit)", "40ms"],
	])("%s widens the window to the near copy", async (_label, raw) => {
		expect(await relocationAfterThreeEdits(raw)).toEqual({
			from: [3, 4],
			to: [52, 53],
		});
	});

	// Zero is a value: no per-edit growth, so the window stays at its floor of 40
	// and the near copy, 49 lines away, is out of reach.
	it("reads an explicit zero as no per-edit growth, not as the default", async () => {
		expect(await relocationAfterThreeEdits("0")).toBeUndefined();
	});
});
