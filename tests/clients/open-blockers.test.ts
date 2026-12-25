/**
 * #5905: which open blockers the next prompt owes, against pi's own session
 * manager. `tests/index-5905-findings-in-transcript.test.ts` drives the whole
 * path; these cells hold the states a scripted session reaches rarely.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	BLOCKER_LEDGER_CELL,
	lateAnswerBlockers,
	openBlockerReminder,
} from "../../clients/open-blockers.js";
import {
	evaluateGitGuard,
	syncGitGuardRecord,
	writeGitGuardRecord,
} from "../../clients/git-guard.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	listSessionStores,
	scopeCell,
	type SessionStoreSpec,
} from "../../clients/session-scope.js";
import {
	type FindingMessage,
	findingMessage,
	lateFindingsMessage,
	readTranscript,
	renderFindingMessage,
} from "../../clients/transcript-delivery.js";
import { capTurnEndMessage } from "../../clients/turn-end/message-cap.js";
import { createTranscriptEntries } from "../../clients/turn-finding-entries.js";
import { setupTestEnvironment } from "./test-utils.js";

const SESSION = "s1";
let env: ReturnType<typeof setupTestEnvironment>;
let runtime: RuntimeCoordinator;
let session: SessionManager;

beforeEach(() => {
	resetDegradationLedger();
	env = setupTestEnvironment("pi-lens-5905-open-");
	runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: SESSION });
	session = SessionManager.inMemory(env.tmpDir);
});
afterEach(() => env.cleanup());

const droppedRows = () =>
	getDegradationSummary()
		.filter(({ kind }) => kind === "own-store-unreadable")
		.flatMap(({ latestReasons, count }) =>
			latestReasons.map(({ subject }) => ({ subject, count })),
		);
const raise = (name: string, summary: string): void => {
	const file = path.join(env.tmpDir, name);
	const bytes = "debugger;\n";
	fs.writeFileSync(file, bytes);
	runtime.blockers.recordInlineBlockers(
		file,
		summary,
		runtime.nextWriteIndex(),
		["eslint"],
		[1],
		{
			size: bytes.length,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		},
		[],
	);
};
const reader = () => ({
	cwd: env.tmpDir,
	sessionId: SESSION,
	scope: runtime.sessionScope,
	transcript: readTranscript(session),
});
const commit = ({
	customType,
	content,
	display,
	details,
}: FindingMessage): void => {
	session.appendCustomMessageEntry(customType, content, display, details);
};
const owed = (alreadyTold = "") =>
	openBlockerReminder({
		runtime,
		cacheManager: new CacheManager(false),
		...reader(),
		alreadyTold,
		signal: undefined,
	});

describe("#5905: the hand-off to the next session", () => {
	const store = listSessionStores().find(
		({ name }) => name === "open-blockers",
	) as SessionStoreSpec<unknown>;
	/** As `index.ts` does at a session start. */
	const holdLedger = (owner: RuntimeCoordinator) =>
		scopeCell(owner.sessionScope, BLOCKER_LEDGER_CELL, () => owner.blockers);
	const adopt = (payload: unknown) => {
		const next = new RuntimeCoordinator();
		next.setTelemetryIdentity({ sessionId: SESSION });
		holdLedger(next);
		const carry = store.restore(next.sessionScope, payload, {} as never);
		return {
			carry,
			held: next.blockers.getInlineBlockersSnapshot({ sessionId: undefined }),
		};
	};

	it("carries a blocker as a sidecar's JSON, and drops a damaged row alone", () => {
		// RECURRENCE GUARDED: the sidecar is a file on disk. A row with a wrong
		// field threw in the first sweep and took the whole hand-off with it.
		holdLedger(runtime);
		raise("a.ts", "an error");
		const rows = JSON.parse(
			JSON.stringify(store.snapshot(runtime.sessionScope)),
		) as Array<Record<string, unknown>>;
		expect(rows).toHaveLength(1);
		const damaged = [
			"filePath",
			"summary",
			"recordedAtMs",
			"recordedSize",
			"recordedHash",
			"diagnostics",
		].map((field) => ({ ...rows[0], [field]: null }));
		const { carry, held } = adopt([null, ...damaged, ...rows]);
		expect(carry).toEqual({ itemsIn: 8, itemsKept: 1 });
		expect(held.map(({ summary }) => summary)).toEqual(["an error"]);
		expect(adopt({ not: "a list" }).held).toEqual([]);
	});

	const oneRow = (): Record<string, unknown> => {
		holdLedger(runtime);
		raise("a.ts", "an error");
		const [row] = JSON.parse(
			JSON.stringify(store.snapshot(runtime.sessionScope)),
		) as Array<Record<string, unknown>>;
		return row as Record<string, unknown>;
	};

	it("drops a blocker with a damaged item in a list it reads, and says so once", () => {
		// RECURRENCE GUARDED: #6567 R2. `diagnostics: [null]` was restored and
		// then threw in every hook of the resumed session.
		const row = oneRow();
		const good = { filePath: "a.ts", message: "boom" };
		const damaged = [
			{ diagnostics: [null] },
			{ diagnostics: [good, { message: "no file" }] },
			{ diagnostics: [{ filePath: "a.ts" }] },
			{ sources: "eslint" },
			{ sources: [null] },
			{ lines: 3 },
			{ lines: ["3"] },
		].map((part) => ({ ...row, ...part }));
		const { carry, held } = adopt([...damaged, row]);
		expect(carry).toEqual({ itemsIn: 8, itemsKept: 1 });
		expect(held).toHaveLength(1);
		adopt(damaged);
		expect(droppedRows()).toEqual([
			expect.objectContaining({
				subject: "open-blockers hand-off",
				count: 1,
			}),
		]);
	});

	it("keeps the newest 64 blockers and says how many it left out", () => {
		// RECURRENCE GUARDED: #6567 R3. No test failed without the cap, and it
		// dropped blockers with no record.
		holdLedger(runtime);
		for (let index = 0; index < 66; index += 1)
			raise(`f${index}.ts`, `error ${index}`);
		const { carry, held } = adopt(store.snapshot(runtime.sessionScope));
		expect(carry).toEqual({ itemsIn: 66, itemsKept: 64 });
		expect(held).toHaveLength(64);
		expect(held[0]?.summary).toBe("error 2");
		expect(
			getDegradationSummary().find(
				({ kind }) => kind === "open-blockers-hand-off-capped",
			)?.latestReasons[0]?.reason,
		).toContain("… and 2 more");
	});

	it("a reminder after a cut hand-off says how many it does not hold", async () => {
		// #5905 A8: the agent took a list cut at 64 for the whole of it.
		holdLedger(runtime);
		for (let index = 0; index < 66; index += 1)
			raise(`f${index}.ts`, `error ${index}`);
		const line = "2 older blocker(s) were left out";
		expect((await owed())?.content).not.toContain(line);
		const payload = store.snapshot(runtime.sessionScope);
		runtime = new RuntimeCoordinator();
		runtime.setTelemetryIdentity({ sessionId: SESSION });
		holdLedger(runtime);
		expect(
			store.restore(runtime.sessionScope, payload, {} as never),
		).toMatchObject({ itemsKept: 64 });
		expect((await owed())?.content).toContain(line);
	});

	it("does not carry a stale or a policy-suppressed blocker", () => {
		// RECURRENCE GUARDED: #6567 R3. A restored row has neither mark, so the
		// next session would tell a blocker that no longer blocks as a live one.
		holdLedger(runtime);
		for (const name of ["stale.ts", "marked.ts", "live.ts"]) raise(name, name);
		runtime.blockers.markInlineBlockerStale(path.join(env.tmpDir, "stale.ts"));
		runtime.blockers.applyInlineBlockerPolicyVerdicts([
			path.join(env.tmpDir, "marked.ts"),
		]);
		const { held } = adopt(store.snapshot(runtime.sessionScope));
		expect(held.map(({ summary }) => summary)).toEqual(["live.ts"]);
	});
});

describe("#5905: a stored entry with a damaged row", () => {
	/** As a session file holds it: pi does not check an extension's details. */
	const store = (details: unknown): void => {
		session.appendCustomMessageEntry("pilens:finding", "told", false, details);
	};
	const theme = { fg: (_color: string, text: string) => text } as never;
	const drawn = (details: unknown): string =>
		renderFindingMessage(
			{ role: "custom", customType: "pilens:finding", details } as never,
			{ expanded: false } as never,
			theme,
		)
			?.render(80)
			.join("\n") ?? "";

	it.each([
		{ name: "null rows", blockers: [null], resolved: [null] },
		{
			name: "rows of another shape",
			blockers: [
				{ id: "x", errors: 1 },
				{ file: "no-id.ts", errors: 1 },
			],
			resolved: [1],
		},
		{ name: "no list at all", blockers: "a.ts", resolved: {} },
		{
			name: "a row with no error count",
			blockers: [{ file: "a.ts", id: "x" }],
			resolved: undefined,
		},
	])("$name cost the rows alone", ({ blockers, resolved }) => {
		// RECURRENCE GUARDED: #6567 R1. One null row threw at every turn end and
		// prompt of the session, and in the renderer.
		const good = { file: "ok.ts", id: "ok", errors: 2 };
		const details = {
			deliveryId: "d",
			blockers: Array.isArray(blockers) ? [...blockers, good] : blockers,
			resolved,
		};
		store(details);
		const view = readTranscript(session);
		expect(view.committed("d")).toBe(true);
		expect(view.visible("d")).toBe(true);
		expect(view.shownFindings("ok.ts")).toEqual(
			Array.isArray(blockers) ? [{ id: "ok", line: undefined }] : [],
		);
		expect(drawn(details)).toContain(
			Array.isArray(blockers) ? "2 errors in ok.ts" : "turn-end findings",
		);
		expect(droppedRows()).toEqual([
			expect.objectContaining({ subject: "pilens:finding entry", count: 1 }),
		]);
	});
});

describe("#5905 A7: the reminder names what the commit gate refuses for", () => {
	const inFile = (name: string) => path.join(env.tmpDir, name);
	const cacheManager = new CacheManager(false);
	/** The record a turn end leaves, by its own writer. */
	const hold = (extra: {
		blockerContent?: string;
		tests?: string;
		/** The turn-end message, when it differs from the gate's text. */
		content?: string;
	}): void => {
		runtime.projectRoot = env.tmpDir;
		writeGitGuardRecord(cacheManager, runtime, env.tmpDir, {
			content: extra.content ?? extra.blockerContent ?? "",
			blockerContent: extra.blockerContent,
			testFailureContent: extra.tests,
			testFailures: extra.tests !== undefined,
			hasBlockers: true,
			blockingFiles: [inFile("dependent.ts")],
			affectedFiles: [inFile("edited.ts"), inFile("dependent.ts")],
			sessionId: SESSION,
			projectSeqStart: 0,
			projectSeqEnd: 0,
			fileSeqByPath: {},
			fileContentHashes: {},
			consumed: false,
		});
	};
	beforeEach(() => {
		for (const name of ["edited.ts", "dependent.ts"])
			fs.writeFileSync(inFile(name), "export {};\n");
	});
	const cascade = "🔴 dependent.ts uses edited.ts:\n  line 3: missing export";
	const refused = () => evaluateGitGuard(runtime, cacheManager, env.tmpDir);

	it("a blocker in a file that uses the edited one, and a failed test, once each", async () => {
		// RECURRENCE GUARDED: the reminder read the inline blockers only, so a
		// compaction lost what the gate went on refusing for.
		hold({ blockerContent: cascade, tests: "FAIL edited.test.ts" });
		expect(refused().block).toBe(true);
		// What the same prompt tells as a test finding is not told twice in it.
		const beside = await owed("FAIL edited.test.ts");
		expect(beside?.content).not.toContain("FAIL edited.test.ts");
		const reminder = await owed();
		expect(reminder?.content).toContain("missing export");
		expect(reminder?.content).toContain("FAIL edited.test.ts");
		commit(
			findingMessage(
				{
					deliveries: [{ id: "d", source: "reminder" }],
					content: reminder?.content ?? "",
					sections: reminder?.sections,
				},
				false,
			),
		);
		expect(await owed()).toBeUndefined();
	});

	it("says nothing the gate no longer knows: another session's record, or changed bytes", async () => {
		hold({ blockerContent: cascade });
		const other = await openBlockerReminder({
			runtime,
			cacheManager,
			...reader(),
			sessionId: "s2",
			alreadyTold: "",
			signal: undefined,
		});
		expect(other).toBeUndefined();
		expect((await owed())?.content).toContain("missing export");
		fs.writeFileSync(inFile("dependent.ts"), "export const fixed = 1;\n");
		expect(await owed()).toBeUndefined();
	});

	it("as the gate does, it passes over a deleted file and keeps the blocker of the other", async () => {
		// RECURRENCE GUARDED: PR #6577 F3. The gate went on refusing for the file
		// that is left; a deleted file counted as changed silenced the reminder.
		hold({ blockerContent: cascade });
		fs.rmSync(inFile("edited.ts"));
		expect(refused().block).toBe(true);
		expect((await owed())?.content).toContain("missing export");
		fs.rmSync(inFile("dependent.ts"));
		expect(refused().block).toBe(false);
		expect(await owed()).toBeUndefined();
	});

	const entries = () =>
		createTranscriptEntries({
			runtime,
			cacheManager,
			testRunnerOwnerId: "none",
			isShown: () => false,
		});

	it("a prompt with a waiting turn-end message gets no reminder beside it", async () => {
		// RECURRENCE GUARDED: PR #6577 F3. The message names the open blockers, so
		// a reminder in the same entry tells each of them twice.
		raise("a.ts", "inline error");
		hold({ blockerContent: "🔴 a.ts:\n  inline error" });
		const entry = await entries().draftForPrompt(reader(), (work) =>
			work(undefined),
		);
		expect(entry?.details.deliveries.map(({ source }) => source)).toEqual([
			"turn-end",
		]);
		expect(entry?.content.split("inline error")).toHaveLength(2);
	});

	it("a paragraph told under another cap marker is not told again", async () => {
		// RECURRENCE GUARDED: PR #6577 F3. The turn-end message says how many
		// parts it holds back and the gate's record does not, so the cut paragraph
		// differs in its last line alone.
		const long = `${cascade}\n${"  more\n".repeat(40)}`;
		hold({
			blockerContent: capTurnEndMessage(long),
			content: capTurnEndMessage(long, 2),
		});
		const entry = entries().draft(reader());
		expect(entry?.content).toContain("2 held for the next turn");
		commit(entry as FindingMessage);
		expect(await owed()).toBeUndefined();
	});

	it("names an inline blocker once, not again from the record", async () => {
		raise("a.ts", "inline error");
		runtime.projectRoot = env.tmpDir;
		syncGitGuardRecord(runtime, cacheManager, env.tmpDir, inFile("a.ts"));
		expect(refused().block).toBe(true);
		expect((await owed())?.content.split("inline error")).toHaveLength(2);
	});
});

describe("#5905: the late answers' entry", () => {
	it("tells the blockers they added, so the next prompt does not", async () => {
		// RECURRENCE GUARDED: the blocker ledger does not say which entry told a
		// blocker. Without the list the user saw it twice in a row.
		const toldBy = lateAnswerBlockers(runtime, reader());
		raise("late.ts", "late error");
		expect((await owed())?.content).toContain("late.ts");
		commit(
			lateFindingsMessage("late.ts: late error", toldBy("late.ts: late error")),
		);
		expect(await owed()).toBeUndefined();
	});

	it("does not tell a file whose earlier blocker the agent never saw", async () => {
		// The late text names the new rows alone; the earlier ones are still owed.
		raise("both.ts", "early error");
		const toldBy = lateAnswerBlockers(runtime, reader());
		raise("both.ts", "early error\nlate error");
		commit(
			lateFindingsMessage("both.ts: late error", toldBy("both.ts: late error")),
		);
		expect((await owed())?.content).toContain("early error");
	});

	it("repeats the earlier blocker after a compaction drops its entry", async () => {
		// RECURRENCE GUARDED: #6567 CodeRabbit B (D1). A compaction that kept the
		// late entry and dropped the earlier one ended the reminder of the earlier
		// blocker: the late entry told the new id, and its text names the new rows.
		raise("both.ts", "early error");
		const reminder = await owed();
		expect(reminder?.content).toContain("early error");
		commit(
			findingMessage(
				{
					deliveries: [{ id: "early", source: "reminder" }],
					content: "",
					blockers: reminder?.blockers,
				},
				false,
			),
		);
		const toldBy = lateAnswerBlockers(runtime, reader());
		raise("both.ts", "early error\nlate error");
		commit(
			lateFindingsMessage("both.ts: late error", toldBy("both.ts: late error")),
		);
		session.appendCompaction("summary", session.getLeafId(), 100);
		expect((await owed())?.content).toContain("early error");
	});
});

describe("#5905: the reminder under the turn-end cap", () => {
	it("brings what the cap cut with the next prompt", async () => {
		// A cut blocker counted as told would never come back.
		for (const name of ["one.ts", "two.ts", "three.ts"])
			raise(name, "x".repeat(400));
		const tell = async (id: string): Promise<string[] | undefined> => {
			const reminder = await owed();
			if (!reminder) return undefined;
			commit(
				findingMessage(
					{ deliveries: [{ id, source: "reminder" }], ...reminder },
					false,
				),
			);
			return reminder.blockers.map(({ file }) => file);
		};
		expect(await tell("first")).toEqual(["one.ts", "two.ts"]);
		expect(await tell("second")).toEqual(["three.ts"]);
		expect(await tell("third")).toBeUndefined();
	});

	it("tells a blocker again when its text is another one", async () => {
		raise("a.ts", "first");
		const first = await owed();
		commit(
			findingMessage(
				{
					deliveries: [{ id: "d", source: "reminder" }],
					content: "",
					blockers: first?.blockers,
				},
				false,
			),
		);
		expect(await owed()).toBeUndefined();
		raise("a.ts", "second");
		expect((await owed())?.content).toContain("second");
	});
});
