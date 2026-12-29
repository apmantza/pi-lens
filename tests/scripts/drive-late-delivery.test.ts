import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	EXIT,
	exitCodeOf,
	LAYERS,
	rateOf,
	tally,
} from "../../scripts/lib/local-nightly.mjs";
import {
	driveLateDelivery,
	GATE_BLOCK,
	judgeLateDelivery,
	type LateMessage,
	type LateRecord,
} from "../../scripts/lib/drive-late-delivery.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const WANTED = "is not assignable";
const finding: LateMessage = {
	role: "custom",
	customType: "pilens:finding",
	text: `bad.py:2:14 ${WANTED}`,
};
const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0))
		fs.rmSync(dir, { recursive: true, force: true });
});
const edit: LateMessage = { role: "user", text: "edit" };
const write: LateMessage = { role: "toolResult", tool: "write", text: "ok" };

function judge(record: Partial<LateRecord> & { messages: LateMessage[] }) {
	return judgeLateDelivery(
		{ gate: GATE_BLOCK, turnEndWaited: true, ...record },
		{ wanted: WANTED, file: "bad.py", gateExpected: true },
	);
}

// Recurrence (#6475 R4): the budget layer called the late-answer collector
// itself, so a turn end or commit gate that lost the answer stayed green.
describe("judgeLateDelivery", () => {
	it("passes a finding told once by the turn end", () => {
		expect(judge({ messages: [edit, write, finding] }).state).toBe("pass");
	});

	it("names an answer in the write result as inline, not a pass", () => {
		expect(
			judge({
				messages: [edit, { ...write, text: `bad.py:2:14 ${WANTED}` }],
			}).state,
		).toBe("inline");
	});

	it.each([
		["a lost finding", { messages: [edit, write] }, "lost"],
		["a repeat", { messages: [edit, write, finding, finding] }, "told 2 times"],
		[
			"a clean line before arrival",
			{
				messages: [edit, { ...write, text: "✓ Python clean · 9ms" }, finding],
			},
			"said clean",
		],
		[
			"a settle delivery the turn end never waited for",
			{
				messages: [
					edit,
					write,
					{ ...finding, customType: "late-auxiliary-findings" },
				],
				turnEndWaited: false,
			},
			"turn end did not read",
		],
		[
			"a commit let through",
			{ messages: [edit, write, finding], gate: "[main 1a2b] wip" },
			"commit gate",
		],
	])("fails %s", (_name, record, fault) => {
		const verdict = judge(record);
		expect(verdict.state).toBe("fail");
		expect(verdict.faults.join()).toContain(fault);
	});

	it("fails a finding from a surface it does not know", () => {
		const other = { ...finding, customType: "some-new-surface" };
		expect(judge({ messages: [edit, write, other] }).faults.join()).toContain(
			"unknown surface some-new-surface",
		);
	});

	// Recurrence: the gate was expected of a finding pi-lens never called a
	// blocker, or not expected of one it did.
	it("expects the commit gate only for a finding told as a blocker", () => {
		const through = (message: LateMessage) =>
			judgeLateDelivery(
				{ messages: [edit, write, message], gate: "[main 1a2b] wip" },
				{ wanted: WANTED, file: "bad.py" },
			).state;
		expect(through(finding)).toBe("pass");
		expect(through({ ...finding, blocking: true })).toBe("fail");
	});

	it("skips, never passes, an inline answer it cannot freeze", async () => {
		const run = async () => ({
			messages: [edit, { ...write, text: `bad.py:2:14 ${WANTED}` }],
		});
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-late-test-"));
		tmpDirs.push(dir);
		const file = path.join(dir, "bad.py");
		const result = await driveLateDelivery({
			repoRoot: ROOT,
			dirtyText: "x",
			cleanText: "y",
			wanted: WANTED,
			freeze: false,
			run,
			prepare: () => ({ workspace: path.dirname(file), file }),
		});
		expect(result.state).toBe("skip");
		expect(result.detail).toContain("SIGSTOP");
	});

	it("names why a child printed no result", () => {
		expect(judge({ messages: [], failure: "timed out" }).detail).toBe(
			"timed out",
		);
	});

	it("does not count a warm-up's clean line", () => {
		const warm = { ...write, text: "✓ Python clean · 9ms" };
		expect(judge({ messages: [warm, edit, write, finding] }).state).toBe(
			"pass",
		);
	});
});

// Recurrence: a row state the local nightly does not know reads as a red, and
// one counted as a pass hides that late delivery was never seen.
describe("local nightly tally of an inline row", () => {
	it("counts inline as neither a pass, a red, nor a row that did not run", () => {
		const plan = { layers: { "lsp-late-delivery": ["python"] } };
		const rows = [{ lang: "python", runner: "pyright", state: "inline" }];
		const counted = tally(plan, [
			{
				"lsp-late-delivery": { exit: 0, tables: [{ title: "late", rows }] },
			},
		]);
		expect(counted.rows[0]).toMatchObject({ passed: 0, failed: 0, notRun: 0 });
		expect(rateOf(counted.rows[0])).toContain("1 inline");
		expect(exitCodeOf(counted)).toBe(EXIT.ok);
		expect(LAYERS).toContain("lsp-late-delivery");
	});
});
