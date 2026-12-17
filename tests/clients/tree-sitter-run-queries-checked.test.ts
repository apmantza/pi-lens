/**
 * #5258: `runQueriesChecked` says whether the file was read, parsed and
 * matched, and whether every rule that applies ran, beside the matches, so a
 * lane never reads "no match" off a file it did not fully check.
 *
 * Recurrence prevented: `runQueriesOnFile` answered `[]` for a file that never
 * parsed and for a batch whose matching threw, and the tree-sitter lane read
 * that `[]` as a clean file. The first fix then swung the other way: a matching
 * error after accepted matches dropped them (#6272 CR2), and a rule lost to a
 * trap or a fallback matching error still answered a complete parse (CR1, CR3,
 * F2). The lane-level cells are in `dispatch/in-process-lane-matrix.test.ts`;
 * these pin the client paths the lane cannot reach alone.
 *
 * The client, the grammar and the compiled queries are real. Only the fault is
 * injected, at the wasm boundary (`Query.prototype`) or by a rule whose
 * post-filter throws when it matches, as `tree-sitter-batch-compile-trap.test.ts`
 * does.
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

function rule(
	id: string,
	query: string,
	extra: Partial<TreeSitterQuery> = {},
): TreeSitterQuery {
	return {
		id,
		name: id,
		severity: "warning",
		category: "test",
		language: "python",
		message: id,
		query,
		metavars: [],
		has_fix: false,
		filePath: "",
		...extra,
	};
}

const anyFunction = rule("any-function", "(function_definition) @fn", {
	metavars: ["fn"],
});
// Matches the same function, then its post-filter throws on an invalid regex.
const throwsOnMatch = rule(
	"throws-on-match",
	"(function_definition name: (identifier) @BOOM)",
	{
		metavars: ["BOOM"],
		post_filter: "match_captures",
		post_filter_params: { BOOM: "[" },
	},
);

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

/** Make a compile trap or refuse for the queries whose captures a plan selects. */
async function failCompile(
	...plans: Array<{
		on: (captureNames: string[]) => boolean;
		error: () => Error;
	}>
): Promise<void> {
	const { Query } = await loadWebTreeSitter();
	const real = Query.prototype.patternCount;
	vi.spyOn(Query.prototype, "patternCount").mockImplementation(function (
		this: InstanceType<typeof Query>,
	) {
		const plan = plans.find((candidate) => candidate.on(this.captureNames));
		if (plan) throw plan.error();
		return real.call(this);
	});
}

const trap = () =>
	new (
		globalThis as unknown as {
			WebAssembly: { RuntimeError: new (message: string) => Error };
		}
	).WebAssembly.RuntimeError("table index is out of bounds");

describe("runQueriesChecked", () => {
	it("a parsed file with matches and a parsed file with none are both complete", async () => {
		const client = await liveClient();
		const { file, dir } = pythonFile();
		const none = createTempFile(dir, "n.py", "x = 1\n");
		const hit = await client.runQueriesChecked([anyFunction], file, "python");
		const miss = await client.runQueriesChecked([anyFunction], none, "python");
		expect(hit.parsed && hit.value.matches).toHaveLength(1);
		expect(hit.parsed && hit.value.complete).toBe(true);
		expect(miss).toEqual({
			parsed: true,
			value: { matches: [], complete: true },
		});
	});

	// Recurrence: a batch whose matching threw answered the matches found so far
	// (none), which the lane read as a clean file.
	it("a matching that throws is not a complete run", async () => {
		const client = await liveClient();
		const { file } = pythonFile();
		const { Query } = await loadWebTreeSitter();
		vi.spyOn(Query.prototype, "matches").mockImplementation(() => {
			throw new Error("matching failed");
		});
		const outcome = await client.runQueriesChecked(
			[anyFunction],
			file,
			"python",
		);
		expect(outcome.parsed && outcome.value.complete).toBe(false);
		expect(outcome.parsed && outcome.value.matches).toEqual([]);
	});

	// Recurrence: #6272 CR2, a regression the first fix introduced: the matches
	// accepted before a later match threw were dropped from the lane and from the
	// project scan's flat form (master returned them).
	it("a matching error after an accepted match keeps the match and marks the run incomplete", async () => {
		const client = await liveClient();
		const { file } = pythonFile();
		const outcome = await client.runQueriesChecked(
			[anyFunction, throwsOnMatch],
			file,
			"python",
		);
		expect(outcome.parsed && outcome.value.complete).toBe(false);
		expect(
			outcome.parsed && outcome.value.matches.map((m) => m.queryDef.id),
		).toEqual(["any-function"]);
		const flat = await client.runQueriesOnFile(
			[anyFunction, throwsOnMatch],
			file,
			"python",
		);
		expect(flat.map((m) => m.queryDef.id)).toEqual(["any-function"]);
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
			[anyFunction],
			`${dir}/does-not-exist.py`,
			"python",
		);
		expect(outcome.parsed).toBe(false);
	});

	// Recurrence: #6272 F2, no rule compiled for the grammar, so the fallback
	// ran zero rules and answered a complete parse with no matches.
	it("a run in which no rule ran is incomplete", async () => {
		const client = await liveClient();
		const { file } = pythonFile();
		const outcome = await client.runQueriesChecked(
			[
				rule("no-such-a", "(no_such_node_type_aa) @x", { metavars: ["x"] }),
				rule("no-such-b", "(no_such_node_type_bb) @y", { metavars: ["y"] }),
			],
			file,
			"python",
		);
		expect(outcome).toEqual({
			parsed: true,
			value: { matches: [], complete: false },
		});
	});

	// Recurrence: #6272 CR1, a matching error inside the per-rule fallback was
	// swallowed and the run still answered a complete parse.
	it("a matching error in the per-rule fallback marks the run incomplete and keeps the matches", async () => {
		const client = await liveClient();
		const { file } = pythonFile();
		// Refuse only the combined compile, so the batch is null and each rule runs alone.
		await failCompile({
			on: (names) => names.includes("fn") && names.includes("BOOM"),
			error: () => new Error("combined compile refused"),
		});
		const outcome = await client.runQueriesChecked(
			[anyFunction, throwsOnMatch],
			file,
			"python",
		);
		expect(outcome.parsed && outcome.value.complete).toBe(false);
		expect(
			outcome.parsed && outcome.value.matches.map((m) => m.queryDef.id),
		).toEqual(["any-function"]);
	});

	// Recurrence: #6272 CR3 (thread PRRT_kwDORt8rec7FFEdP), a rule whose compile
	// probe trapped was left out of the batch and the run still read complete.
	it("a rule lost to a compile trap marks the run incomplete", async () => {
		const client = await liveClient();
		const { file } = pythonFile();
		await failCompile({
			on: (names) => names.includes("BOOM") && names.length === 1,
			error: trap,
		});
		const outcome = await client.runQueriesChecked(
			[anyFunction, throwsOnMatch],
			file,
			"python",
		);
		expect(outcome.parsed && outcome.value.complete).toBe(false);
		expect(
			outcome.parsed && outcome.value.matches.map((m) => m.queryDef.id),
		).toEqual(["any-function"]);
	});

	// Recurrence: #6272 CR3, a rule charged for two compile traps is skipped
	// without being compiled again; the run it is skipped from is still partial,
	// though nothing traps in it.
	it("a rule charged for repeated compile traps keeps every later run incomplete", async () => {
		const client = await liveClient();
		const { file } = pythonFile();
		await failCompile({
			on: (names) => names.includes("BOOM") && names.length === 1,
			error: trap,
		});
		for (let round = 0; round < 2; round++) {
			await client.runQueriesChecked(
				[anyFunction, throwsOnMatch],
				file,
				"python",
			);
		}
		vi.restoreAllMocks();
		const outcome = await client.runQueriesChecked(
			[anyFunction, throwsOnMatch],
			file,
			"python",
		);
		expect(outcome.parsed && outcome.value.complete).toBe(false);
	});

	// Control: a rule that does not apply to this grammar is not a fault, so the
	// run stays complete and the lane does not read every such file as unchecked.
	it("a rule that does not compile for the grammar leaves the run complete", async () => {
		const client = await liveClient();
		const { file } = pythonFile();
		const outcome = await client.runQueriesChecked(
			[
				anyFunction,
				rule("other-grammar", "(no_such_node_type_cc) @z", {
					metavars: ["z"],
				}),
			],
			file,
			"python",
		);
		expect(outcome.parsed && outcome.value.complete).toBe(true);
		expect(outcome.parsed && outcome.value.matches).toHaveLength(1);
	});
});
