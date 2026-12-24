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
import {
	BLOCKER_LEDGER_CELL,
	lateAnswerBlockers,
	openBlockerReminder,
} from "../../clients/open-blockers.js";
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
} from "../../clients/transcript-delivery.js";
import { setupTestEnvironment } from "./test-utils.js";

const SESSION = "s1";
let env: ReturnType<typeof setupTestEnvironment>;
let runtime: RuntimeCoordinator;
let session: SessionManager;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-5905-open-");
	runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: SESSION });
	session = SessionManager.inMemory(env.tmpDir);
});
afterEach(() => env.cleanup());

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
const owed = () =>
	openBlockerReminder({ runtime, ...reader(), signal: undefined });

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
});

describe("#5905: the late answers' entry", () => {
	it("tells the blockers they added, so the next prompt does not", async () => {
		// RECURRENCE GUARDED: the blocker ledger does not say which entry told a
		// blocker. Without the list the user saw it twice in a row.
		const toldBy = lateAnswerBlockers(runtime, reader());
		raise("late.ts", "late error");
		expect((await owed())?.content).toContain("late.ts");
		commit(lateFindingsMessage("late.ts: late error", toldBy()));
		expect(await owed()).toBeUndefined();
	});

	it("does not tell a file whose earlier blocker the agent never saw", async () => {
		// The late text names the new rows alone; the earlier ones are still owed.
		raise("both.ts", "early error");
		const toldBy = lateAnswerBlockers(runtime, reader());
		raise("both.ts", "early error\nlate error");
		commit(lateFindingsMessage("both.ts: late error", toldBy()));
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
			commit(findingMessage({ deliveryId: id, ...reminder }, false));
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
				{ deliveryId: "d", content: "", blockers: first?.blockers },
				false,
			),
		);
		expect(await owed()).toBeUndefined();
		raise("a.ts", "second");
		expect((await owed())?.content).toContain("second");
	});
});
