/**
 * #6797: a failing test held the commit, the test file was deleted, and the
 * hold stayed for the rest of the session: no run can pass for a file that is
 * gone. Driven through the commit's `tool_call` and the real turn end (the
 * MCP host's delivery; pi's is `tests/index-6797-deleted-test-hold.test.ts`)
 * over real files.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	mergeGitGuardTestFailure,
	releaseDeletedTestHolds,
} from "../../clients/git-guard.js";
import { getRecentLoggedPhases } from "../../clients/latency-logger.js";
import {
	markPendingAuxiliaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import { recordSections } from "../../clients/open-blockers.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleToolCall } from "../../clients/runtime-tool-call.js";
import { beginScope } from "../../clients/session-scope.js";
import {
	createTurnHarness,
	type TurnHarness,
} from "../support/turn-harness.js";
import { runHandlerExpectingNoThrow } from "../support/handler-verdict.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";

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

const held = () =>
	h.cacheManager.readCache<{
		testFailureFiles?: string[];
		testFailureContent?: string;
		testFailures?: boolean;
		content?: string;
	}>("turn-end-findings", h.cwd, Number.POSITIVE_INFINITY)?.data;

describe("#6797: a deleted test file ends its commit hold", () => {
	const turnEnd = (options: Parameters<TurnHarness["turnEnd"]>[0] = {}) =>
		h.turnEnd({ flags: { "lens-guard": true }, ...options });
	const NOTE =
		"A failing test file was deleted, so its commit hold ended. This is not a pass: ";

	it("lets the commit through without writing, and the turn end says it once", async () => {
		const [file] = hold("a.test.ts");
		fs.rmSync(file as string);
		const before = held();

		expect((await commit())?.block).toBeFalsy();
		expect(held()).toEqual(before);

		h.runtime.beginTurn();
		const view = await turnEnd();
		expect(view.text).toContain(`${NOTE}a.test.ts.`);
		expect(view.text).not.toContain("Historical finding");
		expect(held()?.testFailures).toBeFalsy();
		expect(
			getRecentLoggedPhases().find((row) => row.phase === "test_hold_released")
				?.metadata,
		).toEqual({ files: 1 });

		h.runtime.beginTurn();
		expect((await turnEnd()).text).toBe("");
	});

	it("keeps the other file's hold and quotes nothing of the deleted one", async () => {
		const [gone] = hold("a.test.ts", "b.test.ts");
		fs.rmSync(gone as string);
		const before = held();

		expect((await commit())?.block).toBe(true);
		const reminder = recordSections(h.runtime, h.cacheManager, {
			cwd: h.cwd,
			sessionId: h.runtime.telemetrySessionId,
		})
			.map((section) => section.text)
			.join("\n");
		expect(reminder).toContain("b.test.ts");
		expect(reminder).not.toContain("a.test.ts");
		expect(held()).toEqual(before);

		const view = await turnEnd();
		expect(view.text).toContain("still hold the commit: b.test.ts.");
		expect(view.text).toContain(NOTE);
		expect(view.text).not.toContain("failure text of a.test.ts");
		expect((await commit())?.block).toBe(true);
	});

	it("releases the hold of a moved test", async () => {
		const [file, other] = hold("a.test.ts", "b.test.ts");
		fs.renameSync(file as string, h.pathOf("moved.test.ts"));

		await turnEnd();
		expect(held()?.testFailureFiles).toEqual([other]);
	});

	it("still holds a file that is back before the turn end", async () => {
		const [file] = hold("a.test.ts");
		fs.rmSync(file as string);
		expect((await commit())?.block).toBeFalsy();
		h.write("a.test.ts", "test();\n");

		expect((await turnEnd()).text).not.toContain(NOTE);
		expect((await commit())?.block).toBe(true);
	});

	it("releases and tells a hold an earlier session left", async () => {
		const [file] = hold("a.test.ts");
		fs.rmSync(file as string);
		h.runtime.resetForSession();
		h.runtime.setTelemetryIdentity({ sessionId: "a-later-session" });
		const before = held();

		// A second session's commit leaves the record as it was.
		expect((await commit())?.block).toBeFalsy();
		expect(held()).toEqual(before);

		expect((await turnEnd()).text).toContain(NOTE);
		expect(held()?.testFailures).toBeFalsy();
	});

	it.each([
		["without --lens-guard", { flags: {} }],
		[
			"in a secondary session",
			{ sessionScope: beginScope({ role: "secondary" }) },
		],
	])("leaves the record alone %s", async (_name, options) => {
		const [file] = hold("a.test.ts");
		fs.rmSync(file as string);
		const view = await turnEnd(options);

		expect(view.text).not.toContain(NOTE);
		expect(held()?.testFailureFiles).toEqual([file]);
	});

	it("keeps the release for the next turn when the cap cuts the sentence", async () => {
		const [file] = hold("a.test.ts");
		fs.rmSync(file as string);
		h.edit("src.ts", "export const a = 1;\n");
		h.blocker("src.ts", "x".repeat(40_000));

		expect((await turnEnd()).text).not.toContain(NOTE);
		expect(held()?.testFailureFiles).toEqual([file]);
		expect(held()?.content).not.toContain("failure text of a.test.ts");

		h.runtime.blockers.clearInlineBlockers(h.pathOf("src.ts"));
		h.runtime.beginTurn();
		expect((await turnEnd()).text).toContain(NOTE);
		expect(held()?.testFailures).toBeFalsy();
	});

	it("explains the release even when long names overrun the cap", async () => {
		const dir = `${"d".repeat(100)}/${"e".repeat(100)}`;
		const files = hold(
			...[1, 2, 3, 4, 5].map((n) => `${dir}/${"f".repeat(100)}${n}.test.ts`),
		);
		for (const file of files) fs.rmSync(file);

		const { text } = await turnEnd();
		expect(text).toContain("(truncated");
		expect(text).toContain(NOTE);
		expect(held()?.testFailures).toBeFalsy();
	});

	it("keeps the hold of a file put back before the message is out", () => {
		const [back, gone] = hold("a.test.ts", "b.test.ts");
		fs.rmSync(back as string);
		fs.rmSync(gone as string);
		const release = releaseDeletedTestHolds(h.runtime, h.cacheManager, h.cwd);
		h.write("a.test.ts", "test();\n");

		release?.onDelivered?.();
		expect(held()?.testFailureFiles).toEqual([back]);

		// With every file back, an empty list must not read as "all passed".
		h.write("b.test.ts", "test();\n");
		release?.onDelivered?.();
		expect(held()?.testFailureFiles).toEqual([back]);
	});

	// Recurrence: #6758 moved the hold settle into `deliver`; a turn end whose
	// session was replaced before the settle must not end the hold.
	it("keeps the hold when the session is replaced during the turn end", async () => {
		const [file] = hold("a.test.ts");
		fs.rmSync(file as string);
		h.runtime.beginTurn();
		// The late-answer drain awaits the LSP before the turn end settles.
		const aux = h.edit("aux.ts", "export const aux = 1;\n");
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(aux, past, past);
		markPendingAuxiliaryCoverage(aux, ["opengrep"], Date.now() - 2000);
		const drain = vi.fn(async () => {
			h.runtime.resetForSession();
			return new Map();
		});
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: drain as never,
		});

		await turnEnd();
		expect(drain).toHaveBeenCalled();
		expect(held()?.testFailureFiles).toEqual([file]);
		resetPendingAuxiliaryCoverage();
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
		expect((await turnEnd()).text).toContain(NOTE);
	});

	it("releases a file whose folder became a file", () => {
		hold("dir/a.test.ts");
		fs.rmSync(h.pathOf("dir"), { recursive: true });
		fs.writeFileSync(h.pathOf("dir"), "");

		expect(
			releaseDeletedTestHolds(h.runtime, h.cacheManager, h.cwd)?.part,
		).toContain("a.test.ts");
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
