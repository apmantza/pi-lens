import { describe, expect, it } from "vitest";
import {
	GATE_BLOCK,
	judgeLateDelivery,
	type LateMessage,
	type LateRecord,
} from "../../scripts/lib/drive-late-delivery.mjs";

const WANTED = "is not assignable";
const finding: LateMessage = {
	role: "custom",
	customType: "pilens:finding",
	text: `bad.py:2:14 ${WANTED}`,
};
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
