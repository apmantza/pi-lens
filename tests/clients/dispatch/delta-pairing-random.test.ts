/**
 * #6636 r3: a seeded random oracle for delta pairing when repeated lines carry
 * the same finding from two tools (one line-keyed id, one stable id). A new
 * finding on a written line is never called old.
 */
import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import type {
	Diagnostic,
	ModifiedRange,
	RunnerGroup,
	RunnerResult,
} from "../../../clients/dispatch/types.js";
import { asRunner } from "../../support/runner-double.js";

type Tool = "A" | "B";
type Line = { id: number; text: string };
type State = "ok" | "silent" | "fail";

const TOKENS = [
	"clean",
	"clean",
	"ERR_A",
	"WARN_A",
	"UNUSED_A",
	"ERR_B",
	"WARN_B",
	"UNUSED_B",
] as const;

const FINDINGS: Record<
	string,
	{
		tool: Tool;
		rule: string;
		message: string;
		severity: Diagnostic["severity"];
		semantic: Diagnostic["semantic"];
	}[]
> = {
	ERR_A: [
		{
			tool: "A",
			rule: "err-a",
			message: "A error",
			severity: "error",
			semantic: "blocking",
		},
	],
	WARN_A: [
		{
			tool: "A",
			rule: "warn-a",
			message: "A warning",
			severity: "warning",
			semantic: "warning",
		},
	],
	UNUSED_A: [
		{
			tool: "A",
			rule: "no-unused-vars",
			message: "UNUSED_A is unused",
			severity: "warning",
			semantic: "warning",
		},
	],
	ERR_B: [
		{
			tool: "B",
			rule: "err-b",
			message: "B error",
			severity: "error",
			semantic: "blocking",
		},
	],
	WARN_B: [
		{
			tool: "B",
			rule: "warn-b",
			message: "B warning",
			severity: "warning",
			semantic: "warning",
		},
	],
	UNUSED_B: [
		{
			tool: "B",
			rule: "no-unused-vars",
			message: "UNUSED_B is unused",
			severity: "warning",
			semantic: "warning",
		},
	],
};

const findingKey = (f: {
	tool: string;
	rule: string;
	message: string;
}): string => `${f.tool}|${f.rule}|${f.message}`;
const rowKey = (d: {
	tool: string;
	rule?: string | undefined;
	message: string;
	line?: number | undefined;
}): string => `${d.tool}|${d.rule ?? ""}|${d.message}|${d.line ?? 0}`;

function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

function rowsFor(lines: readonly Line[], tool: Tool): Diagnostic[] {
	const rows: Diagnostic[] = [];
	lines.forEach((line, index) => {
		for (const f of FINDINGS[line.text] ?? []) {
			if (f.tool !== tool) continue;
			rows.push({
				id: tool === "A" ? `A:${f.rule}:${index + 1}` : `B:${f.rule}`,
				message: f.message,
				filePath: "test.ts",
				line: index + 1,
				column: 1,
				severity: f.severity,
				semantic: f.semantic,
				tool,
				rule: f.rule,
			});
		}
	});
	return rows;
}

type Counts = {
	seeds: number;
	edits: number;
	newBlockersCalledOld: number;
	newWarningsToldNowhere: number;
	newWarningsOnlyPanel: number;
	newBlockersMissing: number;
	newWrittenCalledOld: number;
	examples: string[];
};

async function runSeed(seed: number, counts: Counts): Promise<void> {
	const random = rng(seed);
	let nextId = 1;
	const initialCount = 12 + Math.floor(random() * 9);
	const lines: Line[] = Array.from({ length: initialCount }, () => ({
		id: nextId++,
		text: TOKENS[Math.floor(random() * TOKENS.length)] as string,
	}));
	const facts = new FactStore();
	const states: Record<Tool, State> = { A: "ok", B: "ok" };
	const registry = new RunnerRegistry();
	for (const tool of ["A", "B"] as const) {
		registry.register(
			asRunner({
				id: tool,
				appliesTo: ["jsts"],
				priority: 10,
				run: async (): Promise<RunnerResult> => {
					const state = states[tool];
					if (state === "silent")
						return { status: "succeeded", diagnostics: [], semantic: "none" };
					if (state === "fail")
						return {
							status: "failed",
							diagnostics: [],
							semantic: "warning",
							failureKind: "exception",
							failureMessage: "tool failed",
						};
					const diagnostics = rowsFor(lines, tool);
					return {
						status: "succeeded",
						diagnostics,
						semantic: diagnostics.some((d) => d.semantic === "blocking")
							? "blocking"
							: "warning",
					};
				},
			}),
		);
	}
	const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["A", "B"] }];
	const dispatch = async (ranges?: ModifiedRange[]) => {
		const ctx = createDispatchContext(
			"test.ts",
			"/project",
			{ getFlag: () => false },
			facts,
			undefined,
			ranges,
		);
		facts.setFileFact(
			ctx.filePath,
			"file.content",
			lines.map((l) => l.text).join("\n"),
		);
		return dispatchForFile(ctx, groups, registry);
	};
	// Establish the baseline, as a file's first write does.
	await dispatch([{ start: 1, end: lines.length }]);
	counts.seeds += 1;
	const editCount = 3 + Math.floor(random() * 4);
	for (let edit = 0; edit < editCount; edit += 1) {
		counts.edits += 1;
		const beforeText = new Map(lines.map((l) => [l.id, l.text]));
		const kind = Math.floor(random() * 5);
		const ranges: ModifiedRange[] = [];
		if (kind === 0 || kind === 1) {
			// Insert a new line, usually a copy of an existing text.
			const at = Math.floor(random() * (lines.length + 1));
			const text =
				kind === 0 && lines.length > 0
					? (lines[Math.floor(random() * lines.length)] as Line).text
					: (TOKENS[Math.floor(random() * TOKENS.length)] as string);
			lines.splice(at, 0, { id: nextId++, text });
			ranges.push({ start: at + 1, end: at + 1 });
		} else if (kind === 2) {
			// Delete a line.
			if (lines.length > 1) {
				const at = Math.floor(random() * lines.length);
				lines.splice(at, 1);
				const line = Math.min(at + 1, lines.length);
				ranges.push({ start: line, end: line });
			}
		} else if (kind === 3) {
			// Rewrite a line.
			const at = Math.floor(random() * lines.length);
			const text = TOKENS[Math.floor(random() * TOKENS.length)] as string;
			(lines[at] as Line).text = text;
			ranges.push({ start: at + 1, end: at + 1 });
		} else {
			// Move a line.
			const from = Math.floor(random() * lines.length);
			const moved = lines.splice(from, 1)[0] as Line;
			const to = Math.floor(random() * (lines.length + 1));
			lines.splice(to, 0, moved);
			ranges.push(
				{ start: Math.min(from, to) + 1, end: Math.min(from, to) + 1 },
				{ start: Math.max(from, to) + 1, end: Math.max(from, to) + 1 },
			);
		}
		const roll = () => {
			const r = random();
			return r < 0.8 ? "ok" : r < 0.9 ? "silent" : "fail";
		};
		states.A = roll();
		states.B = roll();
		const result = await dispatch(ranges);
		const told = new Set(result.diagnostics.map(rowKey));
		const heldNotes = new Set(
			(result as { heldBackNotes?: Diagnostic[] }).heldBackNotes?.map(rowKey) ??
				[],
		);
		const heldBlockers = new Set((result.heldBackBlockers ?? []).map(rowKey));
		const heldPromoted = new Set((result.heldBackPromoted ?? []).map(rowKey));
		const written = (line: number) =>
			ranges.length === 0 ||
			ranges.some((r) => line >= r.start && line <= r.end);
		for (const tool of ["A", "B"] as const) {
			if (states[tool] !== "ok") continue;
			for (const row of rowsFor(lines, tool)) {
				const line = lines[(row.line ?? 1) - 1] as Line;
				const was = beforeText.get(line.id);
				const beforeKeys = new Set(
					(was === undefined ? [] : (FINDINGS[was] ?? [])).map(findingKey),
				);
				const f = (FINDINGS[line.text] ?? []).find(
					(x) => x.tool === tool && x.rule === row.rule,
				) as (typeof FINDINGS)[string][number];
				const key = rowKey(row);
				const isNew = !beforeKeys.has(findingKey(f));
				if (!isNew) continue;
				const isBlocker =
					row.semantic === "blocking" || row.rule === "no-unused-vars";
				const isUnused = row.rule === "no-unused-vars";
				if (isBlocker) {
					const present =
						told.has(key) || heldBlockers.has(key) || heldPromoted.has(key);
					if (!present) {
						counts.newBlockersMissing += 1;
						if (counts.examples.length < 12)
							counts.examples.push(
								`seed ${seed} edit ${edit}: missing ${tool} ${row.rule} line ${row.line}`,
							);
					}
					if (!told.has(key)) {
						counts.newBlockersCalledOld += 1;
						if (counts.examples.length < 12)
							counts.examples.push(
								`seed ${seed} edit ${edit} kind ${kind}: blocker called old ${tool} ${row.rule} line ${row.line} text ${line.text} was ${was} written=${written(row.line ?? 1)}`,
							);
						if (written(row.line ?? 1)) counts.newWrittenCalledOld += 1;
					}
				} else if (!isUnused) {
					if (!told.has(key)) {
						if (heldNotes.has(key)) counts.newWarningsOnlyPanel += 1;
						else counts.newWarningsToldNowhere += 1;
						if (written(row.line ?? 1)) counts.newWrittenCalledOld += 1;
					}
				}
			}
		}
	}
}

describe("delta pairing random oracle (#6636 r3)", () => {
	it("never calls a new written-line finding old", async () => {
		const seeds = Number(process.env.PI_LENS_RANDOM_SEEDS ?? 24);
		const counts: Counts = {
			seeds: 0,
			edits: 0,
			newBlockersCalledOld: 0,
			newWarningsToldNowhere: 0,
			newWarningsOnlyPanel: 0,
			newBlockersMissing: 0,
			newWrittenCalledOld: 0,
			examples: [],
		};
		for (let seed = 1; seed <= seeds; seed += 1) await runSeed(seed, counts);
		if (process.env.PI_LENS_RANDOM_OUT) {
			fs.writeFileSync(
				process.env.PI_LENS_RANDOM_OUT,
				JSON.stringify(counts, null, 2),
			);
		}
		expect(counts.newBlockersMissing).toBe(0);
		expect(counts.newWrittenCalledOld).toBe(0);
		expect(counts.newWarningsToldNowhere).toBe(0);
		expect(counts.newWarningsOnlyPanel).toBe(0);
	});
});
