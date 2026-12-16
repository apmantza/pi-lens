import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reachedNoVerdict } from "../../../../clients/dispatch/types.js";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";

function createCtx(filePath: string, cwdOverride?: string) {
	return makeRunnerCtx(filePath, cwdOverride ?? path.dirname(filePath), {
		blockingOnly: false,
		modifiedRanges: undefined,
	});
}

async function loadRunnerWithClient(isAvailable: boolean, initResult: boolean) {
	vi.resetModules();

	vi.doMock("../../../../clients/tree-sitter-logger.js", () => ({
		logTreeSitter: vi.fn(),
	}));
	vi.doMock("../../../../clients/review-graph/service.js", () => ({
		buildOrUpdateGraph: vi.fn().mockResolvedValue({}),
		computeImpactCascade: vi.fn().mockReturnValue({
			changedSymbols: [],
			neighborFiles: [],
			directImporters: [],
			directCallers: [],
			riskFlags: [],
		}),
		recordEntitySnapshotDiff: vi.fn(),
	}));
	vi.doMock("../../../../clients/tree-sitter-query-loader.js", () => ({
		queryLoader: {
			loadQueries: vi.fn().mockResolvedValue([]),
			getQueriesForLanguage: vi.fn().mockReturnValue([]),
			getAllQueries: vi.fn().mockReturnValue([]),
		},
		queriesForLanguage: (queries: Map<string, unknown[]>, languageId: string) =>
			queries.get(languageId) ?? [],
		getBundledQueriesRootHealth: () => ({ status: "healthy", entryCount: 1 }),
		isDisabledQueryFilePath: () => false,
		ruleFilesForLanguage: () => [],
		ruleSourceLanguages: (languageId: string) => [languageId],
	}));
	vi.doMock("../../../../clients/cache/rule-cache.js", () => ({
		RuleCache: class {
			get() {
				return null;
			}
			set() {}
		},
	}));
	vi.doMock("../../../../clients/tree-sitter-client.js", async (orig) => {
		function MockTreeSitterClient() {
			return {
				isAvailable: () => isAvailable,
				init: () => Promise.resolve(initResult),
				parseFile: () => Promise.resolve(null),
				query: () => [],
			};
		}
		return {
			...(await orig<
				typeof import("../../../../clients/tree-sitter-client.js")
			>()),
			TreeSitterClient: MockTreeSitterClient,
		};
	});

	const mod =
		await import("../../../../clients/dispatch/runners/tree-sitter.js");
	return mod.default;
}

/**
 * Like loadRunnerWithClient, but with one or more queries loaded and client
 * spies for the batched (#888) and entity (#885) paths.
 */
async function loadRunnerWithQueries(
	queries: unknown[],
	// Whether the client ended the run with the language LOADED. The real client
	// exposes this through `getLanguage`, and a grammar it could not resolve,
	// fetch or decode leaves it null (#3409) — the double has to model that axis
	// or a run with no grammar is indistinguishable from a clean file here too.
	options: { languageLoaded?: boolean; wasmAborted?: boolean } = {},
) {
	const languageLoaded = options.languageLoaded ?? true;
	const wasmAborted = options.wasmAborted ?? false;
	vi.resetModules();

	if (wasmAborted) {
		// Partial: `getSharedTreeSitterClient` must stay the real one so it still
		// builds the mocked client class above.
		vi.doMock("../../../../clients/tree-sitter-shared.js", async (orig) => ({
			...(await orig<
				typeof import("../../../../clients/tree-sitter-shared.js")
			>()),
			isTreeSitterWasmAborted: () => true,
		}));
	} else {
		// Explicit, not merely absent: a `doMock` registered by an earlier load in
		// this file otherwise survives `resetModules` and silently aborts the next
		// test's runtime.
		vi.doUnmock("../../../../clients/tree-sitter-shared.js");
	}

	const recordEntitySnapshotDiff = vi.fn(() => ({
		added: [] as string[],
		modified: [] as string[],
		removed: [] as string[],
	}));
	const runQueriesOnFile = vi.fn().mockResolvedValue([]);
	const runQueryOnFile = vi.fn().mockResolvedValue([]);

	vi.doMock("../../../../clients/tree-sitter-logger.js", () => ({
		logTreeSitter: vi.fn(),
	}));
	vi.doMock("../../../../clients/review-graph/service.js", () => ({
		buildOrUpdateGraph: vi.fn().mockResolvedValue({}),
		computeImpactCascade: vi.fn().mockReturnValue({
			changedSymbols: [],
			neighborFiles: [],
			directImporters: [],
			directCallers: [],
			riskFlags: [],
		}),
		recordEntitySnapshotDiff,
	}));
	vi.doMock("../../../../clients/tree-sitter-query-loader.js", () => ({
		queryLoader: {
			loadQueries: vi.fn().mockResolvedValue([]),
			getQueriesForLanguage: vi.fn().mockReturnValue(queries),
			getAllQueries: vi.fn().mockReturnValue(queries),
		},
		queriesForLanguage: (q: Map<string, unknown[]>, languageId: string) =>
			q.get(languageId) ?? [],
		getBundledQueriesRootHealth: () => ({ status: "healthy", entryCount: 1 }),
		isDisabledQueryFilePath: () => false,
		ruleFilesForLanguage: () => [],
		ruleSourceLanguages: (languageId: string) => [languageId],
	}));
	vi.doMock("../../../../clients/cache/rule-cache.js", () => ({
		RuleCache: class {
			get() {
				return null;
			}
			set() {}
		},
	}));
	vi.doMock("../../../../clients/tree-sitter-client.js", async (orig) => {
		function MockTreeSitterClient() {
			return {
				isAvailable: () => true,
				init: () => Promise.resolve(true),
				parseFile: () => Promise.resolve(null),
				query: () => [],
				getLanguage: () => (languageLoaded ? { name: "typescript" } : null),
				runQueriesOnFile,
				// The real client answers `parsed: false` when the grammar never
				// loaded or the runtime aborted (it has no parser to parse with);
				// the double models that axis over the same configurable matches.
				runQueriesChecked: async (...args: unknown[]) =>
					languageLoaded && !wasmAborted
						? {
								parsed: true,
								value: {
									matches: await runQueriesOnFile(...args),
									complete: true,
								},
							}
						: { parsed: false },
				runQueryOnFile,
			};
		}
		return {
			...(await orig<
				typeof import("../../../../clients/tree-sitter-client.js")
			>()),
			TreeSitterClient: MockTreeSitterClient,
		};
	});

	const mod =
		await import("../../../../clients/dispatch/runners/tree-sitter.js");
	return {
		runner: mod.default,
		recordEntitySnapshotDiff,
		runQueriesOnFile,
		runQueryOnFile,
	};
}

// Each case installs its own doubles for these modules; resetModules does not
// clear the mock registry, so drop them after each case (#2883).
afterEach(() => {
	vi.doUnmock("../../../../clients/tree-sitter-logger.js");
	vi.doUnmock("../../../../clients/review-graph/service.js");
	vi.doUnmock("../../../../clients/tree-sitter-query-loader.js");
	vi.doUnmock("../../../../clients/cache/rule-cache.js");
	vi.doUnmock("../../../../clients/tree-sitter-client.js");
	// The wasm-aborted case partial-mocks it; only the next wasm-free
	// loadRunnerWithQueries unmocks it again, so a shuffle that ran another
	// loader next kept `isTreeSitterWasmAborted: () => true` (#4405: seed 424).
	vi.doUnmock("../../../../clients/tree-sitter-shared.js");
});

describe("tree-sitter runner — metadata", () => {
	beforeEach(() => vi.resetModules());

	it("has expected id and appliesTo languages", async () => {
		vi.doMock("../../../../clients/tree-sitter-client.js", () => ({
			TreeSitterClient: () => ({
				isAvailable: () => false,
				init: () => Promise.resolve(false),
				parseFile: () => Promise.resolve(null),
				query: () => [],
			}),
		}));
		vi.doMock("../../../../clients/tree-sitter-logger.js", () => ({
			logTreeSitter: vi.fn(),
		}));
		vi.doMock("../../../../clients/review-graph/service.js", () => ({
			buildOrUpdateGraph: vi.fn(),
			computeImpactCascade: vi.fn(),
			recordEntitySnapshotDiff: vi.fn(),
		}));
		vi.doMock("../../../../clients/tree-sitter-query-loader.js", () => ({
			queryLoader: {
				loadQueries: vi.fn().mockResolvedValue([]),
				getQueriesForLanguage: vi.fn().mockReturnValue([]),
				getAllQueries: vi.fn().mockReturnValue([]),
			},
			queriesForLanguage: (
				queries: Map<string, unknown[]>,
				languageId: string,
			) => queries.get(languageId) ?? [],
			isDisabledQueryFilePath: () => false,
			ruleFilesForLanguage: () => [],
			ruleSourceLanguages: (languageId: string) => [languageId],
		}));
		vi.doMock("../../../../clients/cache/rule-cache.js", () => ({
			RuleCache: class {
				get() {
					return null;
				}
				set() {}
			},
		}));

		const mod =
			await import("../../../../clients/dispatch/runners/tree-sitter.js");
		const runner = mod.default;
		expect(runner.id).toBe("tree-sitter");
		expect(runner.appliesTo).toContain("jsts");
		expect(runner.appliesTo).toContain("python");
		expect(runner.appliesTo).toContain("go");
		expect(runner.appliesTo).toContain("rust");
		expect(runner.appliesTo).toContain("ruby");
		expect(runner.appliesTo).toContain("cxx");
	});
});

describe("tree-sitter runner — skip paths", () => {
	it("skips when client is not available", async () => {
		const runner = await loadRunnerWithClient(false, false);
		const result = await runner.run(createCtx("/fake/file.ts") as any);
		expect(result.status).toBe("skipped");
		expect(result.diagnostics).toHaveLength(0);
		expect(result.semantic).toBe("none");
	});

	it("skips when client init fails", async () => {
		const runner = await loadRunnerWithClient(true, false);
		const result = await runner.run(createCtx("/fake/file.ts") as any);
		expect(result.status).toBe("skipped");
		expect(result.diagnostics).toHaveLength(0);
	});

	// `.md` has no tree-sitter grammar in the language registry. This used to
	// use `.java`, which #2424 wired to the java grammar as one of its reconciled
	// rows (the project scanner already resolved it; the shared ext->grammar map
	// did not). The runner's appliesTo never included the java kind, so nothing
	// but this direct call ever reached the skip path with a .java file.
	it("skips unsupported file extension", async () => {
		const runner = await loadRunnerWithClient(true, true);
		const result = await runner.run(createCtx("/fake/file.md") as any);
		expect(result.status).toBe("skipped");
	});

	it("returns no diagnostics when no rules dir exists", async () => {
		const runner = await loadRunnerWithClient(true, true);
		const ctx = createCtx("/fake/file.ts", "/nonexistent/cwd");
		const result = await runner.run(ctx as any);
		expect(["skipped", "succeeded"]).toContain(result.status);
		expect(result.diagnostics).toHaveLength(0);
	});
});

describe("tree-sitter runner — entity extraction skip threshold (#885)", () => {
	const fakeQuery = {
		id: "fake-rule",
		name: "fake-rule",
		severity: "warning",
		language: "typescript",
		message: "fake",
		query: "(identifier) @X",
		metavars: ["X"],
		has_fix: false,
		filePath: "rules/tree-sitter-queries/typescript/fake-rule.yml",
	};

	it("runs entity extraction once for edits at/over 5 changed lines", async () => {
		const { runner, recordEntitySnapshotDiff, runQueryOnFile } =
			await loadRunnerWithQueries([fakeQuery]);
		const ctx = {
			...createCtx("/fake/file.ts"),
			modifiedRanges: [{ start: 10, end: 14 }], // 5 changed lines
		};
		const result = await runner.run(ctx as any);
		expect(result.status).toBe("succeeded");
		expect(recordEntitySnapshotDiff).toHaveBeenCalledTimes(1);
		// Only entity queries use the per-rule client path now.
		expect(runQueryOnFile.mock.calls.length).toBeGreaterThan(0);
		for (const args of runQueryOnFile.mock.calls) {
			expect(args[0].id).toMatch(/^entity-/);
		}
	});
});

describe("tree-sitter runner — batched per-edit queries (#888)", () => {
	const fakeQuery = {
		id: "fake-rule",
		name: "fake-rule",
		severity: "warning",
		language: "typescript",
		message: "fake",
		query: "(identifier) @X",
		metavars: ["X"],
		has_fix: false,
		filePath: "rules/tree-sitter-queries/typescript/fake-rule.yml",
	};

	it("issues one runQueriesOnFile call with the per-rule cap", async () => {
		const { runner, runQueriesOnFile, runQueryOnFile } =
			await loadRunnerWithQueries([fakeQuery]);
		const ctx = {
			...createCtx("/fake/file.ts"),
			modifiedRanges: [{ start: 10, end: 10 }],
		};
		await runner.run(ctx as any);
		expect(runQueriesOnFile).toHaveBeenCalledTimes(1);
		expect(runQueriesOnFile.mock.calls[0][0]).toEqual([
			expect.objectContaining({ id: "fake-rule" }),
		]);
		expect(runQueriesOnFile.mock.calls[0][3]).toEqual({ maxResults: 10 });
		// Small edit: no entity walks either.
		expect(runQueryOnFile).not.toHaveBeenCalled();
	});

	it("skips a configured rule before the tree walk on an ignored path", async () => {
		const { runner, runQueriesOnFile } = await loadRunnerWithQueries([
			fakeQuery,
		]);
		const result = await runner.run({
			...createCtx("/fake/vendorish/file.ts", "/fake"),
			rulePolicy: { "fake-rule": { ignorePaths: ["vendorish/**"] } },
		} as any);
		// Every rule is filtered out for this path: the lane has nothing to check,
		// which it says as a stated skip, not as a file it checked clean (#5258).
		expect(result.status).toBe("skipped");
		expect(result.skipReason).toBe("no-files-matched");
		expect(reachedNoVerdict(result)).toBe(false);
		expect(runQueriesOnFile).not.toHaveBeenCalled();
	});

	it("interpolates double-brace capture placeholders in diagnostic messages", async () => {
		const query = {
			...fakeQuery,
			message: "Hallucinated import '{{NAME}}' from '{{MODULE}}'",
		};
		const { runner, runQueriesOnFile } = await loadRunnerWithQueries([query]);
		runQueriesOnFile.mockResolvedValueOnce([
			{
				queryDef: query,
				match: {
					line: 1,
					column: 1,
					captures: { NAME: "JSONResponse", MODULE: "django" },
					matchedText: "from django import JSONResponse",
					nodeType: "import_from_statement",
				},
			},
		]);

		const result = await runner.run({
			...createCtx("/fake/file.ts"),
			modifiedRanges: [{ start: 1, end: 1 }],
		} as any);

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]?.message).toBe(
			"Hallucinated import 'JSONResponse' from 'django'",
		);
	});

	// #5412: an `info` query finding is an advisory warning, the tier the CLI
	// runners and the ast-grep tier cells (#1777) give every non-error finding.
	// The tree-sitter mapping gave it `none`, which the warnings tally and the
	// actionable-warnings gate (`semantic === "warning"`) do not treat alike.
	it("gives an info-severity query finding the advisory warning semantic (#5412)", async () => {
		const query = {
			...fakeQuery,
			id: "fake-info",
			name: "fake-info",
			severity: "info",
		};
		const { runner, runQueriesOnFile } = await loadRunnerWithQueries([query]);
		runQueriesOnFile.mockResolvedValueOnce([
			{
				queryDef: query,
				match: {
					line: 1,
					column: 1,
					captures: {},
					matchedText: "import os",
					nodeType: "import_statement",
				},
			},
		]);

		const result = await runner.run({
			...createCtx("/fake/file.ts"),
			modifiedRanges: [{ start: 1, end: 1 }],
		} as any);

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]?.severity).toBe("info");
		expect(result.diagnostics[0]?.semantic).toBe("warning");
	});
});

/**
 * #3409: on a host whose runtime cannot resolve a bare package specifier, no
 * non-core grammar can be fetched, every parse of that language yields nothing,
 * and `runner_complete` recorded `status: "succeeded"` with `diagnostics: 0` —
 * byte-for-byte what a genuinely clean file records (the #1948 shape, in the
 * grammar domain). The recurrence these two pin: a zero-diagnostic run reported
 * as a pass without first asking whether the language was actually loaded.
 */
describe("tree-sitter runner — degraded grammar is not a clean file (#3409)", () => {
	const fakeQuery = {
		id: "fake-rule",
		name: "fake-rule",
		severity: "warning",
		language: "typescript",
		message: "fake",
		query: "(identifier) @X",
		metavars: ["X"],
		has_fix: false,
		filePath: "rules/tree-sitter-queries/typescript/fake-rule.yml",
	};

	it("does not claim success when the language's grammar never loaded", async () => {
		const { runner, runQueriesOnFile } = await loadRunnerWithQueries(
			[fakeQuery],
			{ languageLoaded: false },
		);
		runQueriesOnFile.mockResolvedValue([]);

		const result = await runner.run(createCtx("/fake/file.ts") as any);

		expect(result.status).toBe("skipped");
		expect(result.skipFault).toBe("did-not-run");
		expect(result.diagnostics).toHaveLength(0);
	});

	it("leaves a mid-run WASM abort to its own record instead of blaming the grammar", async () => {
		const { runner, runQueriesOnFile } = await loadRunnerWithQueries(
			[fakeQuery],
			{ languageLoaded: false, wasmAborted: true },
		);
		runQueriesOnFile.mockResolvedValue([]);

		const result = await runner.run(createCtx("/fake/file.ts") as any);

		// #402's `runtime_abort` record owns this case; reporting it as a missing
		// grammar would be the same misattribution #3409 is about. It is still no
		// check: the abort used to read as a clean success here, which the lane's
		// verdict seam refuses (#5258).
		expect(result.status).toBe("skipped");
		expect(result.skipFault).toBe("did-not-run");
		expect(reachedNoVerdict(result)).toBe(true);
	});

	it("still reports success for a genuinely clean file", async () => {
		const { runner, runQueriesOnFile } = await loadRunnerWithQueries([
			fakeQuery,
		]);
		runQueriesOnFile.mockResolvedValue([]);

		const result = await runner.run(createCtx("/fake/file.ts") as any);

		expect(result.status).toBe("succeeded");
		expect(result.diagnostics).toHaveLength(0);
	});

	// #4484 round 2. Recurrence: a query run that threw part way returned an
	// empty "succeeded", so a recorded tree-sitter blocker left the record.
	it("flags a rejected query run as reaching no verdict", async () => {
		const { runner, runQueriesOnFile } = await loadRunnerWithQueries([
			fakeQuery,
		]);
		runQueriesOnFile.mockRejectedValue(new Error("query batch failed"));

		const result = await runner.run(createCtx("/fake/file.ts") as any);

		expect(result.status).toBe("skipped");
		expect(result.skipFault).toBe("did-not-run");
		expect(reachedNoVerdict(result)).toBe(true);
	});

	describe("a rejected query run goes through the shared wasm classifier (#3605)", () => {
		const { WebAssembly } = globalThis as unknown as {
			WebAssembly: { RuntimeError: new (message: string) => Error };
		};

		async function abortedAfterRejection(error: Error): Promise<boolean> {
			const { runner, runQueriesOnFile } = await loadRunnerWithQueries([
				fakeQuery,
			]);
			runQueriesOnFile.mockRejectedValue(error);
			await runner.run(createCtx("/fake/file.ts") as any);
			const shared = await import("../../../../clients/tree-sitter-shared.js");
			const aborted = shared.isTreeSitterWasmAborted();
			shared._resetSharedTreeSitterClientForTests();
			return aborted;
		}

		it("poisons the runtime for an abort", async () => {
			expect(
				await abortedAfterRejection(
					new WebAssembly.RuntimeError("Aborted(OOM)"),
				),
			).toBe(true);
		});

		it("leaves the runtime alive for a trap", async () => {
			expect(
				await abortedAfterRejection(
					new WebAssembly.RuntimeError("table index is out of bounds"),
				),
			).toBe(false);
		});
	});
});
