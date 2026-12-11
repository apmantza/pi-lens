/**
 * #5920 fix 3: pi-better-edit reports the line range each edit item resolves to
 * (`range: { from, to }`, 1-based inclusive, in the read snapshot's lines),
 * computed in its `prepareArguments`. The read guard checks the newer read's
 * line hashes at exactly those lines, so an anchor edit stays admissible after
 * an outside write elsewhere in the file instead of dead-ending behind a stale
 * disk binding.
 *
 * Every case drives the production tool_call handler (`handleToolCall`) with
 * the extension's own wire shape, `{ file, edits: [{ anchor_from, anchor_to,
 * text, range }] }` (Rianico/pi-better-edit `src/payload-contract.ts`), against
 * a real `RuntimeCoordinator` and its real `ReadGuard`. Nothing here hands the
 * guard a hand-built range.
 */
import * as fs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { classifyMutatingTool } from "../../clients/mutating-tool.js";
import { captureReadContentBinding } from "../../clients/read-guard.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleToolCall } from "../../clients/runtime-tool-call.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { runHandlerExpectingNoThrow } from "../support/handler-verdict.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

beforeEach(async () => {
	resetDegradationLedger();
	await installLspServiceDouble({
		touchFile: vi.fn().mockResolvedValue(undefined),
		getWarmClientForFile: vi.fn().mockResolvedValue(undefined),
	});
});

const LINE_COUNT = 40;
const lineText = (n: number): string => `const line${n} = ${n};`;
const FILE_LINES = Array.from({ length: LINE_COUNT }, (_, i) =>
	lineText(i + 1),
);
/** The line an outside writer changes. Every range under test stays clear of it. */
const OUTSIDE_LINE = 30;

interface Fixture {
	runtime: RuntimeCoordinator;
	filePath: string;
	tmpDir: string;
	cleanup: () => void;
}

/**
 * The #5920 sequence: a disk-evidence read of the whole file mints a content
 * binding, an outside writer then changes one line, and the agent re-reads
 * `reread` (lines `[offset, offset + limit - 1]`) from the new bytes.
 */
function staleBindingFixture(
	name: string,
	reread: { offset: number; limit: number } | undefined,
	lines: readonly string[] = FILE_LINES,
): Fixture {
	const env = setupTestEnvironment(`pi-lens-5920-${name}-`);
	const filePath = createTempFile(
		env.tmpDir,
		"src/target.ts",
		`${lines.join("\n")}\n`,
	);
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = env.tmpDir;
	const limit = lines.length + 1;
	runtime.readGuard.recordRead({
		filePath,
		requestedOffset: 1,
		requestedLimit: limit,
		effectiveOffset: 1,
		effectiveLimit: limit,
		expandedByLsp: false,
		turnIndex: 0,
		writeIndex: 0,
		timestamp: Date.now(),
		contentBinding: captureReadContentBinding(filePath, 1, limit),
	});
	const outside = [...lines];
	outside[OUTSIDE_LINE - 1] = "const outside = 'changed by another writer';";
	fs.writeFileSync(filePath, `${outside.join("\n")}\n`);
	const later = new Date(Date.now() + 60_000);
	fs.utimesSync(filePath, later, later);
	if (reread)
		runtime.readGuard.recordRead({
			filePath,
			requestedOffset: reread.offset,
			requestedLimit: reread.limit,
			effectiveOffset: reread.offset,
			effectiveLimit: reread.limit,
			expandedByLsp: false,
			turnIndex: 1,
			writeIndex: 0,
			timestamp: Date.now() + 1,
		});
	return { runtime, filePath, tmpDir: env.tmpDir, cleanup: env.cleanup };
}

type WireItem = Record<string, unknown>;

/** One pi-better-edit edit item; `range` is spread in only when the case names it. */
function item(range?: unknown, anchors = ["aB3d", "aB3d"]): WireItem {
	return {
		anchor_from: anchors[0],
		anchor_to: anchors[1],
		text: "const replaced = true;",
		...(range === undefined ? {} : { range }),
	};
}

let callCounter = 0;

/** The tool_call pi delivers for pi-better-edit's `edit` after `prepareArguments`. */
async function betterEdit(
	fixture: Fixture,
	edits: WireItem[],
): Promise<{ block?: boolean; reason?: string } | undefined> {
	callCounter += 1;
	return (await runHandlerExpectingNoThrow(() =>
		handleToolCall({
			event: {
				toolName: "edit",
				toolCallId: `better-edit-${callCounter}`,
				input: { file: fixture.filePath, edits },
			},
			ctx: { cwd: fixture.tmpDir },
			lensEnabled: true,
			getFlag: (name: string) => name === "no-lsp" || name === "no-complexity",
			dbg: () => {},
			runtime: fixture.runtime,
			cacheManager: new CacheManager(false),
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
		} as Parameters<typeof handleToolCall>[0]),
	)) as { block?: boolean; reason?: string } | undefined;
}

async function nativeEdit(
	fixture: Fixture,
	input: Record<string, unknown>,
): Promise<{ block?: boolean; reason?: string } | undefined> {
	callCounter += 1;
	return (await runHandlerExpectingNoThrow(() =>
		handleToolCall({
			event: {
				toolName: "edit",
				toolCallId: `native-edit-${callCounter}`,
				input: { file: fixture.filePath, ...input },
			},
			ctx: { cwd: fixture.tmpDir },
			lensEnabled: true,
			getFlag: (name: string) => name === "no-lsp" || name === "no-complexity",
			dbg: () => {},
			runtime: fixture.runtime,
			cacheManager: new CacheManager(false),
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
		} as Parameters<typeof handleToolCall>[0]),
	)) as { block?: boolean; reason?: string } | undefined;
}

function malformedRows(): Array<{ subject: string; reason: string }> {
	return (
		getDegradationSummary()
			.find((group) => group.kind === "read-guard-edit-range-malformed")
			?.latestReasons.map((row) => ({ ...row })) ?? []
	);
}

describe("pi-better-edit resolved edit ranges (#5920)", () => {
	it("admits an anchor edit whose range a newer read delivered unchanged, past an outside write elsewhere", async () => {
		// Recurrence #5920: with no line information the guard could only clear
		// the stale disk binding by a whole-file re-read; this partial re-read
		// covers lines 1-20 and the outside write sits on line 30.
		const fixture = staleBindingFixture("admit", { offset: 1, limit: 20 });
		try {
			const result = await betterEdit(fixture, [item({ from: 5, to: 6 })]);
			expect(result?.block).toBeUndefined();
			expect(malformedRows()).toEqual([]);
		} finally {
			fixture.cleanup();
		}
	});

	it("still blocks the same edit when it names no range", async () => {
		// The control arm: the same sequence as above without the signal is
		// today's behaviour (a retryable "File modified since read").
		const fixture = staleBindingFixture("control", { offset: 1, limit: 20 });
		try {
			const result = await betterEdit(fixture, [item()]);
			expect(result?.block).toBe(true);
			expect(result?.reason).toContain("File modified since read");
		} finally {
			fixture.cleanup();
		}
	});

	it("blocks a range that covers the line the outside writer changed", async () => {
		const fixture = staleBindingFixture("changed-line", {
			offset: 1,
			limit: LINE_COUNT,
		});
		try {
			// The read ran after the outside write, so it holds the new line 30:
			// the hashes match disk and the edit may proceed.
			const fresh = await betterEdit(fixture, [
				item({ from: OUTSIDE_LINE, to: OUTSIDE_LINE }),
			]);
			expect(fresh?.block).toBeUndefined();
			// An outside write AFTER the re-read changes the lines the range names.
			const lines = fs.readFileSync(fixture.filePath, "utf8").split("\n");
			lines[OUTSIDE_LINE - 1] = "const outside = 'changed again';";
			fs.writeFileSync(fixture.filePath, lines.join("\n"));
			const later = new Date(Date.now() + 120_000);
			fs.utimesSync(fixture.filePath, later, later);
			const stale = await betterEdit(fixture, [
				item({ from: OUTSIDE_LINE, to: OUTSIDE_LINE }),
			]);
			expect(stale?.block).toBe(true);
		} finally {
			fixture.cleanup();
		}
	});

	it("blocks a range no newer read delivered", async () => {
		const fixture = staleBindingFixture("undelivered", {
			offset: 1,
			limit: 20,
		});
		try {
			const result = await betterEdit(fixture, [item({ from: 25, to: 26 })]);
			expect(result?.block).toBe(true);
		} finally {
			fixture.cleanup();
		}
	});

	it("judges every item of a batch, not the first", async () => {
		const fixture = staleBindingFixture("batch", { offset: 1, limit: 20 });
		try {
			const ok = await betterEdit(fixture, [
				item({ from: 2, to: 3 }),
				item({ from: 10, to: 12 }, ["cD4e", "eF5g"]),
			]);
			expect(ok?.block).toBeUndefined();
			const bad = await betterEdit(fixture, [
				item({ from: 2, to: 3 }),
				item({ from: 25, to: 26 }, ["cD4e", "eF5g"]),
			]);
			expect(bad?.block).toBe(true);
		} finally {
			fixture.cleanup();
		}
	});

	// Recurrence (#5920 review, CodeRabbit on #6070): a line of 2 ** 60 made the
	// guard's line walk throw `Invalid array length`, and the handler then
	// returned no block, so the edit passed unchecked.
	it.each([
		["both endpoints", 2 ** 60],
		["the end alone", 5],
	])(
		"blocks a native range whose %s is past the safe integers",
		async (_name, startLine) => {
			const range = { start: { line: startLine }, end: { line: 2 ** 60 } };
			for (const input of [
				{ oldRange: range },
				{ edits: [{ range, newText: "unsafe" }] },
			]) {
				const fixture = staleBindingFixture("native-unsafe-range", {
					offset: 1,
					limit: 20,
				});
				try {
					const result = await nativeEdit(fixture, input);
					expect(result?.block).toBe(true);
					expect(result?.reason).toContain("Native edit range is malformed");
				} finally {
					fixture.cleanup();
				}
			}
		},
	);

	it("does not let a valid native edit clear a call that also holds an unsafe range", async () => {
		const fixture = staleBindingFixture("native-edit-ranges", {
			offset: 1,
			limit: 20,
		});
		try {
			const result = await nativeEdit(fixture, {
				edits: [
					{ range: { start: { line: 5 }, end: { line: 6 } }, newText: "ok" },
					{
						range: { start: { line: 2 ** 60 }, end: { line: 2 ** 60 } },
						newText: "unsafe",
					},
				],
			});
			expect(result?.block).toBe(true);
			expect(result?.reason).toContain("edits[].range");
		} finally {
			fixture.cleanup();
		}
	});

	it("blocks native oldRange with missing or null endpoints without throwing", async () => {
		for (const oldRange of [
			{ start: {}, end: { line: 2 } },
			{ start: { line: 2 }, end: null },
		]) {
			const fixture = staleBindingFixture("native-missing-range", {
				offset: 1,
				limit: 20,
			});
			try {
				const result = await nativeEdit(fixture, { oldRange });
				expect(result?.block).toBe(true);
				expect(result?.reason).toContain("Native edit range is malformed");
			} finally {
				fixture.cleanup();
			}
		}
	});

	// Trust boundary: `range` is input from another extension. Anything that is
	// not exactly `{ from, to }` over 1 <= from <= to <= span cap is refused as
	// a signal, so it admits nothing: the call is judged as if it named no
	// range (the control case above), and one record per distinct refusal per
	// session says why.
	it.each([
		["string endpoints", { from: "5", to: "6" }, "bad-bounds"],
		["fractional from", { from: 5.5, to: 6 }, "bad-bounds"],
		["from below 1", { from: 0, to: 6 }, "bad-bounds"],
		["negative from", { from: -3, to: 6 }, "bad-bounds"],
		["from after to", { from: 6, to: 5 }, "bad-bounds"],
		["NaN endpoint", { from: Number.NaN, to: 6 }, "bad-bounds"],
		[
			"infinite endpoint",
			{ from: 5, to: Number.POSITIVE_INFINITY },
			"bad-bounds",
		],
		["span past the cap", { from: 1, to: 1_000_000 }, "span-too-wide"],
		// An endpoint above Number.MAX_SAFE_INTEGER is refused before the span
		// cap runs (#5920 r3): the span cap alone let `{from, to}` at 2 ** 60 by.
		["unsafe integer endpoint", { from: 5, to: 2 ** 60 }, "bad-bounds"],
		["missing to", { from: 5 }, "unexpected-keys"],
		["missing from", { to: 6 }, "unexpected-keys"],
		["misspelt key", { from: 5, too: 6 }, "unexpected-keys"],
		["extra key", { from: 5, to: 6, source: "model" }, "unexpected-keys"],
		["empty object", {}, "unexpected-keys"],
		["array form", [5, 6], "not-an-object"],
		["bare number", 5, "not-an-object"],
		["string", "5-6", "not-an-object"],
		["boolean", true, "not-an-object"],
	] as const)(
		"refuses a malformed range (%s) and records it once",
		async (_name, range, reason) => {
			const fixture = staleBindingFixture("malformed", {
				offset: 1,
				limit: 20,
			});
			try {
				const first = await betterEdit(fixture, [item(range)]);
				expect(first?.block).toBe(true);
				expect(first?.reason).toContain("File modified since read");
				await betterEdit(fixture, [item(range)]);
				expect(malformedRows().map((row) => row.subject)).toEqual([reason]);
			} finally {
				fixture.cleanup();
			}
		},
	);

	// Recurrence #5920 r3 (CodeRabbit, clients/mutating-tool.ts:765): `{from, to}`
	// at 2 ** 60 has span 1, so the span cap admitted it. The read guard's line
	// loop then never ends, because `lineNo += 1` does not advance past 2 ** 53,
	// and the synchronous hook blocks the host. These cases pin the refusal at
	// the adapter and never reach the guard: through `handleToolCall` the
	// pre-fix code hangs Vitest instead of failing.
	it.each([
		["from at 2 ** 60", { from: 2 ** 60, to: 2 ** 60 }],
		[
			"to at 2 ** 60, from at the last safe integer",
			{ from: Number.MAX_SAFE_INTEGER, to: 2 ** 60 },
		],
		["the first unsafe integer", { from: 2 ** 53, to: 2 ** 53 }],
	] as const)(
		"refuses an endpoint above the safe-integer range (%s) as bad-bounds and records it",
		(_name, range) => {
			const refused = classifyMutatingTool(
				{ toolName: "edit", input: { file: "/x/t.ts", edits: [item(range)] } },
				{ filePath: "/x/t.ts" },
			);
			const noRange = classifyMutatingTool(
				{ toolName: "edit", input: { file: "/x/t.ts", edits: [item()] } },
				{ filePath: "/x/t.ts" },
			);
			expect(refused).toEqual(noRange);
			expect(malformedRows()).toEqual([
				{
					subject: "bad-bounds",
					reason:
						"edits[0].range refused (bad-bounds); the call is judged as if it named no range",
				},
			]);
		},
	);

	it("admits the last safe integer as a single-line range, with no record", () => {
		// The boundary the fix must keep: Number.MAX_SAFE_INTEGER is the largest
		// endpoint the guard's `lineNo += 1` walk can still step past.
		const max = Number.MAX_SAFE_INTEGER;
		const result = classifyMutatingTool(
			{
				toolName: "edit",
				input: { file: "/x/t.ts", edits: [item({ from: max, to: max })] },
			},
			{ filePath: "/x/t.ts" },
		);
		expect(result?.editRanges).toEqual([[max, max]]);
		expect(result?.touchedLines).toEqual([max, max]);
		expect(malformedRows()).toEqual([]);
	});

	it("names the refusal and its item index, and keeps the first record only", async () => {
		// #5920 review r1 F2: the record read "refused ()". Its reason now carries the
		// refusal and the item index, but the dedupe key stays the reason, so a later
		// refusal of the same reason at another index adds no row.
		const fixture = staleBindingFixture("refusal-text", {
			offset: 1,
			limit: 20,
		});
		try {
			await betterEdit(fixture, [
				item({ from: 2, to: 3 }),
				item({ from: 9, to: 4 }, ["cD4e", "eF5g"]),
			]);
			expect(malformedRows()).toEqual([
				{
					subject: "bad-bounds",
					reason:
						"edits[1].range refused (bad-bounds); the call is judged as if it named no range",
				},
			]);
			await betterEdit(fixture, [item({ from: 9, to: 4 })]);
			expect(malformedRows()).toHaveLength(1);
		} finally {
			fixture.cleanup();
		}
	});

	it("claims no call with an empty edits list, and a path-less ask records nothing", () => {
		// Recurrence guard for combineRanges([]): Math.min() of nothing is
		// Infinity, so an empty batch must never reach it. The record is the
		// path-bearing read-guard ask's alone (`ctx.filePath`), like every adapter's
		// telemetry; the several path-less asks per tool_call stay silent.
		const empty = classifyMutatingTool(
			{ toolName: "edit", input: { file: "/x/t.ts", edits: [] } },
			{ filePath: "/x/t.ts" },
		);
		expect(empty?.source).toBeUndefined();
		expect(empty?.touchedLines).toBeUndefined();
		const malformed = {
			toolName: "edit",
			input: { file: "/x/t.ts", edits: [item({ from: 9, to: 4 })] },
		};
		classifyMutatingTool(malformed);
		expect(malformedRows()).toEqual([]);
		classifyMutatingTool(malformed, { filePath: "/x/t.ts" });
		expect(malformedRows()).toHaveLength(1);
	});

	it("refuses the whole call when one item of a batch is malformed", async () => {
		// A partial signal must not narrow the check to the items that carried it.
		const fixture = staleBindingFixture("partial-malformed", {
			offset: 1,
			limit: 20,
		});
		try {
			const result = await betterEdit(fixture, [
				item({ from: 2, to: 3 }),
				item({ from: 9, to: 4 }, ["cD4e", "eF5g"]),
			]);
			expect(result?.block).toBe(true);
			expect(malformedRows()).toHaveLength(1);
		} finally {
			fixture.cleanup();
		}
	});

	it.each([
		["a null range", [item({ from: 2, to: 3 }), item(null, ["cD4e", "eF5g"])]],
		[
			"an absent range",
			[item({ from: 2, to: 3 }), item(undefined, ["cD4e", "eF5g"])],
		],
		["all null", [item(null), item(null, ["cD4e", "eF5g"])]],
	] as const)(
		"treats %s as no signal for the whole call, with no record",
		async (_name, edits) => {
			// `null` and absent are the contract's "no signal" (a mixed-snapshot batch
			// and `dry_run` send null); a half-signalled batch must not admit on the
			// items that did carry one.
			const fixture = staleBindingFixture("no-signal", {
				offset: 1,
				limit: 20,
			});
			try {
				const result = await betterEdit(fixture, [...edits]);
				expect(result?.block).toBe(true);
				expect(result?.reason).toContain("File modified since read");
				expect(malformedRows()).toEqual([]);
			} finally {
				fixture.cleanup();
			}
		},
	);

	it("does not claim an edit input that is not pi-better-edit's shape", async () => {
		// Another tool's `edits[].range` must not be read as pi-better-edit's:
		// without an anchor pair on every item the adapter stays out of it.
		const otherTool = classifyMutatingTool(
			{
				toolName: "edit",
				toolCallId: "other-shape",
				input: {
					file: "/x/target.ts",
					edits: [
						{ oldText: "a", newText: "b", range: { from: 5, to: 6 } },
						{
							anchor_from: "aB3d",
							anchor_to: "aB3d",
							range: { from: 7, to: 7 },
						},
					],
				},
			},
			{ filePath: "/x/target.ts" },
		);
		expect(otherTool?.source).toBeUndefined();
		expect(otherTool?.editRanges).toBeUndefined();
		const fixture = staleBindingFixture("other-shape", {
			offset: 1,
			limit: 20,
		});
		try {
			// A non-string anchor is not the shape either: no claim, no record.
			for (const key of ["anchor_from", "anchor_to"]) {
				const result = await betterEdit(fixture, [
					{ ...item({ from: "x" }), [key]: 7 },
				]);
				expect(result?.block).toBe(true);
				expect(malformedRows()).toEqual([]);
			}
		} finally {
			fixture.cleanup();
		}
	});

	it.each([
		["oldText and newText", { oldText: "a", newText: "b" }],
		["oldText alone", { oldText: "a" }],
		["newText alone", { newText: "b" }],
	] as const)(
		"does not claim a call whose item carries %s, and judges its range as absent",
		async (_name, builtinKeys) => {
			// #5920 review r1 F1: the adapter matches by wire shape, not by tool name.
			// A built-in edit item with two anchor strings and a range was admitted.
			// pi-better-edit's item never carries oldText or newText (its item key
			// sets are fixed upstream), so the call is not its wire. The verdict to
			// match is the same call with no range key.
			const fixture = staleBindingFixture("builtin-keys", {
				offset: 1,
				limit: 20,
			});
			try {
				const anchors = { anchor_from: "aB3d", anchor_to: "aB3d" };
				const withRange = await betterEdit(fixture, [
					{ ...anchors, ...builtinKeys, range: { from: 5, to: 6 } },
				]);
				const noRange = await betterEdit(fixture, [
					{ ...anchors, ...builtinKeys },
				]);
				expect(withRange?.block).toBe(true);
				expect(withRange).toEqual(noRange);
				expect(malformedRows()).toEqual([]);
			} finally {
				fixture.cleanup();
			}
		},
	);

	it("makes a supplied range a coverage requirement (the no_line_info allow no longer applies)", async () => {
		// Decision recorded in the PR body: with no stale binding, an edit that
		// names no range is allowed (`no_line_info`); one that names a range no
		// read covers is "Edit outside read range", like every ranged adapter.
		const env = setupTestEnvironment("pi-lens-5920-coverage-");
		try {
			const filePath = createTempFile(
				env.tmpDir,
				"src/target.ts",
				`${FILE_LINES.join("\n")}\n`,
			);
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			runtime.readGuard.recordRead({
				filePath,
				requestedOffset: 1,
				requestedLimit: 10,
				effectiveOffset: 1,
				effectiveLimit: 10,
				expandedByLsp: false,
				turnIndex: 0,
				writeIndex: 0,
				timestamp: Date.now(),
			});
			const fixture = { runtime, filePath, tmpDir: env.tmpDir } as Fixture;
			expect((await betterEdit(fixture, [item()]))?.block).toBeUndefined();
			expect(
				(await betterEdit(fixture, [item({ from: 3, to: 4 })]))?.block,
			).toBeUndefined();
			const outside = await betterEdit(fixture, [item({ from: 30, to: 31 })]);
			expect(outside?.block).toBe(true);
			expect(outside?.reason).toContain("Edit outside read range");
		} finally {
			env.cleanup();
		}
	});

	it("judges a range past the end of the file as out of the snapshot", async () => {
		const fixture = staleBindingFixture("past-eof", {
			offset: 1,
			limit: LINE_COUNT,
		});
		try {
			const result = await betterEdit(fixture, [item({ from: 38, to: 60 })]);
			expect(result?.block).toBe(true);
		} finally {
			fixture.cleanup();
		}
	});

	it("scopes the check to the range on a file over the 3,000-line hash bound", async () => {
		// Fix 3's large-file claim: the whole-file rule cannot clear a file
		// beyond the hash bound, but a re-read of the span the edit names
		// carries hashes, so the range rule can.
		const long = Array.from({ length: 3500 }, (_, i) => lineText(i + 1));
		const fixture = staleBindingFixture(
			"long",
			{ offset: 3000, limit: 40 },
			long,
		);
		try {
			const result = await betterEdit(fixture, [
				item({ from: 3005, to: 3006 }),
			]);
			expect(result?.block).toBeUndefined();
		} finally {
			fixture.cleanup();
		}
	});

	it("leaves the tool_result classification as it was (no ranges, no source)", () => {
		// The ranges are a read-guard signal only. A tool_result classifies with
		// `recognizeOnly`; the adapter must not turn it into turn-state ranges.
		const classification = classifyMutatingTool(
			{
				toolName: "edit",
				toolCallId: "better-edit-result",
				input: { file: "/x/target.ts", edits: [item({ from: 5, to: 6 })] },
			},
			{ recognizeOnly: true },
		);
		expect(classification).toMatchObject({
			kind: "edit",
			provenance: "builtin",
		});
		expect(classification?.editRanges).toBeUndefined();
		expect(classification?.touchedLines).toBeUndefined();
		expect(classification?.source).toBeUndefined();
	});
});
