import { describe, expect, it } from "vitest";
import {
	classifyAutofixRow,
	settleRow,
} from "../../scripts/lib/smoke-format-events.mjs";

const fix = (attempted: string[], after: string, fixedCount = 1) => ({
	before: "a",
	after,
	result: { attemptedTools: attempted, fixedCount },
});

describe("format and autofix verdicts (#6475)", () => {
	// Recurrence: 24 of 37 format rows skipped and the job stayed green.
	it("fails a skip that nothing declares", () => {
		const skip = { status: "skip", detail: "tool not installed" };
		expect(settleRow("toml", "format", skip, { skips: {} }).state).toBe("fail");
		expect(
			settleRow("toml", "format", skip, { skips: { toml: "no taplo" } }).state,
		).toBe("skip");
	});

	// Recurrence: a known wrong answer must red once the product is right.
	it("reds a known defect that now passes", () => {
		const known = { "x/format": { issue: 1, got: "clean" } };
		const row = settleRow(
			"x",
			"format",
			{ status: "pass", detail: "ok" },
			{ known },
		);
		expect(row.state).toBe("fail");
	});

	// Recurrence: an autofix row that applied nothing, or the wrong bytes.
	it.each([
		["not selected", fix([], "b"), {}, "skip"],
		["nothing applied", fix(["t"], "a", 0), {}, "fail"],
		["wrong bytes", fix(["t"], "b"), { expected: "c" }, "fail"],
		["unchanged but expected", fix(["t"], "a", 0), { expected: "a" }, "fail"],
		["applied", fix(["t"], "b"), {}, "pass"],
	])("%s", (_name, row, fx, status) => {
		expect(classifyAutofixRow(row, { tool: "t", ...fx }).status).toBe(status);
	});
});
