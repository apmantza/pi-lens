import * as fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractForwardImports } from "../../clients/blocker-freshness.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import {
	_resetReviewGraphBuildAttemptsForTests,
	_setReviewGraphEntryBudgetForTests,
	buildOrUpdateGraph,
	clearGraphCache,
	clearReviewGraphWorkspaceCache,
	flushReviewGraphPersist,
	flushReviewGraphPersistsForExitForTests,
	flushReviewGraphPersistsForTests,
	getCachedReviewGraph,
	getGraphBuildInfoForGraph,
	getReviewGraphCacheIdentity,
	getLastReviewGraphBuildAttempt,
	getReviewGraphWorkerFallbackReasonForTests,
	GRAPH_PERSIST_MAX_ELEMENTS_DEFAULT,
	type GraphSeqHint,
	refreshReviewGraphPersistWorkerHeapStatistics,
	resetReviewGraphPersistWorkerForTests,
	terminateReviewGraphPersistWorkerForTests,
	waitForReviewGraphPersistsForTests,
} from "../../clients/review-graph/builder.js";
import { computeImpactCascade } from "../../clients/review-graph/service.js";
import { waitFor } from "./interleaving-kit.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";
import { collectMemorySampleSubsystems } from "../../clients/memory-sampler.js";
import {
	flushReviewGraphLogSync,
	logReviewGraph,
} from "../../clients/review-graph-logger.js";

vi.mock("../../clients/review-graph-logger.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../clients/review-graph-logger.js")
	>()),
	logReviewGraph: vi.fn(),
	flushReviewGraphLogSync: vi.fn(),
}));

// Circuit-breaker for the review-graph persist (#260): the whole-graph
// JSON.stringify on every edit turn spiked the host into a Zone OOM. These cover
// the two guards — element-count ceiling (skip) and debounce (coalesce/defer).

const cleanups: Array<() => void> = [];
afterEach(async () => {
	flushReviewGraphPersistsForTests(); // drain any pending debounced write/timer
	await waitForReviewGraphPersistsForTests();
	resetReviewGraphPersistWorkerForTests();
	while (cleanups.length) cleanups.pop()?.();
	clearReviewGraphWorkspaceCache();
	_resetReviewGraphBuildAttemptsForTests();
	_setReviewGraphEntryBudgetForTests();
	vi.clearAllMocks();
	// Restore the test-default synchronous persist + uncapped size.
	process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "0";
	delete process.env.PI_LENS_GRAPH_PERSIST_MAX_ELEMENTS;
	delete process.env.PI_LENS_REVIEW_GRAPH_MAX_FILES;
	delete process.env.PI_LENS_TEST_PERSIST_WORKER_DELAY_MS;
});

function makeEnv() {
	const env = setupTestEnvironment("pi-lens-graph-persist-");
	cleanups.push(env.cleanup);
	return env;
}

function cachePathFor(cwd: string): string {
	return path.join(getProjectDataDir(cwd), "cache", "review-graph.json.gz");
}

const resolverProjectFileCases: ReadonlyArray<{
	language: string;
	importer: string;
	importSource: string;
	exporter: string;
	exportSource: string;
	manifest: string;
	valid: string;
	invalid: string;
	initial?: Readonly<Record<string, string>>;
}> = [
	{
		language: "Dart",
		importer: "lib/a.dart",
		importSource: "import 'package:demo/b.dart';\nint a() => b();\n",
		exporter: "lib/b.dart",
		exportSource: "int b() => 1;\n",
		manifest: "pubspec.yaml",
		valid: "name: demo\n",
		invalid: "name: other\n",
	},
	{
		language: "Go",
		importer: "a.go",
		importSource:
			'package app\nimport "example.com/demo/value"\nvar A = value.B\n',
		exporter: "value/b.go",
		exportSource: "package value\nconst B = 1\n",
		manifest: "go.mod",
		valid: "module example.com/demo\n",
		invalid: "module example.com/other\n",
	},
	{
		language: "TypeScript",
		importer: "src/a.ts",
		importSource: 'import { b } from "@value";\nexport const a = b;\n',
		exporter: "src/b.ts",
		exportSource: "export const b = 1;\n",
		manifest: "tsconfig.json",
		valid: '{"compilerOptions":{"paths":{"@value":["./src/b.ts"]}}}',
		invalid: '{"compilerOptions":{"paths":{"@other":["./src/b.ts"]}}}',
	},
	{
		language: "TypeScript with inherited paths",
		importer: "src/a.ts",
		importSource: 'import { b } from "@value";\nexport const a = b;\n',
		exporter: "src/b.ts",
		exportSource: "export const b = 1;\n",
		initial: { "tsconfig.json": '{"extends":"./aliases.json"}' },
		manifest: "aliases.json",
		valid: '{"compilerOptions":{"paths":{"@value":["./src/b.ts"]}}}',
		invalid: '{"compilerOptions":{"paths":{"@other":["./src/b.ts"]}}}',
	},
	{
		language: "TypeScript with a new workspace member",
		importer: "src/a.ts",
		importSource: 'import { b } from "@scope/example";\nexport const a = b;\n',
		exporter: "src/b.ts",
		exportSource: "export const b = 1;\n",
		initial: { "package.json": '{"workspaces":["packages/*"]}' },
		manifest: "packages/example/package.json",
		valid: '{"name":"@scope/example","main":"../../src/b.ts"}',
		invalid: '{"name":"@scope/other","main":"../../src/b.ts"}',
	},
];

for (const tier of ["memory", "disk", "sequence"] as const) {
	describe(`project-file edits refresh ${tier} imports (#6726)`, () => {
		it.each(resolverProjectFileCases)(
			"refreshes $language edges without editing the importer",
			async (row) => {
				const { tmpDir } = makeEnv();
				for (const [file, content] of Object.entries(row.initial ?? {})) {
					createTempFile(tmpDir, file, content);
				}
				const importer = createTempFile(tmpDir, row.importer, row.importSource);
				const exporter = createTempFile(tmpDir, row.exporter, row.exportSource);
				const manifest = path.join(tmpDir, row.manifest);
				let seq = 0;
				const hint: GraphSeqHint | undefined =
					tier === "sequence"
						? {
								projectSeq: () => seq,
								getFilesChangedSince: () => [manifest],
							}
						: undefined;
				const check = async (present: boolean) => {
					const graph = await buildOrUpdateGraph(
						tmpDir,
						[exporter],
						new FactStore(),
						hint,
					);
					const from = graph.fileNodes.get(normalizeMapKey(importer));
					const to = graph.fileNodes.get(normalizeMapKey(exporter));
					expect(from).toBeDefined();
					expect(to).toBeDefined();
					const imports = graph.edgesByFrom.get(from ?? "") ?? [];
					expect(
						imports.some((edge) => edge.kind === "imports" && edge.to === to),
					).toBe(present);
					if (tier === "disk") {
						flushReviewGraphPersistsForTests();
						await waitForReviewGraphPersistsForTests();
						expect(fs.existsSync(cachePathFor(tmpDir))).toBe(true);
						clearReviewGraphWorkspaceCache(tmpDir);
					}
					seq++;
				};
				await check(false);
				createTempFile(tmpDir, row.manifest, row.valid);
				await check(true);
				fs.writeFileSync(manifest, row.invalid);
				await check(false);
				fs.writeFileSync(manifest, row.valid);
				await check(true);
				fs.unlinkSync(manifest);
				await check(false);
			},
		);
	});
}

const examplePackage = '{"name":"@scope/example","main":"../../src/b.ts"}';
const otherPackage = '{"name":"@scope/other","main":"../../src/b.ts"}';

it.each([
	{
		label: "the root workspace globs change",
		initialMember: examplePackage,
		file: "package.json",
		content: '{"workspaces":["other/*"]}',
		resolved: false,
	},
	{
		label: "a workspace member changes its package name",
		initialMember: otherPackage,
		file: "packages/member/package.json",
		content: examplePackage,
		resolved: true,
	},
	{
		label: "a manifest appears in a new member directory",
		initialMember: otherPackage,
		file: "packages/added/package.json",
		content: examplePackage,
		resolved: true,
	},
	{
		label: "a previously absent pnpm workspace takes precedence",
		initialMember: examplePackage,
		file: "pnpm-workspace.yaml",
		content: "packages:\n  - other/*\n",
		resolved: false,
	},
])(
	"refreshes the first incremental workspace import when $label (#6726)",
	async (row) => {
		const { tmpDir } = makeEnv();
		createTempFile(tmpDir, "package.json", '{"workspaces":["packages/*"]}');
		createTempFile(tmpDir, "packages/member/package.json", row.initialMember);
		createTempFile(tmpDir, "other/member/package.json", otherPackage);
		const importer = createTempFile(
			tmpDir,
			"src/a.ts",
			"export const a = 1;\n",
		);
		const exporter = createTempFile(
			tmpDir,
			"src/b.ts",
			"export const b = 2;\n",
		);
		const facts = new FactStore();
		const initial = await buildOrUpdateGraph(tmpDir, [importer], facts);
		// The cascade path discovers workspaces even though neither source file
		// has a bare import yet. Keep this cache warm for the next graph build.
		computeImpactCascade(initial, exporter, tmpDir);
		createTempFile(tmpDir, row.file, row.content);
		fs.writeFileSync(
			importer,
			'import { b } from "@scope/example";\nexport const a = b;\n',
		);

		const graph = await buildOrUpdateGraph(tmpDir, [importer], facts);
		expect(getGraphBuildInfoForGraph(graph).mode).toBe("incremental");
		const from = graph.fileNodes.get(normalizeMapKey(importer));
		const to = graph.fileNodes.get(normalizeMapKey(exporter));
		expect(from).toBeDefined();
		expect(to).toBeDefined();
		expect(
			graph.edgesByFrom
				.get(from ?? "")
				?.some((edge) => edge.kind === "imports" && edge.to === to) ?? false,
		).toBe(row.resolved);
	},
);

it("refreshes a newly created ancestor tsconfig after an untracked miss (#6726)", async () => {
	const { tmpDir } = makeEnv();
	const importer = createTempFile(tmpDir, "src/a.ts", "export const a = 1;\n");
	const exporter = createTempFile(tmpDir, "src/b.ts", "export const b = 2;\n");
	const facts = new FactStore();
	await buildOrUpdateGraph(tmpDir, [importer], facts);
	fs.writeFileSync(
		importer,
		'import { b } from "@value";\nexport const a = b;\n',
	);
	// Keep the miss inside the ordinary walk's freshness window. Advance the
	// parent directory's mtime explicitly on filesystems with coarse stamps.
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
	try {
		expect(await extractForwardImports(tmpDir, importer)).toMatchObject({
			targets: [],
			unresolved: ["@value"],
			complete: true,
		});
		const rootBefore = fs.statSync(tmpDir);
		createTempFile(
			tmpDir,
			"tsconfig.json",
			'{"compilerOptions":{"paths":{"@value":["./src/b.ts"]}}}',
		);
		fs.utimesSync(
			tmpDir,
			rootBefore.atime,
			(rootBefore.mtimeMs + 10_000) / 1000,
		);

		for (const mode of ["incremental", "cached"]) {
			const graph = await buildOrUpdateGraph(tmpDir, [importer], facts);
			expect(getGraphBuildInfoForGraph(graph).mode).toBe(mode);
			const from = graph.fileNodes.get(normalizeMapKey(importer));
			const to = graph.fileNodes.get(normalizeMapKey(exporter));
			expect(from).toBeDefined();
			expect(to).toBeDefined();
			expect(graph.edgesByFrom.get(from ?? "")).toContainEqual(
				expect.objectContaining({ kind: "imports", to }),
			);
		}
	} finally {
		clock.mockRestore();
	}
});

it("keeps the build and cache identity over a touch and changes both with the content (#6726)", async () => {
	// Recurrence: a stat-only stamp made every touch a full build, and a cache
	// identity without the project files served results from before an edit.
	const { tmpDir } = makeEnv();
	const importer = createTempFile(tmpDir, "src/a.ts", "export const a = 1;\n");
	const config = createTempFile(
		tmpDir,
		"tsconfig.json",
		'{"compilerOptions":{"paths":{"@b":["./src/b.ts"]}}}',
	);
	createTempFile(tmpDir, "src/b.ts", "import '@b';\nexport const b = 2;\n");
	const facts = new FactStore();
	const build = async () => {
		const graph = await buildOrUpdateGraph(tmpDir, [importer], facts);
		return {
			mode: getGraphBuildInfoForGraph(graph).mode,
			identity: getReviewGraphCacheIdentity(tmpDir, graph)?.signature,
		};
	};
	const cold = await build();

	const later = new Date(Date.now() + 5_000);
	fs.utimesSync(config, later, later);
	expect(await build()).toEqual({ mode: "cached", identity: cold.identity });

	fs.writeFileSync(
		config,
		'{"compilerOptions":{"paths":{"@c":["./src/b.ts"]}}}',
	);
	const changed = await build();
	expect(changed.mode).toBe("full");
	expect(changed.identity).not.toBe(cold.identity);
});

/**
 * Wait for the graph persist to land on disk. Shape 86 (#4865): this was a
 * 20 x 25 ms turn count that holds idle and runs out under CPU load; the same
 * wall clock is now a `waitFor` deadline that follows
 * `PI_LENS_TEST_TIMEOUT_SCALE` and names its caller when it gives up.
 */
async function waitForFile(p: string, timeoutMs = 500): Promise<boolean> {
	return waitFor(() => fs.existsSync(p), Boolean, {
		timeoutMs,
		intervalMs: 25,
	});
}

describe("review-graph persist circuit-breaker (#260)", () => {
	it("does not re-normalize a warm graph's persisted source paths (#2072 AC1)", async () => {
		const env = makeEnv();
		try {
			const source = createTempFile(
				env.tmpDir,
				"src/warm.ts",
				"export const warm = 1;\n",
			);
			await buildOrUpdateGraph(env.tmpDir, [], new FactStore());
			flushReviewGraphPersistsForTests();
			await waitForReviewGraphPersistsForTests();
			fs.writeFileSync(source, "export const warm = 2;\n");
			const realpath = fs.realpathSync.native;
			const realpathNative = vi.spyOn(fs.realpathSync, "native");
			const stacks: string[] = [];
			realpathNative.mockImplementation((...args) => {
				stacks.push(new Error().stack ?? "");
				return realpath(...args);
			});
			realpathNative.mockClear();
			await buildOrUpdateGraph(
				env.tmpDir,
				[path.resolve(source)],
				new FactStore(),
			);
			expect(
				stacks.filter((stack) => stack.includes("countRetainedSourceFiles")),
			).toHaveLength(0);
			realpathNative.mockRestore();
		} finally {
			env.cleanup();
		}
	}, 30_000);

	it("preserves mixed-case source coverage in a persisted graph (#2072 F2/F3 AC3)", async () => {
		const env = makeEnv();
		try {
			createTempFile(env.tmpDir, "src/MiXeD.ts", "export const mixed = 1;\n");
			createTempFile(env.tmpDir, "src/other.ts", "export const other = 2;\n");
			const built = await buildOrUpdateGraph(env.tmpDir, [], new FactStore());
			flushReviewGraphPersistsForTests();
			await waitForReviewGraphPersistsForTests();
			const raw = JSON.parse(
				gunzipSync(fs.readFileSync(cachePathFor(env.tmpDir))).toString("utf-8"),
			);
			expect(raw.coverage).toEqual(
				expect.objectContaining({
					partial: false,
					totalFiles: built.fileNodes.size,
					persistedFiles: built.fileNodes.size,
				}),
			);
			expect(raw.fileSignatures).toEqual(
				expect.arrayContaining(
					[...built.fileNodes.keys()].map((filePath) =>
						expect.arrayContaining([filePath]),
					),
				),
			);
		} finally {
			env.cleanup();
		}
	});
	it("defaults to the measured 500,000-element ceiling (#936)", () => {
		expect(GRAPH_PERSIST_MAX_ELEMENTS_DEFAULT).toBe(500_000);
	});
	it("memory samples observe and clear the real persist-worker heap slot (#4129)", async () => {
		const env = makeEnv();
		createTempFile(env.tmpDir, "src/a.ts", "export const a = 1;\n");
		try {
			expect(
				collectMemorySampleSubsystems(null).persistWorkers.reviewGraph,
			).toBeNull();
			await buildOrUpdateGraph(env.tmpDir, [], new FactStore());
			await waitForReviewGraphPersistsForTests();
			// The worker answers asynchronously. Await that answer, never a
			// count of ticks: CI shard 3 (job 113054297476) went red when 20
			// setImmediate turns ran out before the worker's reply landed.
			await refreshReviewGraphPersistWorkerHeapStatistics();
			const sampled =
				collectMemorySampleSubsystems(null).persistWorkers.reviewGraph;
			expect(sampled?.heapUsedBytes).toBeGreaterThan(0);
			await terminateReviewGraphPersistWorkerForTests();
			expect(
				collectMemorySampleSubsystems(null).persistWorkers.reviewGraph,
			).toBeNull();
		} finally {
			env.cleanup();
		}
	});

	it("drops a persist-worker heap reading that lands after the worker exited (#4129)", async () => {
		// Recurrence: under 24 busy loops this file's slot case read a non-null
		// reading after terminate() in 5 of 20 runs: the sampler's
		// fire-and-forget refresh landed after the exit clear. The answer is
		// held here so it lands after the clear every time.
		const env = makeEnv();
		createTempFile(env.tmpDir, "src/a.ts", "export const a = 1;\n");
		let captured: Worker | undefined;
		const realPost = Worker.prototype.postMessage;
		const postSpy = vi
			.spyOn(Worker.prototype, "postMessage")
			.mockImplementation(function (
				this: Worker,
				...args: Parameters<Worker["postMessage"]>
			) {
				captured = this;
				return realPost.apply(this, args);
			});
		try {
			await buildOrUpdateGraph(env.tmpDir, [], new FactStore());
			await waitForReviewGraphPersistsForTests();
			const worker = captured!;
			const reading = await worker.getHeapStatistics();
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			worker.getHeapStatistics = () => held.then(() => reading);
			const refresh = refreshReviewGraphPersistWorkerHeapStatistics();
			await terminateReviewGraphPersistWorkerForTests();
			release();
			await refresh;
			expect(
				collectMemorySampleSubsystems(null).persistWorkers.reviewGraph,
			).toBeNull();
		} finally {
			postSpy.mockRestore();
			env.cleanup();
		}
	});

	it("entry-budget truncation remains visibly partial through persistence", async () => {
		const env = makeEnv();
		createTempFile(env.tmpDir, "src/a.ts", "export const a = 1;\n");
		createTempFile(env.tmpDir, "src/b.ts", "export const b = 2;\n");
		_setReviewGraphEntryBudgetForTests(2);

		const built = await buildOrUpdateGraph(env.tmpDir, [], new FactStore());
		await waitForReviewGraphPersistsForTests();

		expect(built.persistCoverage).toEqual(
			expect.objectContaining({
				partial: true,
				sourceFilesTruncated: true,
				totalFiles: expect.any(Number),
				persistedFiles: expect.any(Number),
			}),
		);
		const success = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.find((entry) => entry.phase === "persist_succeeded");
		expect(success?.observability?.graph?.persistCoverage).toEqual(
			expect.objectContaining({ partial: true, sourceFilesTruncated: true }),
		);
		const partial = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.find((entry) => entry.phase === "persist_partial");
		expect(partial?.reason).toBe("source_walk_entry_budget");
	});

	it("overlapping builds use each returned graph's skip outcome", async () => {
		const env = makeEnv();
		const files: string[] = [];
		for (let i = 0; i < 20; i++) {
			files.push(
				createTempFile(
					env.tmpDir,
					`src/file-${i}.ts`,
					`export const value${i} = ${i};\n`,
				),
			);
		}
		process.env.PI_LENS_REVIEW_GRAPH_MAX_FILES = "1000";
		const fullBuild = buildOrUpdateGraph(
			env.tmpDir,
			[files[0]],
			new FactStore(),
		);
		process.env.PI_LENS_REVIEW_GRAPH_MAX_FILES = "2";
		const skippedBuild = buildOrUpdateGraph(
			env.tmpDir,
			[files[1]],
			new FactStore(),
		);
		await Promise.all([fullBuild, skippedBuild]);

		const entries = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry);
		expect(
			entries.some(
				(entry) =>
					entry.phase === "build_succeeded" &&
					entry.observability?.graph?.mode === "full",
			),
		).toBe(true);
		expect(
			entries.some(
				(entry) =>
					entry.phase === "build_skipped" && entry.reason === "too_many_files",
			),
		).toBe(true);
		const fullSuccess = entries.find(
			(entry) =>
				entry.phase === "build_succeeded" &&
				entry.observability?.graph?.mode === "full",
		);
		expect(fullSuccess?.reason).toBeUndefined();
		// The newer skipped attempt remains the project-report truth source even
		// when the older full build finishes afterward.
		expect(getLastReviewGraphBuildAttempt(env.tmpDir)).toMatchObject({
			outcome: "skipped",
		});
	});

	// Recurrence: AGENTS.md shape 83. `graphPersistMaxElements` spelled the
	// positive-finite guard by hand beside `toPositiveFinite`; a knob value that
	// is not a positive number must read as the default cap, not cap the graph.
	it.each(["0", "-1", "abc", ""])(
		"size cap: PI_LENS_GRAPH_PERSIST_MAX_ELEMENTS=%j reads as the default cap",
		async (value) => {
			const env = makeEnv();
			createTempFile(
				env.tmpDir,
				"a.ts",
				"export function foo() {\n  return 1;\n}\n",
			);
			createTempFile(
				env.tmpDir,
				"b.ts",
				'import { foo } from "./a.js";\nexport const r = foo();\n',
			);
			const cachePath = cachePathFor(env.tmpDir);
			process.env.PI_LENS_GRAPH_PERSIST_MAX_ELEMENTS = value;

			await buildOrUpdateGraph(
				env.tmpDir,
				[path.join(env.tmpDir, "a.ts"), path.join(env.tmpDir, "b.ts")],
				new FactStore(),
			);
			flushReviewGraphPersistsForTests();
			expect(await waitForFile(cachePath)).toBe(true);
			await waitForReviewGraphPersistsForTests();
			const raw = JSON.parse(
				gunzipSync(fs.readFileSync(cachePath)).toString("utf-8"),
			);
			expect(raw.coverage.partial).not.toBe(true);
			expect(raw.coverage.cap).toBe(GRAPH_PERSIST_MAX_ELEMENTS_DEFAULT);
		},
	);

	it("size cap: persists an honestly-marked useful partial graph", async () => {
		const env = makeEnv();
		createTempFile(env.tmpDir, "a.test.ts", "export const fixtureOnly = 1;\n");
		createTempFile(
			env.tmpDir,
			"a.ts",
			'import "./a.test.js";\nexport function foo() {\n  return 1;\n}\n',
		);
		createTempFile(
			env.tmpDir,
			"b.ts",
			'import { foo } from "./a.js";\nexport const r = foo();\n',
		);
		const cachePath = cachePathFor(env.tmpDir);
		// A two-file project is well above 1 element (file + symbol nodes + edges).
		process.env.PI_LENS_GRAPH_PERSIST_MAX_ELEMENTS = "4";

		const built = await buildOrUpdateGraph(
			env.tmpDir,
			[path.join(env.tmpDir, "a.ts"), path.join(env.tmpDir, "b.ts")],
			new FactStore(),
		);
		flushReviewGraphPersistsForTests();
		expect(await waitForFile(cachePath)).toBe(true);
		await waitForReviewGraphPersistsForTests();
		const raw = JSON.parse(
			gunzipSync(fs.readFileSync(cachePath)).toString("utf-8"),
		);
		expect(raw.coverage).toEqual(
			expect.objectContaining({
				partial: true,
				cap: 4,
				totalNodes: built.nodes.size,
				totalEdges: built.edges.length,
				persistedNodes: raw.nodes.length,
				persistedEdges: raw.edges.length,
				totalFiles: 2,
				persistedFiles: expect.any(Number),
			}),
		);
		expect(raw.coverage.persistedFiles).toBeLessThanOrEqual(
			raw.coverage.totalFiles,
		);
		expect(raw.nodes.length + raw.edges.length).toBeLessThanOrEqual(4);
		expect(raw.nodes.length).toBeGreaterThan(0);
		expect(
			raw.nodes.some(
				([, node]: [string, { filePath?: string }]) =>
					node.filePath?.endsWith("/a.ts") || node.filePath?.endsWith("\\a.ts"),
			),
		).toBe(true);
		const attempt = getLastReviewGraphBuildAttempt(env.tmpDir);
		expect(attempt).toMatchObject({ outcome: "succeeded" });
		expect(attempt?.reason).toMatch(
			/persisted partial review graph \(\d+\/\d+ elements/,
		);
		const entries = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry);
		const partial = entries.find((entry) => entry.phase === "persist_partial");
		expect(partial?.observability).toEqual({
			graph: expect.objectContaining({
				sourceFiles: 2,
				persistCoverage: expect.objectContaining({
					partial: true,
					totalNodes: built.nodes.size,
					totalEdges: built.edges.length,
				}),
			}),
			persistence: expect.objectContaining({ status: "scheduled" }),
		});
		const success = entries.find(
			(entry) => entry.phase === "persist_succeeded",
		);
		expect(success?.observability?.graph?.persistCoverage).toEqual(
			expect.objectContaining({
				partial: true,
				totalNodes: built.nodes.size,
				totalEdges: built.edges.length,
			}),
		);
	});

	it("round-trips partial coverage without presenting it as complete", async () => {
		const env = makeEnv();
		createTempFile(
			env.tmpDir,
			"hot.ts",
			"export function hot() { return 1 }\n",
		);
		createTempFile(
			env.tmpDir,
			"user.ts",
			'import { hot } from "./hot.js";\nexport const used = hot();\n',
		);
		process.env.PI_LENS_GRAPH_PERSIST_MAX_ELEMENTS = "4";
		const built = await buildOrUpdateGraph(
			env.tmpDir,
			[path.join(env.tmpDir, "hot.ts"), path.join(env.tmpDir, "user.ts")],
			new FactStore(),
		);
		flushReviewGraphPersistsForTests();
		await waitForReviewGraphPersistsForTests();

		clearReviewGraphWorkspaceCache(env.tmpDir);
		const loaded = getCachedReviewGraph(env.tmpDir);
		expect(loaded?.persistCoverage).toMatchObject({
			partial: true,
			cap: 4,
			totalNodes: built.nodes.size,
			totalEdges: built.edges.length,
		});
		expect(loaded?.persistCoverage?.persistedNodes).toBe(loaded?.nodes.size);
		expect(loaded?.persistCoverage?.persistedEdges).toBe(loaded?.edges.length);
		expect(
			(loaded?.nodes.size ?? 0) + (loaded?.edges.length ?? 0),
		).toBeLessThanOrEqual(4);
	});

	it("a partial cached graph never seeds a build (no silent-partial, no laundering; #936 review)", async () => {
		const env = makeEnv();
		createTempFile(
			env.tmpDir,
			"hot.ts",
			"export function hot() { return 1 }\n",
		);
		createTempFile(
			env.tmpDir,
			"user.ts",
			'import { hot } from "./hot.js";\nexport const used = hot();\n',
		);
		const files = [
			path.join(env.tmpDir, "hot.ts"),
			path.join(env.tmpDir, "user.ts"),
		];
		process.env.PI_LENS_GRAPH_PERSIST_MAX_ELEMENTS = "4";
		const built = await buildOrUpdateGraph(env.tmpDir, files, new FactStore());
		flushReviewGraphPersistsForTests();
		await waitForReviewGraphPersistsForTests();

		// A read consumer (symbol search / project report) warms the SHARED
		// in-memory cache with the partial snapshot via getCachedReviewGraph.
		clearReviewGraphWorkspaceCache(env.tmpDir);
		const partial = getCachedReviewGraph(env.tmpDir);
		expect(partial?.persistCoverage?.partial).toBe(true); // precondition

		// A build now shares that poisoned cache. It MUST NOT reuse or extend the
		// partial graph: the returned session graph must be the COMPLETE freshly
		// built graph (full node/edge count, no coverage marker), never the
		// capped-away partial served as authoritative.
		const rebuilt = await buildOrUpdateGraph(
			env.tmpDir,
			files,
			new FactStore(),
		);
		expect(rebuilt.persistCoverage).toBeUndefined();
		expect(rebuilt.nodes.size).toBe(built.nodes.size);
		expect(rebuilt.edges.length).toBe(built.edges.length);

		// And the on-disk snapshot stays honestly partial — an incremental
		// extension of the partial base would have re-persisted it as
		// partial:false, laundering it into a "complete" snapshot forever.
		flushReviewGraphPersistsForTests();
		await waitForReviewGraphPersistsForTests();
		const raw = JSON.parse(
			gunzipSync(fs.readFileSync(cachePathFor(env.tmpDir))).toString("utf-8"),
		);
		expect(raw.coverage?.partial).toBe(true);
	});

	it("size cap: writes normally when under the ceiling", async () => {
		const env = makeEnv();
		createTempFile(
			env.tmpDir,
			"a.ts",
			"export function foo() {\n  return 1;\n}\n",
		);
		const cachePath = cachePathFor(env.tmpDir);
		process.env.PI_LENS_GRAPH_PERSIST_MAX_ELEMENTS = "1000000";

		await buildOrUpdateGraph(
			env.tmpDir,
			[path.join(env.tmpDir, "a.ts")],
			new FactStore(),
		);
		flushReviewGraphPersistsForTests();
		expect(await waitForFile(cachePath)).toBe(true);
	});

	// Recurrence: #4907 round 3. `PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS` reached the
	// persist timer with no ceiling, so a 30-day debounce wrote the graph after
	// 1 ms, on every build.
	it("debounce: a thirty-day value is armed at the timer ceiling", async () => {
		const env = makeEnv();
		createTempFile(env.tmpDir, "a.ts", "export const a = 1;\n");
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "2592000000";
		const real = globalThis.setTimeout;
		const delays: number[] = [];
		const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: () => void,
			ms?: number,
		) => {
			delays.push(Number(ms));
			return real(handler, ms);
		}) as unknown as typeof setTimeout);
		try {
			await buildOrUpdateGraph(
				env.tmpDir,
				[path.join(env.tmpDir, "a.ts")],
				new FactStore(),
			);
		} finally {
			spy.mockRestore();
		}

		expect(delays).toContain(2_147_483_647);
		expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
	});

	it("debounce: defers the write until the quiet window / flush", async () => {
		const env = makeEnv();
		createTempFile(
			env.tmpDir,
			"a.ts",
			"export function foo() {\n  return 1;\n}\n",
		);
		const cachePath = cachePathFor(env.tmpDir);
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "100000"; // effectively never

		const built = await buildOrUpdateGraph(
			env.tmpDir,
			[path.join(env.tmpDir, "a.ts")],
			new FactStore(),
		);
		const entries = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry);
		const started = entries.find((entry) => entry.phase === "build_started");
		const scheduled = entries.find(
			(entry) => entry.phase === "persist_scheduled",
		);
		expect(started?.observability?.graph).toEqual(
			expect.objectContaining({
				buildId: expect.any(Number),
				nodes: 0,
				edges: 0,
			}),
		);
		expect(scheduled?.observability).toEqual({
			graph: expect.objectContaining({
				graphGeneration: built.buildGeneration,
				builtAt: built.builtAt,
				sourceFiles: 1,
				nodes: built.nodes.size,
				edges: built.edges.length,
			}),
			persistence: expect.objectContaining({
				generation: expect.any(Number),
				attemptId: expect.any(Number),
				status: "scheduled",
			}),
		});
		expect(JSON.stringify(scheduled?.observability)).not.toContain(
			"export function",
		);
		expect(JSON.stringify(scheduled?.observability)).not.toContain(env.tmpDir);
		await new Promise((r) => setTimeout(r, 60));
		// Scheduled but not yet flushed → no file on disk.
		expect(fs.existsSync(cachePath)).toBe(false);

		flushReviewGraphPersistsForTests();
		expect(await waitForFile(cachePath)).toBe(true);
		const succeeded = vi
			.mocked(logReviewGraph)
			.mock.calls.find(([entry]) => entry.phase === "persist_succeeded")?.[0];
		expect(succeeded?.observability?.persistence).toEqual(
			expect.objectContaining({ status: "succeeded" }),
		);
		expect(succeeded?.observability?.persistence?.generation).toBe(
			scheduled?.observability?.persistence?.generation,
		);
		expect(succeeded?.durationMs).toEqual(expect.any(Number));
		expect(succeeded?.serializeMs).toEqual(expect.any(Number));
		expect(succeeded?.writeMs).toEqual(expect.any(Number));
		const completed = vi
			.mocked(logReviewGraph)
			.mock.calls.find(([entry]) => entry.phase === "build_succeeded")?.[0];
		expect(completed?.observability?.graph).toEqual(
			expect.objectContaining({
				buildId: started?.observability?.graph?.buildId,
				graphGeneration: built.buildGeneration,
				builtAt: built.builtAt,
				nodes: built.nodes.size,
				edges: built.edges.length,
			}),
		);
	});

	it("records debounce coalescing and the superseded persistence generation", async () => {
		const env = makeEnv();
		const first = createTempFile(env.tmpDir, "a.ts", "export const a = 1;\n");
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "100000";
		await buildOrUpdateGraph(env.tmpDir, [first], new FactStore());
		const second = createTempFile(env.tmpDir, "b.ts", "export const b = 2;\n");
		await buildOrUpdateGraph(env.tmpDir, [first, second], new FactStore());
		const scheduled = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.filter((entry) => entry.phase === "persist_scheduled");
		expect(scheduled).toHaveLength(2);
		const firstPersistence = scheduled[0].observability?.persistence;
		const secondPersistence = scheduled[1].observability?.persistence;
		expect(secondPersistence).toEqual(
			expect.objectContaining({
				status: "scheduled",
				coalesced: true,
				supersededGeneration: firstPersistence?.generation,
				reason: "debounced_coalescing",
			}),
		);
		const superseded = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.find(
				(entry) =>
					entry.phase === "persist_skipped" &&
					entry.observability?.persistence?.generation ===
						firstPersistence?.generation,
			);
		expect(superseded?.observability?.persistence).toEqual(
			expect.objectContaining({
				status: "superseded",
				supersededByGeneration: secondPersistence?.generation,
				reason: "newer_generation_scheduled",
			}),
		);
		flushReviewGraphPersistsForTests();
		await waitForReviewGraphPersistsForTests();
		const success = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.find((entry) => entry.phase === "persist_succeeded");
		expect(success?.observability?.persistence?.generation).toBe(
			secondPersistence?.generation,
		);
	});

	it("correlates build mode with each returned graph across workspaces", async () => {
		const incrementalEnv = makeEnv();
		const fullEnv = makeEnv();
		const incrementalPath = createTempFile(
			incrementalEnv.tmpDir,
			"a.ts",
			"export const before = 1;\n",
		);
		const fullPath = createTempFile(
			fullEnv.tmpDir,
			"b.ts",
			"export const full = 2;\n",
		);
		const incrementalFacts = new FactStore();
		await buildOrUpdateGraph(
			incrementalEnv.tmpDir,
			[incrementalPath],
			incrementalFacts,
		);
		createTempFile(incrementalEnv.tmpDir, "a.ts", "export const after = 3;\n");
		clearGraphCache();
		vi.mocked(logReviewGraph).mockClear();

		await Promise.all([
			buildOrUpdateGraph(
				incrementalEnv.tmpDir,
				[incrementalPath],
				incrementalFacts,
			),
			buildOrUpdateGraph(fullEnv.tmpDir, [fullPath], new FactStore()),
		]);

		const successes = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.filter((entry) => entry.phase === "build_succeeded");
		const incrementalSuccess = successes.find(
			(entry) =>
				path.resolve(entry.cwd) === path.resolve(incrementalEnv.tmpDir),
		);
		const fullSuccess = successes.find(
			(entry) => path.resolve(entry.cwd) === path.resolve(fullEnv.tmpDir),
		);
		expect(incrementalSuccess?.observability?.graph?.mode).toBe("incremental");
		expect(fullSuccess?.observability?.graph?.mode).toBe("full");
	});

	it("uses the build-start sequence in build_succeeded telemetry", async () => {
		const env = makeEnv();
		const sourcePath = createTempFile(
			env.tmpDir,
			"a.ts",
			"export const value = 1;\n",
		);
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "100000";
		let projectSeq = 10;
		const seqHint: GraphSeqHint = {
			projectSeq: () => projectSeq,
			getFilesChangedSince: () => [],
		};

		const build = buildOrUpdateGraph(
			env.tmpDir,
			[sourcePath],
			new FactStore(),
			seqHint,
		);
		projectSeq = 11;
		await build;

		const succeeded = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.find((entry) => entry.phase === "build_succeeded");
		expect(succeeded?.observability?.graph?.projectSeq).toBe(10);
	});

	it("flushes exit-hook lifecycle events after forced persistence", async () => {
		const env = makeEnv();
		const sourcePath = createTempFile(
			env.tmpDir,
			"a.ts",
			"export const exitFlush = 1;\n",
		);
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "100000";
		await buildOrUpdateGraph(env.tmpDir, [sourcePath], new FactStore());

		flushReviewGraphPersistsForExitForTests();
		expect(vi.mocked(flushReviewGraphLogSync)).toHaveBeenCalled();
		const success = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.find(
				(entry) =>
					entry.phase === "persist_succeeded" &&
					entry.observability?.persistence?.reason === "exit_flush",
			);
		expect(success).toBeDefined();
	});

	it("does not fall back an older worker generation after a newer one is scheduled", async () => {
		const env = makeEnv();
		const first = createTempFile(env.tmpDir, "a.ts", "export const a = 1;\n");
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "0";
		process.env.PI_LENS_TEST_PERSIST_WORKER_DELAY_MS = "10000";
		await buildOrUpdateGraph(env.tmpDir, [first], new FactStore());
		const second = createTempFile(env.tmpDir, "b.ts", "export const b = 2;\n");
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "100000";
		await buildOrUpdateGraph(env.tmpDir, [first, second], new FactStore());
		await terminateReviewGraphPersistWorkerForTests();
		await waitForReviewGraphPersistsForTests();
		const skipped = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.find(
				(entry) =>
					entry.phase === "persist_skipped" &&
					entry.reason === "superseded" &&
					entry.observability?.persistence?.reason ===
						"worker_death_after_newer_generation",
			);

		expect(skipped?.observability?.persistence).toEqual(
			expect.objectContaining({
				status: "superseded",
				reason: "worker_death_after_newer_generation",
				workerStarted: true,
			}),
		);
		expect(
			vi
				.mocked(logReviewGraph)
				.mock.calls.some(
					([entry]) =>
						entry.phase === "worker_fallback" &&
						entry.observability?.persistence?.generation ===
							skipped?.observability?.persistence?.generation,
				),
		).toBe(false);
		flushReviewGraphPersistsForTests();
		await waitForReviewGraphPersistsForTests();
	});

	it("worker gzip round-trips through the load path", async () => {
		const env = makeEnv();
		createTempFile(
			env.tmpDir,
			"a.ts",
			"export function alpha() { return 1 }\nexport const beta = alpha();\n",
		);
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "0";
		const built = await buildOrUpdateGraph(
			env.tmpDir,
			[path.join(env.tmpDir, "a.ts")],
			new FactStore(),
		);
		await waitForReviewGraphPersistsForTests();
		expect(fs.readFileSync(cachePathFor(env.tmpDir)).subarray(0, 2)).toEqual(
			Buffer.from([0x1f, 0x8b]),
		);

		clearReviewGraphWorkspaceCache(env.tmpDir);
		const loaded = getCachedReviewGraph(env.tmpDir);
		expect(loaded?.nodes.size).toBe(built.nodes.size);
		expect(loaded?.edges).toEqual(built.edges);
	});

	it("loads a legacy uncompressed v7 snapshot when gzip is absent", async () => {
		const env = makeEnv();
		createTempFile(env.tmpDir, "legacy.ts", "export const legacy = 1;\n");
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "100000";
		await buildOrUpdateGraph(
			env.tmpDir,
			[path.join(env.tmpDir, "legacy.ts")],
			new FactStore(),
		);
		flushReviewGraphPersistsForTests();
		const gzipPath = cachePathFor(env.tmpDir);
		const legacyPath = path.join(path.dirname(gzipPath), "review-graph.json");
		fs.writeFileSync(legacyPath, gunzipSync(fs.readFileSync(gzipPath)));
		fs.rmSync(gzipPath);
		clearReviewGraphWorkspaceCache(env.tmpDir);

		expect(getCachedReviewGraph(env.tmpDir)?.nodes.size).toBeGreaterThan(0);
	});

	it("sync flush supersedes an older in-flight worker generation", async () => {
		const env = makeEnv();
		const sourcePath = createTempFile(
			env.tmpDir,
			"a.ts",
			"export const oldValue = 1;\n",
		);
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "0";
		const oldGraph = await buildOrUpdateGraph(
			env.tmpDir,
			[sourcePath],
			new FactStore(),
		);
		const oldNodeCount = oldGraph.nodes.size;
		const secondPath = createTempFile(
			env.tmpDir,
			"b.ts",
			"export const newValue = 2;\n",
		);
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "100000";
		const newGraph = await buildOrUpdateGraph(
			env.tmpDir,
			[sourcePath, secondPath],
			new FactStore(),
		);
		expect(newGraph.nodes.size).toBeGreaterThan(oldNodeCount);
		expect(flushReviewGraphPersist(env.tmpDir).ok).toBe(true);
		await waitForReviewGraphPersistsForTests();
		clearReviewGraphWorkspaceCache(env.tmpDir);
		expect(getCachedReviewGraph(env.tmpDir)?.nodes.size).toBe(
			newGraph.nodes.size,
		);
	});

	// #3536: the persist worker serves requests concurrently, so generation 2
	// can promote while generation 1 is still in the worker. The forced flush
	// (the CLI, and the exit hook) used to pick the newest in-flight candidate,
	// generation 1, and write it over the promoted generation 2.
	it.each([
		["cli flush", (cwd: string) => flushReviewGraphPersist(cwd, "cli")],
		["exit hook", (_cwd: string) => flushReviewGraphPersistsForExitForTests()],
	] as const)(
		"%s never writes a generation the gate already superseded (#3536)",
		async (_seam, flush) => {
			const env = makeEnv();
			const cachePath = cachePathFor(env.tmpDir);
			const diskFiles = () =>
				(
					JSON.parse(
						gunzipSync(fs.readFileSync(cachePath)).toString("utf8"),
					) as {
						fileSignatures: Array<[string, string]>;
					}
				).fileSignatures
					.map(([file]) => path.basename(file))
					.sort();
			process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "0";
			// Gate 1: generation 1's request never reaches the worker, so it
			// stays in flight for as long as the test needs.
			const post = Worker.prototype.postMessage;
			const hold = vi
				.spyOn(Worker.prototype, "postMessage")
				.mockImplementation(function (this: Worker, message, ...rest) {
					const request = message as {
						generation?: number;
						stagePath?: string;
					};
					if (
						request.generation === 1 &&
						request.stagePath?.startsWith(cachePath)
					) {
						return;
					}
					return post.call(this, message, ...rest);
				});
			// Gate 2: resolves when generation 2's worker result is promoted.
			let promoted!: () => void;
			const generation2Promoted = new Promise<void>((resolve) => {
				promoted = resolve;
			});
			vi.mocked(logReviewGraph).mockImplementation((entry) => {
				if (
					entry.phase === "persist_succeeded" &&
					entry.offloaded === true &&
					entry.observability?.persistence?.generation === 2
				) {
					promoted();
				}
			});
			try {
				const a = createTempFile(env.tmpDir, "a.ts", "export const a = 1;\n");
				await buildOrUpdateGraph(env.tmpDir, [a], new FactStore());
				expect(hold).toHaveBeenCalledTimes(1);
				const c = createTempFile(env.tmpDir, "c.ts", "export const c = 3;\n");
				clearGraphCache();
				await buildOrUpdateGraph(env.tmpDir, [c], new FactStore());
				await generation2Promoted;
				expect(diskFiles()).toEqual(["a.ts", "c.ts"]);

				flush(env.tmpDir);

				expect(diskFiles()).toEqual(["a.ts", "c.ts"]);
				const skipped = vi
					.mocked(logReviewGraph)
					.mock.calls.map(([entry]) => entry)
					.filter(
						(entry) =>
							entry.phase === "persist_skipped" &&
							entry.observability?.persistence?.reason ===
								"forced_flush_superseded",
					);
				expect(
					skipped.map((entry) => entry.observability?.persistence),
				).toEqual([
					expect.objectContaining({
						generation: 1,
						status: "superseded",
						supersededByGeneration: 2,
					}),
				]);
			} finally {
				hold.mockRestore();
				vi.mocked(logReviewGraph).mockReset();
			}
		},
	);

	it("forced flush records when it selected an in-flight worker snapshot", async () => {
		const env = makeEnv();
		const sourcePath = createTempFile(
			env.tmpDir,
			"a.ts",
			"export const inFlight = 1;\n",
		);
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "0";
		process.env.PI_LENS_TEST_PERSIST_WORKER_DELAY_MS = "1000";
		await buildOrUpdateGraph(env.tmpDir, [sourcePath], new FactStore());

		expect(flushReviewGraphPersist(env.tmpDir).ok).toBe(true);
		const success = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.find(
				(entry) =>
					entry.phase === "persist_succeeded" &&
					entry.observability?.persistence?.reason === "forced_flush",
			);
		expect(success?.observability?.persistence).toEqual(
			expect.objectContaining({
				workerStarted: true,
				workerCompleted: false,
			}),
		);
	});

	it("worker death degrades to a logged main-thread persist", async () => {
		const env = makeEnv();
		createTempFile(env.tmpDir, "a.ts", "export const fallback = 1;\n");
		process.env.PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS = "0";
		process.env.PI_LENS_TEST_PERSIST_WORKER_DELAY_MS = "1000";
		await buildOrUpdateGraph(
			env.tmpDir,
			[path.join(env.tmpDir, "a.ts")],
			new FactStore(),
		);
		await terminateReviewGraphPersistWorkerForTests();
		await waitForReviewGraphPersistsForTests();
		expect(fs.existsSync(cachePathFor(env.tmpDir))).toBe(true);
		expect(getReviewGraphWorkerFallbackReasonForTests()).toMatch(
			/exited|unavailable/,
		);
		const fallback = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.find((entry) => entry.phase === "worker_fallback");
		const success = vi
			.mocked(logReviewGraph)
			.mock.calls.map(([entry]) => entry)
			.find((entry) => entry.phase === "persist_succeeded");
		expect(fallback?.observability?.persistence).toEqual(
			expect.objectContaining({
				status: "fallback",
				workerStarted: true,
				workerFallback: true,
			}),
		);
		expect(fallback?.observability?.persistence?.generation).toBe(
			success?.observability?.persistence?.generation,
		);
	});
});
