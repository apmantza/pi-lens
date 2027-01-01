/**
 * #3190 — the turn-end inline-blocker record is built from the SAME deliverable
 * set the per-edit surface renders.
 *
 * #2028 routes the per-edit 🔴 STOP block through the shared deleted-path gate
 * (`dropFindingsForMissingPaths`, `clients/pipeline.ts`'s `deliverableBlockers`)
 * and #3189 stopped the empty banner it could produce, but the DURABLE record
 * the pipeline hands the turn-end surface was still built from the UNGATED
 * `dispatchResult.blockerOutput` / `dispatchResult.blockers`. So a blocker whose
 * cited file no longer exists was retracted from the tool result and then
 * re-delivered — and it latched the commit gate through
 * `PipelineResult.hasBlockers` (`clients/runtime-tool-result.ts`'s
 * `runtime.updateGitGuardStatus(result.hasBlockers, result.output)`), whose
 * summary then fell back to the pipeline's own all-clear line.
 *
 * The recurrence these cases prevent is precisely that re-delivery: one gate,
 * applied once at the producer, so every surface sees the same set.
 *
 * #1245's existence reconcile (`BlockerLedger.reconcileInlineBlockers`,
 * pinned by `tests/clients/runtime-coordinator.test.ts`'s "inline blockers
 * reconcile against disk (#1245)") already drops a record whose OWN path is
 * gone, which is why every case here uses the shape it cannot see: a record on
 * a file that still exists, carrying a blocker cited against a deleted sibling
 * — the cross-file population `pipeline.ts` documents for helm-lint /
 * helm-render / javac / dotnet-build.
 *
 * Layer: the REAL chain. `handleToolResult` → the REAL `runPipeline` → the REAL
 * `RuntimeCoordinator` record → the REAL `handleTurnEnd` re-serve. Only the
 * dispatch and LSP seams are doubled, exactly as
 * `tests/clients/write-autofix-attachment-message.test.ts` and
 * `tests/clients/pipeline.test.ts` double them, so the producer under change is
 * shipping code rather than a fixture. The blocker text the double returns is
 * rendered with `formatDiagnostics(blockers, "blocking")` — `dispatcher.ts`'s
 * own expression for `blockerOutput` — so the double cannot make the gate look
 * green by disagreeing with itself.
 */

import { CHECKED_BY_FIXTURE } from "../support/dispatch-verdict.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../support/trusted-project.js";
import type { FunctionCallGraph } from "../../clients/call-graph.js";
import { evaluateGitGuard } from "../../clients/git-guard.js";
import { initLensEventsGetter } from "../../clients/lens-events.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { hashContentBytes } from "../../clients/content-stamp.js";
import { CacheManager, fromTurnStateKey } from "../../clients/cache-manager.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import { formatDiagnostics } from "../../clients/dispatch/utils/format-utils.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	clearLastAnalyzedStateCache,
	handleToolResult,
} from "../../clients/runtime-tool-result.js";
import {
	cancelLSPIdleReset,
	handleTurnEnd,
} from "../../clients/runtime-turn.js";
import { setupTestEnvironment } from "./test-utils.js";

vi.mock("../../clients/dispatch/integration.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../clients/dispatch/integration.js")
	>()),
	dispatchLintWithResult: vi.fn(),
	computeCascadeForFile: vi.fn().mockResolvedValue(undefined),
}));
import { dispatchLintWithResult } from "../../clients/dispatch/integration.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";

const DEAD_MARKER = "DEAD-PATH-BLOCKER-MARKER nil pointer evaluating .replicas";
const LIVE_MARKER = "LIVE-BLOCKER-MARKER unused variable";

let tmpDir: string;
let cleanup: () => void;

beforeEach(async () => {
	const env = setupTestEnvironment("pi-lens-3190-inline-gate-");
	tmpDir = env.tmpDir;
	cleanup = env.cleanup;
	vi.mocked(dispatchLintWithResult).mockReset();
	await installLspServiceDouble({
		resyncGitChangedFiles: vi.fn().mockResolvedValue(undefined),
		supportsLSP: () => false,
		hasLSP: async () => false,
	});
});

afterEach(() => {
	cancelLSPIdleReset();
	cleanup();
});

function blockingDiagnostic(
	filePath: string,
	line: number,
	message: string,
	tool: string,
): Diagnostic {
	return {
		id: `${tool}:${path.basename(filePath)}:${line}`,
		message,
		filePath,
		line,
		severity: "error",
		semantic: "blocking",
		tool,
	} as Diagnostic;
}

/**
 * A `DispatchResult` shaped the way `dispatcher.ts` shapes one: `blockerOutput`
 * is `formatDiagnostics(blockers, "blocking")` (its own line), and `output`
 * starts with that same text.
 */
function dispatchWith(blockers: Diagnostic[]) {
	const blockerOutput = formatDiagnostics(blockers, "blocking");
	return {
		diagnostics: [...blockers],
		blockers,
		warnings: [],
		baselineWarningCount: 0,
		fixed: [],
		resolvedCount: 0,
		output: blockerOutput,
		blockerOutput,
		verdict: CHECKED_BY_FIXTURE,
		hasBlockers: blockers.length > 0,
	};
}

function toolResultDeps(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	flags = ["no-lsp"],
) {
	return {
		getFlag: (name: string) => flags.includes(name),
		dbg: () => {},
		runtime,
		cacheManager,
		biomeClient: {
			isSupportedFile: () => false,
			ensureAvailable: async () => false,
		},
		ruffClient: {
			isPythonFile: () => false,
			ensureAvailable: async () => false,
		},
		resetLSPService: () => {},
		agentBehaviorRecord: () => [],
		formatBehaviorWarnings: () => "",
	} as unknown as Parameters<typeof handleToolResult>[0];
}

function turnEndDeps(runtime: RuntimeCoordinator, cacheManager: CacheManager) {
	return {
		ctxCwd: tmpDir,
		getFlag: () => false,
		dbg: () => {},
		runtime,
		cacheManager,
		knipClient: {
			ensureAvailable: async () => false,
			analyze: async () => ({
				success: true,
				issues: [],
				unusedExports: [],
				unusedFiles: [],
				unusedDeps: [],
				unlistedDeps: [],
				summary: "skipped",
			}),
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
	} as unknown as Parameters<typeof handleTurnEnd>[0];
}

/** Drive one edit through the real tool-result chain. */
async function edit(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	filePath: string,
	flags?: string[],
): Promise<string> {
	const returned = await handleToolResult({
		...toolResultDeps(runtime, cacheManager, flags),
		event: {
			toolName: "edit",
			input: { path: filePath },
			details: { diff: "+  1 replicas: 2" },
			content: [{ type: "text", text: "base" }],
		},
	} as never);
	return ((returned?.content ?? []) as Array<{ text?: string }>)
		.map((part) => part.text ?? "")
		.join("\n");
}

/** What the agent is served at turn end. */
async function turnEndText(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
): Promise<string> {
	await handleTurnEnd(turnEndDeps(runtime, cacheManager));
	return (
		cacheManager.readCache<{ content: string }>("turn-end-findings", tmpDir)
			?.data?.content ?? ""
	);
}

function newSession(): {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
} {
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = tmpDir;
	runtime.setTelemetryIdentity({ sessionId: "pi-lens-3190" });
	runtime.beginTurn();
	return { runtime, cacheManager: new CacheManager(false) };
}

/**
 * The F1 shape: the edited file exists — #1245's reconcile cannot see this —
 * and the only blocker is cited against a chart sibling the turn deleted.
 */
function totalRetractionFixture(name: string): string {
	const edited = path.join(tmpDir, "templates", name);
	fs.mkdirSync(path.dirname(edited), { recursive: true });
	fs.writeFileSync(edited, "replicas: 2\n");
	const deletedSibling = path.join(tmpDir, `deleted-${name}`);
	vi.mocked(dispatchLintWithResult).mockResolvedValue(
		dispatchWith([
			blockingDiagnostic(deletedSibling, 150, DEAD_MARKER, "helm-lint"),
		]) as never,
	);
	return edited;
}

/** The F2 shape: one retracted blocker, one survivor on the edited file. */
function partialRetractionFixture(name: string): string {
	const edited = path.join(tmpDir, "templates", name);
	fs.mkdirSync(path.dirname(edited), { recursive: true });
	fs.writeFileSync(edited, "replicas: 2\n");
	const deletedSibling = path.join(tmpDir, `deleted-${name}`);
	vi.mocked(dispatchLintWithResult).mockResolvedValue(
		dispatchWith([
			blockingDiagnostic(deletedSibling, 150, DEAD_MARKER, "helm-lint"),
			blockingDiagnostic(edited, 1, LIVE_MARKER, "yamllint"),
		]) as never,
	);
	return edited;
}

describe("#3190 the inline-blocker record carries only deliverable blockers", () => {
	it("stores no inline-blocker record when every blocker cites a deleted sibling", async () => {
		// F1 + F4, at the producer: nothing stored, and the commit gate must not
		// be latched by a finding the agent was never shown.
		const edited = totalRetractionFixture("deploy.yaml");

		const { runtime, cacheManager } = newSession();
		const delivered = await edit(runtime, cacheManager, edited);

		// The per-edit surface is already silent (#2028 + #3189)…
		expect(delivered).not.toContain(DEAD_MARKER);
		// …so nothing may be stored for the turn-end surface either.
		expect(runtime.blockers.getInlineBlockersSnapshot()).toHaveLength(0);
		expect(runtime.gitGuardHasBlockers).toBe(false);
		expect(runtime.gitGuardSummary).toBe("");
	});

	it("serves no Unresolved section at turn end when every blocker cites a deleted sibling", async () => {
		// F1 at the delivery surface — the issue's acceptance criterion 1,
		// through the real turn-end path rather than a hand-built snapshot.
		const edited = totalRetractionFixture("turnend.yaml");

		const { runtime, cacheManager } = newSession();
		await edit(runtime, cacheManager, edited);
		const text = await turnEndText(runtime, cacheManager);

		expect(text).not.toContain("Unresolved from this turn");
		expect(text).not.toContain(DEAD_MARKER);
	});

	it("keeps only the surviving blocker in the record when one of two cites a deleted sibling", async () => {
		// F2: partial retraction. The record must agree with itself — summary,
		// sources and diagnostics all describe the survivor only (the three are
		// read together by #1561's retirement check).
		const edited = partialRetractionFixture("partial.yaml");

		const { runtime, cacheManager } = newSession();
		await edit(runtime, cacheManager, edited);

		const [record] = runtime.blockers.getInlineBlockersSnapshot();
		expect(record?.summary).toContain(LIVE_MARKER);
		expect(record?.summary).not.toContain(DEAD_MARKER);
		expect(record?.summary).toContain("1 issue(s)");
		expect(record?.sources).toEqual(["yamllint"]);
		expect(record?.diagnostics).toHaveLength(1);
		expect(runtime.gitGuardHasBlockers).toBe(true);
	});

	it("re-serves only the surviving blocker at turn end when one of two cites a deleted sibling", async () => {
		// F2 at the delivery surface — the issue's acceptance criterion 4.
		const edited = partialRetractionFixture("partial-turnend.yaml");

		const { runtime, cacheManager } = newSession();
		await edit(runtime, cacheManager, edited);
		const text = await turnEndText(runtime, cacheManager);

		expect(text).toContain("Unresolved from this turn");
		expect(text).toContain(LIVE_MARKER);
		expect(text).not.toContain(DEAD_MARKER);
	});

	it("re-serves the blocker unchanged when nothing is retracted", async () => {
		// F3: the gate must not over-reach. Nothing cited is missing, so the
		// stored summary is byte-identical to the dispatcher's own blockerOutput
		// and the turn-end surface behaves exactly as it does today.
		const edited = path.join(tmpDir, "src", "app.ts");
		fs.mkdirSync(path.dirname(edited), { recursive: true });
		fs.writeFileSync(edited, "const x = 1;\n");
		const blockers = [blockingDiagnostic(edited, 1, LIVE_MARKER, "lsp")];
		const dispatch = dispatchWith(blockers);
		vi.mocked(dispatchLintWithResult).mockResolvedValue(dispatch as never);

		const { runtime, cacheManager } = newSession();
		await edit(runtime, cacheManager, edited);

		const [record] = runtime.blockers.getInlineBlockersSnapshot();
		expect(record?.summary).toBe(dispatch.blockerOutput.trim());
		expect(record?.sources).toEqual(["lsp"]);
		expect(record?.lines).toEqual([1]);
		expect(runtime.gitGuardHasBlockers).toBe(true);

		const text = await turnEndText(runtime, cacheManager);
		expect(text).toContain("Unresolved from this turn");
		expect(text).toContain(LIVE_MARKER);
	});
});

describe("#4733 r2: the pipeline marks a whole-file verdict only for a dispatch that checked the file", () => {
	it("drops another session's git-guard section through the real pipeline only when every running runner answered", async () => {
		// RECURRENCE GUARDED: #4733 r1 F2 at the producer. The tool_result cell
		// (`tests/clients/runtime-tool-result.test.ts`) doubles the pipeline, so
		// it cannot see `runPipeline` stamp `fileVerdictComplete` on a dispatch
		// whose runner failed; a stamp on every clean dispatch dropped another
		// session's section after a write nothing checked.
		const edited = path.join(tmpDir, "templates", "deploy.yaml");
		fs.mkdirSync(path.dirname(edited), { recursive: true });
		fs.writeFileSync(edited, "replicas: 2\n");
		const section = `${edited}: 🔴 STOP — 1 issue(s) must be fixed:\n  L1: Debugger statement`;
		const latency = (status: "succeeded" | "failed") => ({
			filePath: edited,
			fileKind: "yaml",
			overallStartMs: 0,
			overallEndMs: 0,
			totalDurationMs: 0,
			runners: [
				{
					runnerId: "yamllint",
					startTime: 0,
					endTime: 0,
					durationMs: 0,
					status,
					diagnosticCount: 0,
					semantic: "none",
				},
			],
		});
		const dispatches: Array<[string, Record<string, unknown>]> = [
			["no runner ran", dispatchWith([])],
			[
				"the runner failed",
				{
					...dispatchWith([]),
					latencyReport: latency("failed"),
					inconclusiveSources: { runnerIds: ["yamllint"], serverIds: [] },
				},
			],
			[
				// #4733 r2 (#4734's review): the coverage rule gave no positive
				// answer (a defined primary group that never ran), so a linter's
				// answer is not the file's verdict.
				"no primary checked the file",
				{ ...dispatchWith([]), latencyReport: latency("succeeded") },
			],
			[
				"every running runner answered",
				{
					...dispatchWith([]),
					latencyReport: latency("succeeded"),
					coverage: "primary",
				},
			],
		];
		const kept: Array<[string, boolean]> = [];
		const settled: string[] = [];
		for (const [label, dispatch, carried] of [
			...dispatches.map((cell) => [...cell, false] as const),
			...dispatches.map((cell) => [...cell, true] as const),
		]) {
			const { runtime, cacheManager } = newSession();
			cacheManager.writeCache(
				"turn-end-findings",
				{
					content: section,
					blockerContent: section,
					blockingFiles: [edited],
					hasBlockers: true,
					affectedFiles: [edited],
					sessionId: "an-earlier-session",
					projectSeqStart: 0,
					projectSeqEnd: 0,
					fileSeqByPath: {},
					fileContentHashes: {},
					consumed: true,
				},
				tmpDir,
			);
			// #6746: a blocker only that record knew, carried to this path. It names
			// no runner, so only the whole-file verdict may end it.
			if (carried) {
				const gone = path.join(tmpDir, "gone.yaml");
				runtime.blockers.adoptMissingBlocker(
					{
						filePath: gone,
						summary: "held a blocker",
						recordedHash: hashContentBytes(Buffer.from("replicas: 2\n")),
					},
					undefined,
				);
				runtime.blockers.carryMovedBlockers(() => [edited]);
			}
			vi.mocked(dispatchLintWithResult).mockResolvedValue(dispatch as never);
			// Each cell writes the same bytes; index.ts' turn_start clears the
			// already-analysed latch that would otherwise skip the dispatch.
			clearLastAnalyzedStateCache();
			await handleToolResult({
				...toolResultDeps(runtime, cacheManager),
				getFlag: (name: string) => name === "no-lsp" || name === "lens-guard",
				event: {
					toolName: "edit",
					input: { path: edited },
					details: { diff: "+  1 replicas: 2" },
					content: [{ type: "text", text: "base" }],
				},
			} as never);
			if (carried) {
				if (!runtime.blockers.hasInlineBlocker(edited)) settled.push(label);
				continue;
			}
			kept.push([
				label,
				cacheManager.readCache<{ blockerContent?: string }>(
					"turn-end-findings",
					tmpDir,
					Number.POSITIVE_INFINITY,
				)?.data?.blockerContent === section,
			]);
		}
		expect(kept).toEqual([
			["no runner ran", true],
			["the runner failed", true],
			["no primary checked the file", true],
			["every running runner answered", false],
		]);
		expect(settled).toEqual(["every running runner answered"]);
	});
});

function put(file: string): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "const x = 1;\n");
	return file;
}

const keys = (...files: string[]) => files.map(normalizeMapKey).sort();

// #6375: a turn-state key is relative to the turn's cwd, or absolute outside
// it. The turn end used to resolve it with the runner-path guess, which walks up
// the parents for a missing file and trims a folder name that repeats: a deleted
// `config.ts` became the parent folder's `config.ts`, and `app/app/mod.py`
// became `app/mod.py`, in the record the commit gate reads.
describe("#6375 turn end resolves a stored path against the turn's cwd", () => {
	let root: string;
	let cwd: string;
	let targetsAsked: string[];
	let madgeAsked: string[];

	beforeEach(() => {
		root = fs.realpathSync(tmpDir);
		cwd = tmpDir = path.join(root, "app");
		fs.mkdirSync(cwd);
		targetsAsked = [];
		madgeAsked = [];
		clearLastAnalyzedStateCache();
		// Every edit of `live.ts` blocks; any other file is clean.
		vi.mocked(dispatchLintWithResult).mockImplementation((async (
			filePath: string,
		) =>
			dispatchWith(
				filePath.endsWith("live.ts")
					? [blockingDiagnostic(filePath, 1, LIVE_MARKER, "lsp")]
					: [],
			)) as never);
	});

	const editGuarded = (s: ReturnType<typeof newSession>, file: string) =>
		edit(s.runtime, s.cacheManager, file, ["no-lsp", "lens-guard"]);

	async function guardedTurnEnd(s: ReturnType<typeof newSession>) {
		await handleTurnEnd({
			...turnEndDeps(s.runtime, s.cacheManager),
			getFlag: (name: string) =>
				name === "lens-guard" || name === "lens-turn-end-madge",
			depChecker: {
				ensureAvailable: async () => true,
				checkFilesBatch: async (files: string[]) => {
					madgeAsked.push(...files);
					return { results: new Map(), stats: {} };
				},
			},
			testRunnerClient: {
				getTestRunTarget: (file: string) => {
					targetsAsked.push(normalizeMapKey(file));
					return null;
				},
			},
		} as unknown as Parameters<typeof handleTurnEnd>[0]);
		const record = s.cacheManager.readCache<{
			content: string;
			affectedFiles: string[];
			blockingFiles: string[];
			provenance?: { files: Array<{ path: string }> };
		}>("turn-end-findings", cwd)?.data;
		const commit = evaluateGitGuard(s.runtime, s.cacheManager, cwd);
		return {
			text: record?.content ?? "",
			// The record keeps native separators on Windows.
			affected: (record?.affectedFiles ?? []).map(normalizeMapKey),
			blocking: (record?.blockingFiles ?? []).map(normalizeMapKey),
			stamped: (record?.provenance?.files ?? []).map((f) =>
				normalizeMapKey(f.path),
			),
			commit: String(commit.block) + " " + (commit.reason ?? ""),
		};
	}

	it("names the deleted file, not the namesake one folder up", async () => {
		const outside = put(path.join(root, "config.ts"));
		const config = put(path.join(cwd, "config.ts"));
		const live = put(path.join(cwd, "live.ts"));
		const s = newSession();
		s.runtime.callGraph = {
			callees: new Map(),
			callers: new Map([[config + ":doThing", new Set([live + ":run"])]]),
			edges: [
				{
					callerKey: live + ":run",
					calleeKey: config + ":doThing",
					weight: 1,
					evidenceCount: 1,
				},
			],
			inDegree: new Map(),
			unresolvedRefs: 0,
			totalRefs: 1,
			coverage: { complete: true },
			builtAt: new Date().toISOString(),
		} as unknown as FunctionCallGraph;
		await editGuarded(s, config);
		await editGuarded(s, live);
		s.cacheManager.addModifiedRange(
			config,
			{ start: 1, end: 1 },
			true,
			cwd,
			"pi-lens-3190",
			"pi",
		);
		fs.rmSync(config);
		const published: string[] = [];
		initLensEventsGetter(() => (_name: string, payload: unknown) => {
			const event = payload as { cwd: string; filePaths?: string[] };
			// Another case's late delivery can still publish.
			if (event.cwd === cwd) published.push(...(event.filePaths ?? []));
		});

		const got = await guardedTurnEnd(s);
		// The bus publishes on a later tick.
		await new Promise((resolve) => setImmediate(resolve));
		initLensEventsGetter(undefined);

		const expected = keys(config, live);
		// The event names files as edited: native separators on Windows.
		expect(published.map(normalizeMapKey).sort()).toEqual(expected);
		expect(madgeAsked.map(normalizeMapKey)).toEqual([normalizeMapKey(config)]);
		expect([...got.affected].sort()).toEqual(expected);
		expect([...got.blocking].sort()).toEqual(expected);
		expect(got.affected).not.toContain(normalizeMapKey(outside));
		expect(got.text).toContain(LIVE_MARKER);
		expect(got.text).toContain("doThing");
		expect(got.commit).toContain("true ");
		expect(got.commit).not.toContain(outside);
		expect(targetsAsked).not.toContain(normalizeMapKey(outside));
		expect(targetsAsked).toContain(normalizeMapKey(config));
	});

	it("keeps a folder name that repeats the cwd's (app/app/mod.py)", async () => {
		const trimmed = put(path.join(cwd, "mod.py"));
		const real = put(path.join(cwd, "app", "mod.py"));
		const live = put(path.join(cwd, "live.ts"));
		const s = newSession();
		await editGuarded(s, real);
		await editGuarded(s, live);
		s.runtime.recordCodeQualityWarnings([
			{
				id: "cq:1",
				filePath: real,
				displayPath: "app/mod.py",
				line: 1,
				severity: "warning",
				tool: "ast-grep",
				rule: "too-long",
				message: "function too long",
				category: "maintainability",
				origin: "dispatch",
			},
		]);

		const got = await guardedTurnEnd(s);

		expect([...got.affected].sort()).toEqual(keys(real, live));
		expect(got.affected).not.toContain(normalizeMapKey(trimmed));
		expect(targetsAsked).toContain(normalizeMapKey(real));
		expect(targetsAsked).not.toContain(normalizeMapKey(trimmed));
		// The write stamp is looked up by the same identity.
		const report = s.cacheManager.readCache<{
			files: Array<{ fileSeq?: number }>;
		}>("code-quality-warnings", cwd)?.data;
		expect(report?.files[0]?.fileSeq).toBe(1);
	});

	it("stamps the file a scan named from the cwd (app/app/x.go)", async () => {
		const trimmed = put(path.join(cwd, "x.go"));
		const real = put(path.join(cwd, "app", "x.go"));
		const live = put(path.join(cwd, "live.ts"));
		const s = newSession();
		await editGuarded(s, live);
		s.cacheManager.writeCache(
			"govulncheck",
			{
				success: true,
				scannedAt: new Date(Date.now() + 60_000).toISOString(),
				findings: [
					{
						osv: "GO-2024-1111",
						module: "example.com/module",
						trace: [{ filename: "app/x.go", line: 1 }],
					},
				],
			},
			cwd,
		);

		const got = await guardedTurnEnd(s);

		expect(got.text).toContain("GO-2024-1111");
		expect(got.stamped).toContain(normalizeMapKey(real));
		expect(got.stamped).not.toContain(normalizeMapKey(trimmed));
	});

	it.each([
		[
			"a file through a linked folder",
			() => {
				put(path.join(cwd, "real", "x.ts"));
				fs.symlinkSync(
					path.join(cwd, "real"),
					path.join(cwd, "link"),
					"junction",
				);
				return path.join(cwd, "link", "x.ts");
			},
		],
		["a file outside the cwd", () => put(path.join(root, "other", "x.ts"))],
		[
			"a file in a nested project",
			() => {
				put(path.join(cwd, "pkg", "package.json"));
				return put(path.join(cwd, "pkg", "src", "x.ts"));
			},
		],
	])("names %s", async (_name, make) => {
		const file = make();
		const live = put(path.join(cwd, "live.ts"));
		const s = newSession();
		await editGuarded(s, live);
		if (file.startsWith(cwd + path.sep)) await editGuarded(s, file);
		// A call from a sub-folder (`lsp-mutation.ts`) records a sibling under
		// the project root, with an absolute key.
		else
			s.cacheManager.addModifiedRange(
				file,
				{ start: 1, end: 1 },
				false,
				cwd,
				"pi-lens-3190",
				"pi",
				root,
			);

		const got = await guardedTurnEnd(s);

		expect([...got.affected].sort()).toEqual(keys(file, live));
		expect(got.commit).toContain("true ");
		expect(targetsAsked).toContain(normalizeMapKey(file));
	});

	it.skipIf(process.platform === "win32")(
		"keeps the kernel's reading of `..` after a link in an absolute path",
		() => {
			put(path.join(root, "other", "f.ts"));
			put(path.join(root, "f.ts"));
			fs.mkdirSync(path.join(root, "other", "dir"));
			fs.symlinkSync(path.join(root, "other", "dir"), path.join(cwd, "link"));

			expect(fromTurnStateKey(cwd, cwd + "/link/../f.ts").key).toBe(
				normalizeMapKey(path.join(root, "other", "f.ts")),
			);
		},
	);
});
