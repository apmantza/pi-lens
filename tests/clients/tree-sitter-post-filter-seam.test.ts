/**
 * The seam between `TreeSitterClient` and `evaluatePostFilter` (#277).
 *
 * The post-filters left the client for `clients/tree-sitter-post-filters.ts`,
 * which reaches the client's reporters only through the `PostFilterEnv` the
 * client hands it. Recurrence these pin: an unwired or mis-wired reporter in
 * that hand-off drops a fail-open or unimplemented-filter diagnostic, or a wasm
 * trap thrown inside a filter, without any rule output changing. Each test
 * runs a real python rule through the real client and a real grammar and reads
 * the real log; only one `Node.children` read is stubbed.
 */
import * as fs from "node:fs";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { loadWebTreeSitter } from "../../clients/deps/web-tree-sitter.js";
import type { TreeSitterClient as TreeSitterClientType } from "../../clients/tree-sitter-client.js";
import type { TreeSitterQuery } from "../../clients/tree-sitter-query-loader.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

const { WebAssembly } = globalThis as unknown as {
	WebAssembly: { RuntimeError: new (message: string) => Error };
};
const trapMessage = "table index is out of bounds";

// The diagnostics go to `tree-sitter.log`, which the logger binds at module
// load and silences under test: read the real sink from a home of its own, with
// the pin in before the import (the logger test does the same).
let TreeSitterClient: typeof TreeSitterClientType;
let logPath = "";
let flush: () => Promise<void>;
const home = setupTestEnvironment("pi-lens-post-filter-seam-home-");
const priorHome = process.env.PI_LENS_HOME;
const priorTestMode = process.env.PI_LENS_TEST_MODE;

beforeAll(async () => {
	process.env.PI_LENS_HOME = home.tmpDir;
	process.env.PI_LENS_TEST_MODE = "0";
	({ TreeSitterClient } = await import("../../clients/tree-sitter-client.js"));
	const logger = await import("../../clients/tree-sitter-logger.js");
	logPath = logger.getTreeSitterLogPath();
	flush = logger.flushTreeSitterLog;
	expect(logPath.startsWith(home.tmpDir)).toBe(true);
});
afterAll(() => {
	if (priorHome === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = priorHome;
	if (priorTestMode === undefined) delete process.env.PI_LENS_TEST_MODE;
	else process.env.PI_LENS_TEST_MODE = priorTestMode;
	home.cleanup();
});

const cleanups: Array<() => void> = [];
let logOffset = 0;
beforeEach(() => {
	resetDegradationLedger();
	logOffset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
});
afterEach(async () => {
	// A filter's diagnostic is written after the case returns; drain it here so a
	// shuffled order never reads it as the next case's row.
	await flush();
	vi.restoreAllMocks();
	while (cleanups.length) cleanups.pop()?.();
	resetDegradationLedger();
});

function pythonFile(): string {
	const env = setupTestEnvironment("pi-lens-post-filter-seam-");
	cleanups.push(env.cleanup);
	return createTempFile(env.tmpDir, "m.py", "def f():\n    return 1\n");
}

function ruleWith(postFilter: string): TreeSitterQuery {
	return {
		id: "rule-" + postFilter,
		name: postFilter,
		severity: "warning",
		category: "test",
		language: "python",
		message: postFilter,
		query: "(function_definition) @FN",
		metavars: ["FN"],
		has_fix: false,
		post_filter: postFilter,
		filePath: "",
	};
}

/** The post_filter diagnostics this test wrote to the real sink, in order. */
async function diagnosedFilters(): Promise<
	Array<{ postFilter: unknown; reason: unknown }>
> {
	await flush();
	const { rows, skipped } = readNdjsonRows<{
		phase?: string;
		reason?: unknown;
		metadata?: { postFilter?: unknown };
	}>(logPath, logOffset);
	expect(skipped).toBe(0);
	return rows
		.filter((row) => row.metadata?.postFilter !== undefined)
		.map((row) => ({
			postFilter: row.metadata?.postFilter,
			reason: row.reason,
		}));
}

describe("post-filter reporters wired through the client (#277)", () => {
	it.each([
		"no_such_post_filter",
		// Every object inherits a `constructor`, so a bare table read finds one.
		"constructor",
	])(
		"drops the match of an unimplemented post_filter %s and warns once per client",
		async (name) => {
			const client = new TreeSitterClient();
			const file = pythonFile();
			const rule = ruleWith(name);
			// The reason tells this reporter from the fail-open one.
			const missing = {
				postFilter: name,
				reason: expect.stringContaining("is not implemented"),
			};

			expect(await client.runQueryOnFile(rule, file, "python")).toEqual([]);
			expect(await client.runQueryOnFile(rule, file, "python")).toEqual([]);
			expect(await diagnosedFilters()).toEqual([missing]);

			// The latch belongs to the client instance, not to the module.
			const other = new TreeSitterClient();
			expect(await other.runQueryOnFile(rule, file, "python")).toEqual([]);
			expect(await diagnosedFilters()).toEqual([missing, missing]);
		},
	);

	it("keeps the match of a filter that fails open and warns once", async () => {
		const client = new TreeSitterClient();
		const file = pythonFile();
		// `no_nested_anchor_chain` needs an OUTER_ELEMENT capture; this rule has none.
		const rule = ruleWith("no_nested_anchor_chain");

		expect(await client.runQueryOnFile(rule, file, "python")).toHaveLength(1);
		expect(await client.runQueryOnFile(rule, file, "python")).toHaveLength(1);
		const rows = await diagnosedFilters();
		expect(rows.map((row) => row.postFilter)).toEqual([
			"no_nested_anchor_chain",
		]);
		expect(rows[0]?.reason).toContain("missing OUTER_ELEMENT capture");
	});

	it("charges a wasm trap thrown inside a filter to the client and keeps the match", async () => {
		const client = new TreeSitterClient();
		expect(await client.init()).toBe(true);
		const file = pythonFile();
		const { Query, Node } = await loadWebTreeSitter();
		// Arm the trap once the query has matched: `has_react_context` then reads
		// the root's children inside its own try block.
		let armed = false;
		const realMatches = Query.prototype.matches;
		vi.spyOn(Query.prototype, "matches").mockImplementation(function (
			this: InstanceType<typeof Query>,
			...args: Parameters<typeof realMatches>
		) {
			const result = realMatches.apply(this, args);
			armed = true;
			return result;
		});
		vi.spyOn(Node.prototype, "children", "get").mockImplementation(() => {
			if (armed) throw new WebAssembly.RuntimeError(trapMessage);
			return [];
		});

		const matches = await client.runQueryOnFile(
			ruleWith("has_react_context"),
			file,
			"python",
		);
		armed = false;

		expect(matches).toHaveLength(1);
		const reasons =
			getDegradationSummary()
				.find((group) => group.kind === "wasm-trap")
				?.latestReasons.map((row) => row.reason) ?? [];
		expect(reasons).toEqual([expect.stringContaining(trapMessage)]);
	});
});
