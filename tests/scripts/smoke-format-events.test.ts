import { afterEach, describe, expect, it, vi } from "vitest";
import {
	classifyAutofixRow,
	classifyFormatRow,
	settleRow,
} from "../../scripts/lib/smoke-format-events.mjs";

const fix = (attempted: string[], after: string, fixedCount = 1) => ({
	before: "a",
	after,
	result: { attemptedTools: attempted, fixedCount },
});

describe("format and autofix verdicts (#6475)", () => {
	afterEach(() => vi.unstubAllEnvs());

	// Recurrence: 24 of 37 format rows skipped and the job stayed green.
	it("fails a skip that nothing declares", () => {
		const skip = { status: "skip", detail: "tool not installed" };
		expect(settleRow("toml", "format", skip, { skips: {} }).state).toBe("fail");
		expect(
			settleRow("toml", "format", skip, { skips: { toml: "no taplo" } }).state,
		).toBe("skip");
	});

	// Recurrence: a local-image excuse reaching GitHub's runner reads a missing
	// tool as green there.
	it.each([
		["true", "fail"],
		["", "skip"],
	])("with GITHUB_ACTIONS=%j a local skip reads %s", (value, state) => {
		vi.stubEnv("GITHUB_ACTIONS", value);
		const skip = { status: "skip", detail: "tool not installed" };
		expect(settleRow("powershell", "format", skip).state).toBe(state);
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

	// Recurrence: a no-evidence row that passes on a rewrite, or on a missing
	// binary, proves nothing about the agreement gate (#3005).
	it.each([
		[false, "project tool agreement could not be established", "pass"],
		[true, "project tool agreement could not be established", "fail"],
		[false, "Cannot spawn ruff", "fail"],
	])("decline row: changed=%s %s", (changed, error, status) => {
		const target = { changed, error, outcome: "unavailable", success: true };
		const fx = { formatter: "ruff", expect: "decline" };
		expect(classifyFormatRow(target, fx).status).toBe(status);
	});
});
