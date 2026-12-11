/**
 * #5920 round 5: an edit that names more lines than any read delivered is
 * judged, never waved through. The guard used to walk the caller's span and
 * collect every missing line, so a range of 1e10 lines threw `Invalid array
 * length`, and `handleToolCall` turned the throw into "no opinion": the edit
 * passed unchecked. Every case drives `handleToolCall` over a real
 * `RuntimeCoordinator` and `ReadGuard`, and `runHandlerExpectingNoThrow` fails
 * a case whose handler threw.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { type IOBridgeDeps, recordIOEntry } from "../../clients/io-bridge.js";
import { lineContentHash } from "../../clients/read-guard.js";
import { countFileLines } from "../../clients/read-guard-tool-lines.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleToolCall } from "../../clients/runtime-tool-call.js";
import { runHandlerExpectingNoThrow } from "../support/handler-verdict.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

type Verdict = { block?: boolean; reason?: string } | undefined;

const LINES = Array.from({ length: 40 }, (_, i) => `const line${i + 1} = 1;`);
const WIDE_END = 1e10;

let env: ReturnType<typeof setupTestEnvironment>;
let runtime: RuntimeCoordinator;
let filePath: string;
let previousDataDir: string | undefined;

beforeEach(async () => {
	resetDegradationLedger();
	await installLspServiceDouble({
		touchFile: vi.fn().mockResolvedValue(undefined),
		getWarmClientForFile: vi.fn().mockResolvedValue(undefined),
	});
	env = setupTestEnvironment("pi-lens-5920-wide-");
	previousDataDir = process.env.PILENS_DATA_DIR;
	process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
	filePath = createTempFile(env.tmpDir, "src/a.ts", `${LINES.join("\n")}\n`);
	runtime = new RuntimeCoordinator();
	runtime.projectRoot = env.tmpDir;
});

afterEach(() => {
	if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
	else process.env.PILENS_DATA_DIR = previousDataDir;
	env.cleanup();
});

/** Record through the real io-bridge body, as another extension does. */
function bridge(entry: Record<string, unknown>): void {
	const deps: IOBridgeDeps = {
		getRuntime: () => runtime as never,
		getCacheManager: () => new CacheManager(false),
		getProjectRoot: () => env.tmpDir,
		getDispatchCwd: () => env.tmpDir,
		countFileLines,
		isRecordable: () => true,
		getReadGuard: () => runtime.readGuard,
		getTurnIndex: () => runtime.turnIndex,
		peekWriteIndex: () => runtime.peekWriteIndex(),
		getFlag: () => undefined,
		isExternalOrVendorFile: () => false,
		isPathIgnoredByProject: () => false,
		notifyExternalFileChange: () => {},
		nodeFs: fs,
	};
	const result = recordIOEntry(
		{ filePath, consumer: "wide-test", ...entry } as Parameters<
			typeof recordIOEntry
		>[0],
		deps,
	);
	for (const facet of [result.read, result.mutate])
		if (facet) expect(facet).toMatchObject({ accepted: true });
}

const WHOLE_FILE = [[1, Number.MAX_SAFE_INTEGER]];

/** The scoped native read of lines 1-20. */
function scopedRead(): void {
	runtime.readGuard.recordRead({
		filePath,
		requestedOffset: 1,
		requestedLimit: 20,
		effectiveOffset: 1,
		effectiveLimit: 20,
		expandedByLsp: false,
		turnIndex: 1,
		writeIndex: 0,
		timestamp: Date.now(),
	});
}

/** Another writer changes line 30. */
function outsideWrite(): void {
	const lines = [...LINES];
	lines[29] = "const outside = 2;";
	fs.writeFileSync(filePath, `${lines.join("\n")}\n`);
	const later = new Date(Date.now() + 60_000);
	fs.utimesSync(filePath, later, later);
}

/** Each producer shape that can name lines `start` to `end` at `tool_call`. */
const SHAPES: Record<
	string,
	(start: unknown, end: unknown) => Record<string, unknown>
> = {
	"native oldRange": (start, end) => ({
		oldRange: { start: { line: start }, end: { line: end } },
	}),
	"native edits[].range": (start, end) => ({
		edits: [
			{ newText: "x", range: { start: { line: start }, end: { line: end } } },
		],
	}),
	"readmap replace_lines": (start, end) => ({
		operations: [
			{
				replace_lines: {
					start_anchor: `${start}`,
					end_anchor: `${end}`,
					new_text: "x",
				},
			},
		],
	}),
};

let calls = 0;
async function edit(input: Record<string, unknown>): Promise<Verdict> {
	calls += 1;
	return (await runHandlerExpectingNoThrow(() =>
		handleToolCall({
			event: {
				toolName: "edit",
				toolCallId: `wide-${calls}`,
				input: { path: filePath, ...input },
			},
			ctx: { cwd: env.tmpDir },
			lensEnabled: true,
			getFlag: (name: string) => name === "no-lsp" || name === "no-complexity",
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
		} as Parameters<typeof handleToolCall>[0]),
	)) as Verdict;
}

describe.each(Object.entries(SHAPES))(
	"a range wider than any read delivered: %s (#5920)",
	(_shape, range) => {
		it("blocks over a scoped read of a file another writer changed", async () => {
			bridge({ read: { ranges: WHOLE_FILE, evidence: "disk" } });
			outsideWrite();
			scopedRead();
			const small = await edit(range(25, 26));
			const wide = await edit(range(5, WIDE_END));
			expect(small?.reason).toContain("File modified since read");
			expect(wide).toEqual(small);
		});

		it("gets the small range's verdict over an unchanged whole-file bridge read", async () => {
			// No line of a MAX_SAFE_INTEGER read is hashed, so neither range can be
			// compared line by line; the whole-file stamp and binding vouch for both.
			bridge({ read: { ranges: WHOLE_FILE, evidence: "disk" } });
			expect(await edit(range(25, 26))).toBeUndefined();
			expect(await edit(range(5, WIDE_END))).toBeUndefined();
		});

		it("blocks over a newer whole-file bridge read that carries no hash", async () => {
			bridge({ read: { ranges: WHOLE_FILE, evidence: "disk" } });
			outsideWrite();
			bridge({ read: { ranges: WHOLE_FILE } });
			const small = await edit(range(25, 26));
			const wide = await edit(range(5, WIDE_END));
			expect(small?.reason).toContain("File modified since read");
			expect(wide).toEqual(small);
		});

		it("finds the one changed line among sparse hashes", async () => {
			// The walk skips the lines no read hashed, and must land on every hashed
			// one in line order, whichever read holds it: only line 10 changed.
			const hash = (n: number) => lineContentHash(LINES[n - 1]);
			bridge({ read: { ranges: WHOLE_FILE, evidence: "disk" } });
			bridge({ read: { ranges: WHOLE_FILE, lineHashes: { 30: hash(30) } } });
			bridge({
				read: {
					ranges: [[1, 12]],
					lineHashes: { 5: hash(5), 10: lineContentHash("as it was") },
				},
			});
			expect(await edit(range(11, WIDE_END))).toBeUndefined();
			const wide = await edit(range(5, WIDE_END));
			expect(wide?.reason).toContain("Edit range changed since read");
		});

		it("blocks when a hashed line is past the end of the file", async () => {
			bridge({ read: { ranges: WHOLE_FILE, evidence: "disk" } });
			bridge({
				read: { ranges: WHOLE_FILE, lineHashes: { 3e9: lineContentHash("") } },
			});
			expect(await edit(range(5, 2e9))).toBeUndefined();
			const wide = await edit(range(5, WIDE_END));
			expect(wide?.reason).toContain("Edit range changed since read");
		});

		it("blocks after a mutation-bridge write that claims the same span", async () => {
			bridge({ read: { ranges: WHOLE_FILE, evidence: "disk" } });
			outsideWrite();
			scopedRead();
			bridge({ mutate: { kind: "edit", ranges: [[5, WIDE_END]] } });
			const wide = await edit(range(5, WIDE_END));
			expect(wide?.block).toBe(true);
		});
	},
);

it("blocks when more lines changed than one call can take as arguments (#5920)", async () => {
	// The changed lines of a run were spread into one `push`, which throws
	// `Maximum call stack size exceeded` at this size.
	const count = 200_000;
	fs.writeFileSync(filePath, "a;\n".repeat(count));
	scopedRead();
	const stale = lineContentHash("b;");
	bridge({
		read: {
			ranges: WHOLE_FILE,
			lineHashes: Object.fromEntries(
				Array.from({ length: count }, (_, i) => [i + 1, stale]),
			),
		},
	});
	const result = await edit(SHAPES["native oldRange"](1, count));
	expect(result?.reason).toContain("Edit range changed since read");
});

// Recurrence (#5920 r4): reading `.line` of a missing endpoint threw, and the
// handler returned no block. The gate admits whole numbers with
// 1 <= start <= end and blocks every other native range.
describe.each(["native oldRange", "native edits[].range"])(
	"a malformed %s (#5920)",
	(shape) => {
		it.each([
			["a start with no line", { start: {}, end: { line: 2 } }],
			["no start", { end: { line: 2 } }],
			["a start above its end", { start: { line: 6 }, end: { line: 5 } }],
			["a line below 1", { start: { line: 0 }, end: { line: 5 } }],
			["a text line", { start: { line: "5" }, end: { line: 6 } }],
		])("blocks %s and records it", async (_name, range) => {
			scopedRead();
			const valid = { newText: "x", range: { start: { line: 5 } } };
			const result = await edit(
				shape === "native oldRange"
					? { oldRange: range }
					: { edits: [valid, { newText: "x", range }] },
			);
			expect(result?.block).toBe(true);
			expect(result?.reason).toContain("Native edit range is malformed");
			expect(
				getDegradationSummary()
					.find((group) => group.kind === "read-guard-edit-range-malformed")
					?.latestReasons.map((row) => row.subject),
			).toEqual([shape.replace("native ", "native:")]);
		});
	},
);

it("blocks a native oldRange whose end is null (#5920)", async () => {
	// An `edits[].range` without an end names its start line, so only
	// `oldRange` refuses this one.
	scopedRead();
	const result = await edit({ oldRange: { start: { line: 5 }, end: null } });
	expect(result?.reason).toContain("Native edit range is malformed");
});
