/**
 * #6797: a failing test held the commit, the test file was deleted, and the
 * hold stayed for the rest of the session: no run can pass for a file that is
 * gone. Driven through the commit's `tool_call` and the real turn end over real
 * files.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	mergeGitGuardTestFailure,
	releaseDeletedTestHolds,
} from "../../clients/git-guard.js";
import { getRecentLoggedPhases } from "../../clients/latency-logger.js";
import { recordSections } from "../../clients/open-blockers.js";
import { consumeTurnEndFindings } from "../../clients/runtime-context.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleToolCall } from "../../clients/runtime-tool-call.js";
import {
	createTurnHarness,
	type TurnHarness,
} from "../support/turn-harness.js";
import { runHandlerExpectingNoThrow } from "../support/handler-verdict.js";

let h: TurnHarness & { cwd: string };
let cleanup: () => void;

beforeEach(() => {
	const built = createTurnHarness({ prefix: "pi-lens-deleted-hold-" });
	cleanup = built.cleanup;
	h = Object.assign(built.harness, {
		cwd: path.dirname(built.harness.pathOf("x")),
		remove: (relative: string) =>
			fs.rmSync(built.harness.pathOf(relative), { force: true }),
	});
});
afterEach(() => cleanup());

const GUARD = { "lens-guard": true };

/** Write the test files and hold the commit on them, as a failed run does. */
function hold(...names: string[]): string[] {
	const files = names.map((name) => h.write(name, "test();\n"));
	mergeGitGuardTestFailure(
		h.cacheManager,
		h.cwd,
		h.runtime,
		names.map((name) => "[Tests] failure text of " + name).join("\n\n"),
		files,
	);
	return files;
}

const commit = (runtime: RuntimeCoordinator = h.runtime) =>
	runHandlerExpectingNoThrow(() =>
		handleToolCall({
			event: { toolName: "bash", input: { command: "git commit -m x" } },
			ctx: { cwd: h.cwd },
			lensEnabled: true,
			getFlag: (name: string) => name === "lens-guard",
			dbg: () => {},
			runtime,
			cacheManager: h.cacheManager,
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
			resetLSPService: () => {},
		} as unknown as Parameters<typeof handleToolCall>[0]),
	) as Promise<{ block?: boolean; reason?: string } | undefined>;

const told = (): string =>
	consumeTurnEndFindings(h.cacheManager, h.cwd, h.runtime)?.messages?.[0]
		?.content ?? "";

const held = () =>
	h.cacheManager.readCache<{
		testFailureFiles?: string[];
		testFailureContent?: string;
	}>("turn-end-findings", h.cwd, Number.POSITIVE_INFINITY)?.data;

describe("#6797: a deleted test file ends its commit hold", () => {
	it("allows the commit after a delete and says it was not a pass", async () => {
		h.edit("src.ts", "export const a = 1;\n");
		hold("a.test.ts");
		await h.turnEnd({ flags: GUARD });
		expect((await commit())?.block).toBe(true);

		h.remove("a.test.ts");

		expect((await commit())?.block).toBeFalsy();
		const message = told();
		expect(message).toContain("a.test.ts");
		expect(message).toContain("deleted. This is not a pass.");
		expect(message).not.toContain("failure text of a.test.ts");
		expect(told()).toBe("");
		expect(
			getRecentLoggedPhases().find((row) => row.phase === "test_hold_released")
				?.metadata,
		).toEqual({ files: 1 });
	});

	it("keeps the other file's hold and drops the deleted file's text", async () => {
		hold("a.test.ts", "b.test.ts");
		h.remove("a.test.ts");

		const verdict = await commit();

		expect(verdict?.block).toBe(true);
		expect(held()?.testFailureFiles).toEqual([h.pathOf("b.test.ts")]);
		expect(held()?.testFailureContent).toContain("b.test.ts");
		expect(held()?.testFailureContent).not.toContain("a.test.ts");
		const sections = recordSections(h.runtime, h.cacheManager, {
			cwd: h.cwd,
			sessionId: h.runtime.telemetrySessionId,
		});
		expect(sections.map((section) => section.text).join("\n")).not.toContain(
			"failure text of a.test.ts",
		);
	});

	it("does not name a deleted test in the blocker reminder", () => {
		hold("a.test.ts", "b.test.ts");
		h.remove("a.test.ts");

		const sections = recordSections(h.runtime, h.cacheManager, {
			cwd: h.cwd,
			sessionId: h.runtime.telemetrySessionId,
		});

		expect(sections.map((s) => s.text).join("\n")).not.toContain("a.test.ts");
	});

	it("releases the hold of a moved test", async () => {
		const [file, other] = hold("a.test.ts", "b.test.ts");
		fs.renameSync(file as string, h.pathOf("moved.test.ts"));

		expect((await commit())?.block).toBe(true);
		expect(held()?.testFailureFiles).toEqual([other]);
	});

	it("says it at a read-only turn end", async () => {
		h.edit("src.ts", "export const a = 1;\n");
		hold("a.test.ts");
		await h.turnEnd({ flags: GUARD });
		h.runtime.beginTurn();
		h.remove("a.test.ts");

		const view = await h.turnEnd({ flags: GUARD });

		expect(view.text).toContain("deleted. This is not a pass.");
		expect((await commit())?.block).toBeFalsy();
	});

	it("releases a hold an earlier session left", async () => {
		hold("a.test.ts", "b.test.ts");
		h.remove("a.test.ts");
		h.remove("b.test.ts");
		const later = new RuntimeCoordinator();
		later.setTelemetryIdentity({ sessionId: "later" });

		expect((await commit(later))?.block).toBeFalsy();
		expect(held()?.testFailureFiles).toBeUndefined();
	});

	it("releases a record as master stored it", async () => {
		const file = h.pathOf("a.test.ts");
		h.cacheManager.writeCache(
			"turn-end-findings",
			{
				content: "[Tests] failed",
				testFailureContent: "[Tests] failed",
				testFailureFiles: [file],
				testFailures: true,
				hasBlockers: true,
				affectedFiles: [file],
				sessionId: "a-master-session",
				projectSeqStart: 0,
				projectSeqEnd: 0,
				fileSeqByPath: {},
				fileContentHashes: {},
				consumed: true,
			},
			h.cwd,
		);

		expect((await commit())?.block).toBeFalsy();
		expect(told()).toContain("deleted. This is not a pass.");
	});

	it("does not hold again for a file that comes back", async () => {
		h.edit("src.ts", "export const a = 1;\n");
		hold("a.test.ts");
		await h.turnEnd({ flags: GUARD });
		h.remove("a.test.ts");
		await commit();
		h.write("a.test.ts", "test();\n");

		expect((await commit())?.block).toBeFalsy();
	});

	it("releases a file whose folder became a file", () => {
		hold("dir/a.test.ts");
		fs.rmSync(h.pathOf("dir"), { recursive: true });
		fs.writeFileSync(h.pathOf("dir"), "");

		expect(releaseDeletedTestHolds(h.runtime, h.cacheManager, h.cwd)).toContain(
			"a.test.ts",
		);
	});

	it("keeps the hold while the project folder is unreachable", () => {
		hold("a.test.ts");
		const away = h.cwd + "-away";
		fs.renameSync(h.cwd, away);
		try {
			expect(
				releaseDeletedTestHolds(h.runtime, h.cacheManager, h.cwd),
			).toBeUndefined();
			expect(held()?.testFailureFiles).toHaveLength(1);
		} finally {
			fs.renameSync(away, h.cwd);
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"keeps the hold on a file it may not look at",
		async () => {
			hold("locked/a.test.ts");
			fs.chmodSync(h.pathOf("locked"), 0o000);
			try {
				expect((await commit())?.block).toBe(true);
				expect(held()?.testFailureFiles).toHaveLength(1);
			} finally {
				fs.chmodSync(h.pathOf("locked"), 0o755);
			}
		},
	);

	const links = process.platform !== "win32";
	it.skipIf(!links)(
		"keeps the hold when the file system refuses the stat",
		() => {
			// A link loop answers ELOOP, root too; Windows needs a privilege to link.
			const [file] = hold("a.test.ts");
			h.remove("a.test.ts");
			fs.symlinkSync(path.basename(file as string), file as string);

			expect(
				releaseDeletedTestHolds(h.runtime, h.cacheManager, h.cwd),
			).toBeUndefined();
			expect(held()?.testFailureFiles).toHaveLength(1);
		},
	);
});
