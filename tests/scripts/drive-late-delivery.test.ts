import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	type CodeQualityWarningsReport,
	formatCodeQualityWarningsAdvisory,
} from "../../clients/code-quality-warnings.js";
import {
	EXIT,
	exitCodeOf,
	LAYERS,
	rateOf,
	tally,
} from "../../scripts/lib/local-nightly.mjs";
import {
	descendants,
	driveLateDelivery,
	GATE_BLOCK,
	judgeLateDelivery,
	type LateMessage,
	type LateRecord,
	readChildResult,
	thawAfter,
} from "../../scripts/lib/drive-late-delivery.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const WANTED = "is not assignable";
const finding: LateMessage = {
	role: "custom",
	customType: "pilens:finding",
	text: `bad.py:2:14 ${WANTED}`,
};
// The first load of the built product takes seconds on a busy runner; no test
// should pay for it inside its own time limit.
beforeAll(async () => {
	for (const name of [
		"dispatch/auxiliary-lsp",
		"dispatch/runners/index",
		"transcript-delivery",
	]) {
		const built = path.join(ROOT, "dist", "clients", `${name}.js`);
		if (fs.existsSync(built)) await import(pathToFileURL(built).href);
	}
}, 60_000);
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
		{ wanted: WANTED, file: "bad.py" },
	);
}

// Recurrence (#6475 R4): the budget layer called the late-answer collector
// itself, so a turn end or commit gate that lost the answer stayed green.
describe("judgeLateDelivery", () => {
	it("passes a finding told once by the turn end", () => {
		expect(judge({ messages: [edit, write, finding] }).state).toBe("pass");
	});

	// Recurrence (#6475): the frozen attempt edits with the `edit` tool.
	it("names an answer in the edit result as inline", () => {
		const answered = { ...finding, role: "toolResult", tool: "edit" };
		expect(judge({ messages: [edit, answered] }).state).toBe("inline");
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
	// blocker, or a demoted error (D3) was excused the gate.
	it("holds the gate for an error, and for a warning only when told as a blocker", () => {
		const through = (message: LateMessage, severity?: "warning") =>
			judgeLateDelivery(
				{ messages: [edit, write, message], gate: "[main 1a2b] wip" },
				{ wanted: WANTED, file: "bad.py", severity },
			).state;
		expect(through(finding)).toBe("fail");
		expect(through(finding, "warning")).toBe("pass");
		expect(through({ ...finding, blocking: true }, "warning")).toBe("fail");
	});

	// The owner's sentence (`unknownNewnessLine`, fix/6636), in both forms.
	const unknownLine = (n: number, listsOthers: boolean) =>
		"pi-lens cannot tell whether " +
		n +
		(listsOthers ? " more" : "") +
		(n === 1 ? " note is" : " notes are") +
		" new; not listed.";
	const count = (listsOthers: boolean, text = ""): LateMessage => ({
		...finding,
		text: "bad.py:\n" + text + unknownLine(2, listsOthers),
	});
	const warned = (message: LateMessage, newFile: boolean) =>
		judgeLateDelivery(
			{ messages: [edit, write, message], turnEndWaited: true },
			{
				wanted: WANTED,
				file: "bad.py",
				severity: "warning",
				newFile,
				unknownLine,
			},
		);

	// Recurrence (#6475): a held-back warning announced by count read as lost.
	it.each([true, false])(
		"passes a warning counted on a file pi-lens cannot call new (more: %s)",
		(listsOthers) => {
			expect(warned(count(listsOthers), false).state).toBe("pass");
		},
	);

	it("fails a count where the file is new, and one that says clean", () => {
		expect(warned(count(false), true).faults.join()).toContain("new");
		expect(
			warned(count(false, "✓ Python clean · 9ms\n"), false).faults.join(),
		).toContain("said clean");
	});

	// Recurrence it prevents: any message that names the file read as the
	// announcement, so a lost warning passed.
	it("loses a warning when a message names the file but counts no notes", () => {
		const message = { ...finding, text: "bad.py: 2 notes" };
		expect(warned(message, false).faults.join()).toContain("lost");
	});

	const summary = (rule: string) => {
		const report: CodeQualityWarningsReport = {
			generatedAt: "",
			scope: "turn_delta",
			sessionId: "s",
			turnIndex: 1,
			deltaOnly: true,
			files: [],
			summary: {
				warnings: 1,
				files: 1,
				topRules: [{ rule: `Lua Diagnostics.:${rule}`, count: 1 }],
			},
		};
		return formatCodeQualityWarningsAdvisory(report, ROOT) ?? "";
	};
	// Recurrence (#6475, lua): the write named the syntax error beside it, the
	// turn end counted the warning under its rule, and the judge called it lost.
	it.each([
		["the rule", "undefined-global", "warning", "pass"],
		["another rule", "global", "warning", "fail"],
		["an error's rule", "undefined-global", "error", "fail"],
	] as const)(
		"reads a turn-end summary that counts %s",
		(_n, code, severity, state) => {
			const message: LateMessage = {
				...finding,
				text: summary("undefined-global"),
			};
			expect(
				judgeLateDelivery(
					{ messages: [edit, write, message], turnEndWaited: true },
					{ wanted: WANTED, file: "bad.py", severity, code, unknownLine },
				).state,
			).toBe(state);
		},
	);

	it("does not count an error", () => {
		expect(
			judgeLateDelivery(
				{ messages: [edit, write, count(false)] },
				{ wanted: WANTED, file: "bad.py", newFile: false, unknownLine },
			).faults.join(),
		).toContain("lost");
	});

	const asked = (text: string): LateMessage => ({
		role: "toolResult",
		tool: "lens_diagnostics",
		text,
	});
	const judgeHint = (messages: LateMessage[]) =>
		judgeLateDelivery(
			{ messages },
			{ wanted: WANTED, file: "bad.py", severity: "hint" },
		);
	const clean = { ...write, text: "✓ Shell clean · 9ms" };

	// Recurrence (#6475, shell and typos): a hint is never sent inline by
	// design, and the judge called every such row lost and falsely clean.
	it("owes a hint nothing inline when the agent finds it by asking", () => {
		const answer = asked(`bad.py\n  L2: ${WANTED}`);
		expect(judgeHint([edit, clean, answer]).state).toBe("pass");
		// The asked answer is not a second telling.
		expect(judgeHint([edit, clean, finding, answer]).state).toBe("pass");
	});

	// Recurrence (#6475 r2): a hint row passed having seen nothing, so a dead
	// or mute server read green.
	it.each([
		["no answer", [], "lens_diagnostics gave no answer"],
		[
			"an answer without it",
			[asked("No hint issues. bad.py\nSession cache only.")],
			"does not hold the finding: No hint issues. bad.py",
		],
		[
			"an answer for another file",
			[asked(`other.py ${WANTED}`)],
			"does not hold the finding",
		],
	])("fails a hint with %s", (_name, answer, fault) => {
		const verdict = judgeHint([edit, clean, ...answer]);
		expect(verdict.state).toBe("fail");
		expect(verdict.detail).toContain(fault);
	});

	// Recurrence (#6730 review): the model's own words, a command's output or
	// another file's finding would count as pi-lens telling the agent.
	it.each([
		["the model's own words", { ...finding, role: "assistant" }],
		["a command's output", { ...finding, role: "toolResult", tool: "bash" }],
		["another file's finding", { ...finding, text: `ok.py:2 ${WANTED}` }],
	])("does not count %s as telling", (_name, message) => {
		expect(judge({ messages: [edit, write, message] }).faults.join()).toContain(
			"lost",
		);
	});

	// Recurrence (#6730 review): the natural attempt's inline state became the
	// row's, so the late delivery the frozen one saw was never judged.
	it.each([
		["pass", [edit, write, finding], "pass"],
		["fail", [edit, write], "fail"],
	])(
		"takes the frozen attempt's %s when the natural one is inline",
		async (_name, frozen, state) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-late-test-"));
			tmpDirs.push(dir);
			const result = await driveLateDelivery({
				repoRoot: ROOT,
				dirtyText: "x",
				cleanText: "y",
				wanted: WANTED,
				freeze: true,
				run: async (input) => ({
					messages:
						(input as { mode: string }).mode === "natural"
							? [edit, { ...write, text: `bad.py ${WANTED}` }]
							: frozen,
					gate: GATE_BLOCK,
				}),
				prepare: () => ({ workspace: dir, file: path.join(dir, "bad.py") }),
			});
			expect(result.state).toBe(state);
			expect(result.attempts.map((a) => a.mode)).toEqual(["natural", "frozen"]);
		},
	);

	// Recurrence (#6730 review): a prompt that threw left servers stopped.
	it("resumes the stopped processes when the work throws", async () => {
		const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
		await expect(
			thawAfter(async (frozen) => {
				frozen.push(4242);
				throw new Error("prompt failed");
			}),
		).rejects.toThrow("prompt failed");
		expect(kill.mock.calls).toEqual([[4242, "SIGCONT"]]);
		kill.mockRestore();
	});

	// Recurrence (#6475): the natural attempt wrote the dirty bytes first, so
	// the agent's write changed nothing.
	it("starts the natural attempt with no file, and passes the row's flags", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-late-test-"));
		tmpDirs.push(dir);
		const file = path.join(dir, "bad.py");
		fs.writeFileSync(file, "seed");
		const seen: unknown[] = [];
		await driveLateDelivery({
			repoRoot: ROOT,
			dirtyText: "x",
			wanted: WANTED,
			flags: ["lens-fallow"],
			severity: "hint",
			freeze: false,
			run: async (input) => {
				const { flags, severity } = input as {
					flags: string[];
					severity: string;
				};
				seen.push([fs.existsSync(file), flags, severity]);
				return { messages: [edit, write, finding], gate: GATE_BLOCK };
			},
			prepare: () => ({ workspace: dir, file }),
		});
		expect(seen).toEqual([[false, ["lens-fallow"], "hint"]]);
	});

	// Recurrence (#6475): zizmor's error was expected to hold the commit gate
	// in a project without its own config, where pi-lens only advises.
	it.each([
		["zizmor", undefined, "pass"],
		["zizmor", "zizmor.yml", "fail"],
		["ast-grep", undefined, "fail"],
		[undefined, undefined, "fail"],
	])(
		"expects the gate of a late %s error (config: %s) as production would",
		async (auxiliaryServerId, config, state) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-late-test-"));
			tmpDirs.push(dir);
			if (config) fs.writeFileSync(path.join(dir, config), "rules: {}\n");
			const result = await driveLateDelivery({
				repoRoot: ROOT,
				dirtyText: "x",
				wanted: WANTED,
				auxiliaryServerId,
				run: async () => ({
					messages: [edit, write, finding],
					gate: "[main 1a2b] wip",
				}),
				prepare: () => ({ workspace: dir, file: path.join(dir, "bad.py") }),
			});
			expect(result.state).toBe(state);
		},
	);

	// Recurrence (#6745): a late error on an importer of the edited file reached
	// nobody. The row must judge the importer, and only when it really was late.
	it.each([
		["told late", { file: "app.go", waited: true }, "pass"],
		["answered in time", { file: "app.go", waited: false }, "fail"],
		["named on the edited file", { file: "lib.go", waited: true }, "fail"],
	])(
		"judges a dependent's error by the importer: %s",
		async (_name, { file, waited }, state) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-late-test-"));
			tmpDirs.push(dir);
			const seen: unknown[] = [];
			const result = await driveLateDelivery({
				repoRoot: ROOT,
				dirtyText: "x",
				cleanText: "y",
				wanted: WANTED,
				dependent: "app/app.go",
				freeze: true,
				run: async (input) => {
					const { mode, dependent } = input as Record<string, unknown>;
					seen.push([mode, dependent]);
					return {
						messages: [edit, write, { ...finding, text: file + ": " + WANTED }],
						gate: GATE_BLOCK,
						turnEndWaited: waited,
					};
				},
				prepare: () => ({ workspace: dir, file: path.join(dir, "lib.go") }),
			});
			expect(result.state).toBe(state);
			expect(seen).toEqual([["frozen", "app/app.go"]]);
		},
	);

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

	// Recurrence: the record was printed and the child then threw or hung, and
	// the row still read as a pass.
	it("fails a child that did not end well after its record", () => {
		const record = { messages: [edit, write, finding], gate: GATE_BLOCK };
		const out = `noise\nLATE_DELIVERY_RESULT ${JSON.stringify(record)}\n`;
		expect(judge(readChildResult(null, out, "")).state).toBe("pass");
		for (const error of [{ code: 1 }, { signal: "SIGTERM" }]) {
			const judged = judge(readChildResult(error, out, "boom"));
			expect(judged.state).toBe("fail");
			expect(judged.detail).toContain("failed after the result");
			expect(judged.detail).toContain("boom");
		}
		expect(readChildResult({ code: 1 }, "", "boom").failure).toBe(
			"no result line (1) boom",
		);
	});

	// Recurrence: a server that ended during the walk threw out of the watchdog
	// before it had killed the stopped ones.
	it("finds no children for a process that has ended", () => {
		// Above the kernel's highest pid, so no process has it.
		expect(descendants(2 ** 22 + 1)).toEqual([]);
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
