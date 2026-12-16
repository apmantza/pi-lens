/**
 * #5258: `runQueriesChecked` says whether the file was read, parsed and
 * matched, beside the matches, so a lane never reads "no match" off a file it
 * did not check.
 *
 * Recurrence prevented: `runQueriesOnFile` answered `[]` for a file that never
 * parsed and for a batch whose matching threw, and the tree-sitter lane read
 * that `[]` as a clean file. The lane-level cells are in
 * `dispatch/in-process-lane-matrix.test.ts`; these pin the two client paths
 * the lane cannot reach alone (the no-batch probe parse and a matching throw).
 *
 * The client, the grammar and the compiled queries are real. Only the fault is
 * injected, at the wasm boundary (`Query.prototype`), as the neighbouring
 * `tree-sitter-batch-compile-trap.test.ts` does.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadWebTreeSitter } from "../../clients/deps/web-tree-sitter.js";
import { TreeSitterClient } from "../../clients/tree-sitter-client.js";
import type { TreeSitterQuery } from "../../clients/tree-sitter-query-loader.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
	vi.restoreAllMocks();
	while (cleanups.length) cleanups.pop()?.();
});

const rule: TreeSitterQuery = {
	id: "any-function",
	name: "any-function",
	severity: "warning",
	category: "test",
	language: "python",
	message: "a function",
	query: "(function_definition) @fn",
	metavars: ["fn"],
	has_fix: false,
	filePath: "",
};

function pythonFile(): { file: string; dir: string } {
	const env = setupTestEnvironment("pi-lens-checked-");
	cleanups.push(env.cleanup);
	return {
		file: createTempFile(env.tmpDir, "m.py", "def f():\n    return 1\n"),
		dir: env.tmpDir,
	};
}

async function liveClient(): Promise<TreeSitterClient> {
	const client = new TreeSitterClient(false, vi.fn());
	expect(await client.init()).toBe(true);
	return client;
}

describe("runQueriesChecked", () => {
	it("a parsed file with matches and a parsed file with none are both parsed", async () => {
		const client = await liveClient();
		const { file, dir } = pythonFile();
		const none = createTempFile(dir, "n.py", "x = 1\n");
		const hit = await client.runQueriesChecked([rule], file, "python");
		const miss = await client.runQueriesChecked([rule], none, "python");
		expect(hit.parsed && hit.value).toHaveLength(1);
		expect(miss).toEqual({ parsed: true, value: [] });
	});

	// Recurrence: a batch whose matching threw answered the matches found so far
	// (none), which the lane read as a clean file.
	it("a matching that throws is not a parsed file", async () => {
		const client = await liveClient();
		const { file } = pythonFile();
		const { Query } = await loadWebTreeSitter();
		vi.spyOn(Query.prototype, "matches").mockImplementation(() => {
			throw new Error("matching failed");
		});
		const outcome = await client.runQueriesChecked([rule], file, "python");
		expect(outcome.parsed).toBe(false);
	});

	// Recurrence: with no compiled batch every per-rule run answered `[]` for a
	// file that does not parse, so the lane read an unreadable file as clean.
	it("with no compiled batch, a file that does not parse is not a parsed file", async () => {
		const client = await liveClient();
		const { dir } = pythonFile();
		const { Query } = await loadWebTreeSitter();
		vi.spyOn(Query.prototype, "patternCount").mockImplementation(() => {
			throw new Error("compile failed");
		});
		const outcome = await client.runQueriesChecked(
			[rule],
			`${dir}/does-not-exist.py`,
			"python",
		);
		expect(outcome.parsed).toBe(false);
	});
});
