/**
 * A batch of shipped rules compiles once (#5260).
 *
 * The per-rule probe cost more than the combined compile, and the Claude Code
 * edit hook starts a new process per edit, so it paid both on every edit.
 * Shipped rules now skip the probe. These tests pin what the probe gave: each
 * pattern keeps its rule, a project's rule is still judged alone, and a compile
 * that fails or traps still costs only the rule at fault.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import { loadWebTreeSitter } from "../../clients/deps/web-tree-sitter.js";
import { LANGUAGE_TO_GRAMMAR } from "../../clients/grammar-source.js";
import { TreeSitterClient } from "../../clients/tree-sitter-client.js";
import {
	isBundledQueryFile,
	queriesForLanguage,
	type TreeSitterQuery,
	TreeSitterQueryLoader,
} from "../../clients/tree-sitter-query-loader.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

const { WebAssembly } = globalThis as unknown as {
	WebAssembly: { RuntimeError: new (message: string) => Error };
};

const cleanups: Array<() => void> = [];
beforeEach(() => resetDegradationLedger());
afterEach(() => {
	vi.restoreAllMocks();
	while (cleanups.length) cleanups.pop()?.();
	resetDegradationLedger();
});

function tempFile(name: string, content: string): string {
	const env = setupTestEnvironment("pi-lens-bundled-batch-");
	cleanups.push(env.cleanup);
	return createTempFile(env.tmpDir, name, content);
}

async function liveClient(): Promise<TreeSitterClient> {
	const client = new TreeSitterClient(false);
	expect(await client.init()).toBe(true);
	return client;
}

async function shippedRules(languageId: string): Promise<TreeSitterQuery[]> {
	const loaded = await new TreeSitterQueryLoader().loadQueries(process.cwd());
	return queriesForLanguage(loaded, languageId);
}

/** The same rules as a project would hold them, which are probed one by one. */
const asProjectRules = (rules: TreeSitterQuery[]): TreeSitterQuery[] =>
	rules.map((rule) => ({ ...rule, filePath: "" }));

const ids = (results: Array<{ queryDef: TreeSitterQuery }>): string[] =>
	results.map((result) => result.queryDef.id);

/**
 * Counts compiles through `patternCount`, which each compile reads once, and
 * makes the ones `failOn` picks throw `message` (a wasm trap by default).
 */
async function countCompiles(
	failOn: (call: number, captureNames: string[]) => boolean = () => false,
	message = "table index is out of bounds",
) {
	const { Query } = await loadWebTreeSitter();
	const real = Query.prototype.patternCount;
	let calls = 0;
	vi.spyOn(Query.prototype, "patternCount").mockImplementation(function (
		this: InstanceType<typeof Query>,
	) {
		calls++;
		if (failOn(calls, this.captureNames)) {
			throw new WebAssembly.RuntimeError(message);
		}
		return real.call(this);
	});
	return { calls: () => calls };
}

/** A rule at a shipped rule's path, with its own query. */
const likeShipped = (
	shipped: TreeSitterQuery,
	id: string,
	query: string,
): TreeSitterQuery => ({
	...shipped,
	id,
	query,
	metavars: ["X"],
	post_filter: undefined,
	post_filter_params: undefined,
});

const GO_SOURCE =
	"package p\nfunc f(mu sync.Mutex) { use(mu) }\nfunc g() { go func() { m[k] = v }() }\n";

describe("a batch of shipped rules (#5260)", () => {
	it("compiles once, where the same project rules compile one by one first", async () => {
		const client = await liveClient();
		const rules = await shippedRules("go");
		expect(rules.length).toBeGreaterThan(1);
		expect(rules.every((rule) => isBundledQueryFile(rule.filePath))).toBe(true);
		const file = tempFile("m.go", GO_SOURCE);
		const compiles = await countCompiles();

		const shipped = await client.runQueriesOnFile(rules, file, "go");
		expect(compiles.calls()).toBe(1);

		const project = await client.runQueriesOnFile(
			asProjectRules(rules),
			file,
			"go",
		);
		expect(compiles.calls()).toBe(1 + rules.length + 1);
		expect(ids(shipped)).toContain("go-mutex-copy");
		expect(ids(shipped)).toEqual(ids(project));
	});

	it("gives every pattern the rule that probing gives it, in every language", async () => {
		const client = await liveClient();
		type Batch = { ownerOfPattern: number[]; entries: unknown[] } | null;
		const { compileQueryBatch } = client as unknown as {
			compileQueryBatch(
				rules: TreeSitterQuery[],
				languageId: string,
			): Promise<Batch>;
		};
		const loaded = await new TreeSitterQueryLoader().loadQueries(process.cwd());

		const compared: string[] = [];
		for (const languageId of Object.keys(LANGUAGE_TO_GRAMMAR)) {
			const rules = queriesForLanguage(loaded, languageId);
			if (rules.length === 0) continue;
			const shipped = await compileQueryBatch.call(client, rules, languageId);
			const probed = await compileQueryBatch.call(
				client,
				asProjectRules(rules),
				languageId,
			);
			expect(shipped?.entries.length, languageId).toBe(rules.length);
			expect(shipped?.ownerOfPattern, languageId).toEqual(
				probed?.ownerOfPattern,
			);
			compared.push(languageId);
		}
		expect(compared).toEqual(
			expect.arrayContaining(["typescript", "tsx", "python", "ruby", "go"]),
		);
	}, 18_000);

	it("finds a rule's patterns after a source with multi-byte text", async () => {
		const client = await liveClient();
		const [shipped] = await shippedRules("go");
		// Counted in characters, the first source ends 60 bytes early, which is
		// past the whole second source.
		const wide = "é".repeat(60);
		const rules = [
			likeShipped(shipped, "wide", `((identifier) @X (#eq? @X "${wide}"))`),
			likeShipped(shipped, "functions", "(function_declaration) @X"),
			likeShipped(shipped, "packages", "(package_clause) @X"),
		];

		expect(
			ids(
				await client.runQueriesOnFile(rules, tempFile("m.go", GO_SOURCE), "go"),
			),
		).toEqual(["functions", "functions", "packages"]);
	});

	it("still drops a project rule that compiles only beside its neighbour", async () => {
		const client = await liveClient();
		const [shipped] = await shippedRules("go");
		const project = (id: string, query: string): TreeSitterQuery => ({
			...likeShipped(shipped, id, query),
			metavars: ["NAME"],
			filePath: "",
		});
		// `borrows` names a capture only `lends` declares: joined, it compiles.
		const rules = [
			shipped,
			project("lends", "(function_declaration name: (identifier) @NAME)"),
			project("borrows", '((identifier) @OTHER (#eq? @NAME "f"))'),
		];

		const found = ids(
			await client.runQueriesOnFile(rules, tempFile("m.go", GO_SOURCE), "go"),
		);

		expect(found).toContain("lends");
		expect(found).not.toContain("borrows");
	});

	it("loses only the shipped rule that does not compile", async () => {
		const client = await liveClient();
		const rules = await shippedRules("go");
		const broken = { ...rules[0], id: "broken", query: "(no_such_node) @X" };
		const file = tempFile("m.go", GO_SOURCE);

		const found = ids(
			await client.runQueriesOnFile([broken, ...rules], file, "go"),
		);

		expect(found).toContain("go-mutex-copy");
		expect(found).not.toContain("broken");
	});

	it("probes after a trap, and keeps the healthy batch it then builds", async () => {
		const client = await liveClient();
		const rules = await shippedRules("go");
		const file = tempFile("m.go", GO_SOURCE);
		const compiles = await countCompiles((call) => call === 1);

		const run = await client.runQueriesChecked(rules, file, "go");
		expect(run.parsed && run.value.complete).toBe(true);
		expect(run.parsed && ids(run.value.matches)).toContain("go-mutex-copy");
		// The trapped compile, one probe per rule, and the combined compile.
		const built = compiles.calls();
		expect(built).toBe(1 + rules.length + 1);

		await client.runQueriesOnFile(rules, file, "go");
		expect(compiles.calls()).toBe(built);
	});

	it("does not abort the runtime when one shipped rule traps on every build", async () => {
		const onAbort = vi.fn();
		const client = new TreeSitterClient(false, onAbort);
		expect(await client.init()).toBe(true);
		const [shipped] = await shippedRules("go");
		const rules = [
			likeShipped(shipped, "ok", "(function_declaration) @X"),
			likeShipped(shipped, "poisoned", "(package_clause) @TRAP_ME"),
		];
		const file = tempFile("m.go", GO_SOURCE);
		await countCompiles((_call, names) => names.includes("TRAP_ME"));

		for (let round = 0; round < 6; round++) {
			(
				client as unknown as { queryBatchCache: Map<string, unknown> }
			).queryBatchCache.clear();
			expect(ids(await client.runQueriesOnFile(rules, file, "go"))).toEqual([
				"ok",
				"ok",
			]);
		}

		expect(onAbort).not.toHaveBeenCalled();
	});

	it("compiles nothing more once the runtime has aborted", async () => {
		const onAbort = vi.fn();
		const client = new TreeSitterClient(false, onAbort);
		expect(await client.init()).toBe(true);
		const rules = await shippedRules("go");
		const file = tempFile("m.go", GO_SOURCE);
		const compiles = await countCompiles(() => true, "Aborted(OOM)");

		const run = await client.runQueriesChecked(rules, file, "go");

		expect(run.parsed).toBe(false);
		expect(onAbort).toHaveBeenCalledTimes(1);
		expect(compiles.calls()).toBe(1);
	});
});
