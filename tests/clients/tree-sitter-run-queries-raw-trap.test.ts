// flake-shape: in-process-mock — the wasm runtime is the process boundary: only `Query` construction is swapped for one that traps on named sources (a trap cannot be provoked by a real query string); the client, the grammar, the parse and every other query are real.
/**
 * #5258 (#6272 CR3, F2): in the per-rule fallback, a rule whose own compile
 * traps is a fault in the run, not a rule that does not apply.
 *
 * Recurrence prevented: `compileRawQuery` answered `null` for a trap and for a
 * grammar-incompatible rule alike, so the fallback ran the survivors and
 * answered a complete parse. The distinction is made where the trap is caught,
 * the `Query` constructor, which `Query.prototype` spies cannot reach, so this
 * file swaps the one wasm boundary (`loadWebTreeSitter`) for the real module
 * with a `Query` that traps on named sources. The client, the grammar and
 * every other query are real.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const faults = vi.hoisted(() => ({
	trapOn: new Set<string>(),
	refuseOn: new Set<string>(),
}));

vi.mock("../../clients/deps/web-tree-sitter.js", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("../../clients/deps/web-tree-sitter.js")
		>();
	return {
		...actual,
		loadWebTreeSitter: async () => {
			const real = await actual.loadWebTreeSitter();
			class FaultingQuery extends real.Query {
				constructor(
					language: ConstructorParameters<typeof real.Query>[0],
					source: string,
				) {
					if (faults.trapOn.has(source)) {
						throw new (
							globalThis as unknown as {
								WebAssembly: { RuntimeError: new (message: string) => Error };
							}
						).WebAssembly.RuntimeError("table index is out of bounds");
					}
					if (faults.refuseOn.has(source)) throw new Error("compile refused");
					super(language, source);
				}
			}
			return { ...real, Query: FaultingQuery } as typeof real;
		},
	};
});

import { TreeSitterClient } from "../../clients/tree-sitter-client.js";
import type { TreeSitterQuery } from "../../clients/tree-sitter-query-loader.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
	faults.trapOn.clear();
	faults.refuseOn.clear();
	while (cleanups.length) cleanups.pop()?.();
});

function rule(id: string, query: string, capture: string): TreeSitterQuery {
	return {
		id,
		name: id,
		severity: "warning",
		category: "test",
		language: "python",
		message: id,
		query,
		metavars: [capture],
		has_fix: false,
		filePath: "",
	};
}

const fn = rule("fn", "(function_definition) @fn", "fn");
const trapped = rule(
	"trapped",
	"(function_definition name: (identifier) @name)",
	"name",
);
const other = rule("other", "(return_statement) @ret", "ret");

describe("runQueriesChecked, per-rule fallback with a rule whose compile traps", () => {
	it("a rule lost to a compile trap in the per-rule fallback marks the run incomplete", async () => {
		const env = setupTestEnvironment("pi-lens-raw-trap-");
		cleanups.push(env.cleanup);
		const file = createTempFile(env.tmpDir, "m.py", "def f():\n    return 1\n");
		const client = new TreeSitterClient(false, vi.fn());
		expect(await client.init()).toBe(true);
		faults.trapOn.add(trapped.query);
		// The combined source of the two surviving rules is refused, so the batch
		// is null and every rule runs alone.
		faults.refuseOn.add(`${fn.query}\n${other.query}`);
		const outcome = await client.runQueriesChecked(
			[fn, trapped, other],
			file,
			"python",
		);
		expect(outcome.parsed && outcome.value.complete).toBe(false);
		expect(
			outcome.parsed && outcome.value.matches.map((m) => m.queryDef.id),
		).toEqual(["fn", "other"]);
	});
});
