import { afterEach, describe, expect, it, vi } from "vitest";
import {
	classifyAutofixRow,
	classifyFormatEvent,
	classifyFormatRow,
	formatterAnswers,
	settleRow,
} from "../../scripts/lib/smoke-format-events.mjs";

const fix = (attempted: string[], after: string, fixedCount = 1) => ({
	before: "a",
	after,
	result: {
		attemptedTools: attempted,
		autofixTools: fixedCount ? attempted.map((tool) => `${tool}:1`) : [],
		fixedCount,
	},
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

	// Recurrence: a known defect that hides a different wrong answer, or stays
	// listed after the product is fixed.
	it("reads the detekt autofix defect by its exact answer", () => {
		const fx = { tool: "detekt", expected: "a\n" };
		const state = (after: string, fixed: number) => {
			const row = fix(["detekt"], after, fixed);
			row.before = "fun main() {\n    println(1)\n}";
			return settleRow(
				"kotlin-detekt",
				"autofix",
				classifyAutofixRow(row, fx),
				{
					answers: true,
				},
			).state;
		};
		expect(state("fun main() {\n    println(1)\n}", 0)).toBe("known-defect");
		expect(state("b", 0)).toBe("fail");
		expect(state("a\n", 1)).toBe("fail");
	});

	// Recurrence: the detekt row read "known defect" with no detekt installed,
	// and excluded or preserved rows passed with a tool that only exits 127.
	it.each([
		["a known defect", "kotlin-detekt", "autofix", false, "fail"],
		["a known defect", "kotlin-detekt", "autofix", true, "known-defect"],
		["an idle pass", "lua", "format-excluded", false, "fail"],
		["an idle pass", "lua", "format-excluded", true, "pass"],
		["a pass by work", "lua", "format", false, "pass"],
	])(
		"%s of %s/%s with answers=%s reads %s",
		(kind, row, layer, answers, state) => {
			const known = {
				status: "fail",
				detail:
					'detekt attempted but applied no fix, or not the expected one: the file is not the expected one: "fun main() {\\n    println(1)\\n}"',
			};
			const verdict =
				kind === "a known defect"
					? known
					: { status: "pass", detail: "ok", idle: kind === "an idle pass" };
			const options = { skips: {}, answers };
			expect(settleRow(row, layer as "format", verdict, options).state).toBe(
				state,
			);
		},
	);

	// Recurrence: a tool that cannot run "answered" because the control was not
	// looked at.
	it.each([
		["rewrote", { success: true, changed: true }, true],
		["left", { success: true, changed: false }, false],
		["failed", { success: false, changed: true }, false],
		["not selected", undefined, false],
	])("a control that %s answers %s", async (_name, result, answered) => {
		const service = {
			recordRead: () => {},
			formatFile: async () => ({
				formatters: result ? [{ name: "stylua", ...result }] : [],
			}),
		};
		const fixtures = [
			// A row that expects no rewrite is no control.
			{
				dir: "no-such-row",
				file: "x",
				formatter: "stylua",
				expect: "preserve",
			},
			{
				dir: "tests/fixtures/format-smoke/lua",
				file: "messy.lua",
				formatter: "stylua",
			},
		];
		expect(
			await formatterAnswers(process.cwd(), service, fixtures, "stylua"),
		).toBe(answered);
		expect(
			await formatterAnswers(process.cwd(), service, fixtures, "biome"),
		).toBe(false);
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

	// Recurrence: on `.kt` ktlint fixes the file beside detekt, and the detekt
	// row read that as detekt's own fix.
	it("fails a fix that another tool applied", () => {
		const row = fix(["t", "other"], "b");
		row.result.autofixTools = ["other:1"];
		expect(classifyAutofixRow(row, { tool: "t" }).status).toBe("fail");
	});

	// Recurrence: an excluded or clean file rewritten, or a broken config read
	// as a clean format.
	const said = (
		success: boolean,
		outcome = success ? "unchanged" : "failed",
	) => ({
		success,
		outcome,
	});
	it.each([
		["excluded", said(true), true, "pass"],
		["excluded", said(true), false, "fail"],
		["excluded", said(true, "skipped"), true, "fail"],
		["clean", said(true, "skipped"), true, "fail"],
		["clean", said(true), true, "pass"],
		["clean", said(false), true, "fail"],
		["broken", said(false), true, "pass"],
		["broken", said(false), false, "fail"],
		["broken", said(true), true, "fail"],
		["broken", said(true, "unavailable"), true, "skip"],
		["clean", undefined, true, "skip"],
	])("%s event: %j unchanged=%s reads %s", (event, target, same, status) => {
		const verdict = classifyFormatEvent(event, target, same);
		expect(verdict.status).toBe(status);
		// A pass here did no work: settleRow must ask whether the tool answers.
		expect(verdict.idle ?? false).toBe(status === "pass");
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
		const verdict = classifyFormatRow(target, fx);
		expect(verdict.status).toBe(status);
		expect(verdict.idle ?? false).toBe(status === "pass");
	});
});
