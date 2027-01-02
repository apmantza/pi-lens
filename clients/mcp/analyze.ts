/**
 * Host-neutral analysis facade for the MCP path.
 *
 * This is the heart of the "real review loop": it runs the *same* per-edit
 * dispatch pipeline pi-lens runs inside pi (`dispatchLintWithResult`) on a file,
 * and returns a structured, JSON-serializable result — diagnostics plus the
 * latency record for that dispatch, in the same schema pi writes to latency.log.
 *
 * Because the only host coupling is `getFlag` (see host-shim), this runs with no
 * pi process: an MCP server (or a `fresh` worker importing the freshly-built
 * dist) can drive it directly, letting Claude observe a commit's real behavioral
 * + perf impact first-hand rather than inferring it from pasted logs.
 */

import { resolveAnalysisRoot } from "../analysis-root.js";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	CASCADE_GRAPH_KINDS,
	dispatchLintWithResult,
} from "../dispatch/integration.js";
import { FactStore } from "../dispatch/fact-store.js";
import {
	type CoverageVerdict,
	type Diagnostic,
	type DispatchResult,
	recordedUnchecked,
} from "../dispatch/types.js";
import { detectFileKind } from "../file-kinds.js";
import { getProjectIgnoreMatcher } from "../file-utils.js";
import { getDiagnosticTracker } from "../diagnostic-tracker.js";
import { getLSPService } from "../lsp/capabilities.js";
import { isUnderDir, normalizeMapKey } from "../path-utils.js";
import { resolveHostToolPath } from "../host-tool-path.js";
import { runInFileProject } from "../project-code-admission.js";
import { buildOrUpdateGraph } from "../review-graph/service.js";
import { withUnadmittedRootSpawns } from "../session-repository.js";
import { classifyDiagnosticTier, recordDiagnostics } from "../widget-state.js";
import { refreshWordIndexForFile } from "../word-index-live.js";
import { createMcpHost } from "./host-shim.js";

// #536: module-scoped FactStore for the warm-analyze graph seam, mirroring the
// per-edit cascade path's own module-level `sessionFacts` singleton
// (clients/dispatch/integration.ts) — buildOrUpdateGraph's incremental/cached
// tiers key off a stable FactStore instance across calls, so a fresh FactStore
// per call would defeat that reuse. Scoped separately from integration.ts's
// singleton since this file has no dependency on that module's internal state.
// Subject labels this store's capacity-eviction telemetry distinctly from
// the other five production FactStore instances (#2243 review round 3, F1).
const warmGraphFacts = new FactStore("mcp-analyze");

// Generous warm-up budgets: a cold language server needs to spawn AND publish
// diagnostics. The per-edit dispatch runner caps these tightly (spawn budget +
// 2500ms) for latency; a review tool prioritises completeness, so we pre-warm
// with room to spare, then the measured dispatch reads the warm cache.
// Bounded so a cold analysis can't hang: enough for fast servers (pyright,
// rust-analyzer, gopls) and a warm typescript-language-server, but NOT enough to
// fully load a large TS project from cold — that exceeds any per-call budget and
// is the persistent warm server's job (see the `lsp` honesty signal + Tier 2).
const WARMUP_CLIENT_WAIT_MS = 10_000;
const WARMUP_DIAGNOSTICS_WAIT_MS = 6_000;

/** One diagnostic, flattened to the fields an MCP consumer needs. */
/**
 * Split the dispatch `warnings` bucket into real warnings vs advisories using
 * the ONE severity-projection policy ({@link classifyDiagnosticTier}, #2414/
 * #2417) so the model-facing counts never present a `hint`/`info`-tier finding
 * as a warning (#2420, remainder of #2414). The dispatch `semantic` axis (which
 * also drives blocking) is intentionally NOT consulted or mutated here: this is
 * a display-count split, not a blocking-decision change. `blockers`
 * (`semantic:"blocking"`) are computed upstream and never enter this bucket, so
 * nothing that blocks can stop blocking through this seam. A non-advisory entry
 * in the bucket (an `error`/`warning`-tier finding routed here as
 * `semantic:"warning"`/`"none"`) stays counted as a warning exactly as before,
 * so a mixed file's real warning count is unchanged.
 */
export function summarizeWarningTiers(warnings: readonly Diagnostic[]): {
	warnings: number;
	advisories: number;
} {
	let advisories = 0;
	for (const w of warnings) {
		if (classifyDiagnosticTier(w) === "advisory") advisories++;
	}
	return { warnings: warnings.length - advisories, advisories };
}

interface McpAnalyzeDiagnostic {
	line?: number;
	column?: number;
	severity: Diagnostic["severity"];
	semantic: Diagnostic["semantic"];
	tool: string;
	rule?: string;
	code?: string;
	message: string;
	fixable?: boolean;
	fixSuggestion?: string;
}

/** Per-runner timing, mirroring the latency.log `runners[]` schema. */
interface McpRunnerLatency {
	runnerId: string;
	durationMs: number;
	status: string;
	diagnosticCount: number;
	/**
	 * Present when the runner set one (#3781). With `status: "failed"`,
	 * `"blocking_diagnostics"` means the check ran and its findings failed it;
	 * any other kind, or none, means the runner produced no usable result.
	 */
	failureKind?: string;
}

export interface McpAnalyzeResult {
	filePath: string;
	cwd: string;
	fileKind: string | undefined;
	/** Wall-clock time the facade spent in dispatch (includes provider warmup). */
	durationMs: number;
	hasBlockers: boolean;
	/**
	 * #5287: whether a check of this file's kind completed
	 * (`DispatchResult.verdict`). `counts.diagnostics === 0` with an unchecked
	 * verdict is not a clean file, and a consumer that reads zero counts as
	 * clean (the CLI's silent exit) must read this first.
	 */
	verdict: CoverageVerdict;
	/**
	 * What an after-edit hook tells its agent, in the words of the per-edit
	 * pipeline (#6776); empty when a check called the file clean. Absent on an
	 * answer to a question, which a hook words from the fields below.
	 */
	told?: string;
	/** Present when the project ignore matcher skipped this path before dispatch. */
	ignored?: { reason: string };
	counts: {
		diagnostics: number;
		blockers: number;
		warnings: number;
		/**
		 * `hint`/`info`-tier findings split OUT of `warnings` (#2420) via the one
		 * severity-projection policy ({@link classifyDiagnosticTier}). Before
		 * #2420 the dispatch `semantic` axis folded every non-error tier into the
		 * warnings bucket, so a file whose only findings were style opinions
		 * (`no-runtime-typeof`, complexity hints) reported "N warning(s)" on every
		 * model-facing surface. Advisories are counted here — and still listed in
		 * `diagnostics` under their own severity — so they stay visible without
		 * being misrepresented as warnings. The `semantic` axis (which drives
		 * blocking) is deliberately untouched: this is a display-count split only.
		 */
		advisories: number;
		fixed: number;
	};
	diagnostics: McpAnalyzeDiagnostic[];
	/**
	 * The LSP runner's outcome, surfaced explicitly so a cold/indexing server's
	 * `0 diagnostics` is never silently mistaken for "clean". On a large project a
	 * cold language server can take longer to load than any per-call warm-up, so
	 * `ran` + `status` + `durationMs` let the consumer judge completeness (and
	 * prefer warm mode / a re-run once the persistent server has indexed).
	 */
	lsp?: {
		ran: boolean;
		status: string;
		/** As on the `latency.runners[]` row: why a `failed` LSP run failed (#3781). */
		failureKind?: string;
		diagnosticCount: number;
		durationMs: number;
	};
	/** The dispatch latency report for this run (latency.log schema), if captured. */
	latency?: {
		totalDurationMs: number;
		stoppedEarly: boolean;
		runners: McpRunnerLatency[];
	};
}

export interface AnalyzeFileOptions {
	/** Per-call flag overrides for the host shim (e.g. `{ "no-lsp": true }`). */
	flags?: Record<string, boolean | string | undefined>;
	/**
	 * Only run blocking (error-level) rules — pi's fast on-write path. Default
	 * false: a review wants the full picture (warnings + structural smells).
	 */
	blockingOnly?: boolean;
	/**
	 * Pre-warm the LSP (spawn + wait for published diagnostics) before the
	 * measured dispatch, so a cold server doesn't make the run report 0 LSP
	 * diagnostics. Default true; the `fresh` worker relies on it (always cold).
	 */
	warmLsp?: boolean;
	/**
	 * Record results into the session widget-state + diagnostic tracker so the
	 * query tools (`pilens_diagnostics`, `pilens_health`) reflect this analysis.
	 * Default true; harmless (and discarded) in the short-lived `fresh` worker.
	 */
	record?: boolean;
	/**
	 * Refresh the caches for this file after a successful dispatch: the review
	 * graph and the word index. It registers no edit. The graph takes the
	 * SAME `buildOrUpdateGraph` call pi's per-edit cascade path makes
	 * (`computeCascadeForFile`, clients/dispatch/integration.ts), so
	 * `pilens_module_report`'s usedBy/blastRadius and `pilens_symbol_search`'s
	 * centrality reflect files analyzed via MCP, not just session-start state.
	 * Default false — this is a DELIBERATE opt-in gate (#536), not a
	 * per-call-site inference from cwd/process, because `analyzeFile` is the
	 * shared facade for BOTH the warm in-process path (mcp/server.ts) and the
	 * `fresh` worker (mcp/worker.ts, forked per-call, always cold, exits after
	 * one result) — the fresh worker's process-lifetime is too short for the
	 * persist debounce to ever flush, and building/persisting a graph from a
	 * one-shot throwaway process on every fresh analysis would be pure waste
	 * plus a needless disk write. Only mcp/server.ts's two warm call sites (the
	 * IPC handler and the direct tool dispatch) set this true. This retires the
	 * #256 "read-only facade" contract for warm mode specifically; `fresh`
	 * stays read-only.
	 */
	refreshCaches?: boolean;
}

/**
 * #3752: the serialized `diagnostics` list must contain one entry for every
 * count in `counts`. `DispatchResult.diagnostics` is the dispatch's full
 * visible set, but `DispatchResult.warnings` is NOT a strict subset of it: the
 * dispatcher appends its synthetic coverage notice (`coverage-unavailable:*` /
 * `coverage-partial:*`) to `warnings` — and to the rendered `output` — AFTER
 * `visibleDiagnostics` is finalized, so that entry is counted by
 * `counts.warnings`/`counts.advisories` while `result.diagnostics` never
 * carries it. A Go/PHP file with no toolchain on the host therefore reported
 * `counts.warnings: 1` beside `diagnostics: []`, with no way to see what the
 * warning was. Merge the warnings bucket in, deduping by the dispatch `id`,
 * so `counts.diagnostics` and the
 * listed entries agree in both directions. Every warnings entry except the
 * coverage notice is the same object as one in `result.diagnostics`, so an
 * id-based merge only adds the notice.
 */
function listDiagnosticsForCounts(result: DispatchResult): Diagnostic[] {
	const listedIds = new Set(result.diagnostics.map((d) => d.id));
	return [
		...result.diagnostics,
		...result.warnings.filter((w) => !listedIds.has(w.id)),
	];
}

export function toMcpDiagnostic(diagnostic: Diagnostic): McpAnalyzeDiagnostic {
	return {
		line: diagnostic.line,
		column: diagnostic.column,
		severity: diagnostic.severity,
		semantic: diagnostic.semantic,
		tool: diagnostic.tool,
		rule: diagnostic.rule,
		code: diagnostic.code,
		message: diagnostic.message,
		fixable: diagnostic.fixable,
		fixSuggestion: diagnostic.fixSuggestion,
	};
}

/**
 * Pre-warm the LSP for a file: spawn the server and wait for it to publish
 * diagnostics, so the subsequent dispatch reads a warm cache instead of a cold
 * (empty) one. Best-effort — failures never block the analysis.
 */
export async function warmLspForFile(
	absPath: string,
	host: ReturnType<typeof createMcpHost>,
): Promise<void> {
	if (host.getFlag("no-lsp")) return;
	const lspService = getLSPService();
	if (!lspService.supportsLSP(absPath)) return;
	let content: string;
	try {
		content = fs.readFileSync(absPath, "utf8");
	} catch {
		return;
	}
	try {
		await lspService.touchFile(absPath, content, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			maxClientWaitMs: WARMUP_CLIENT_WAIT_MS,
			maxDiagnosticsWaitMs: WARMUP_DIAGNOSTICS_WAIT_MS,
			source: "mcp-warmup",
			// #3405: every caller of `analyzeFile` (the cold post-write hook and
			// `pilens_analyze`) asks about the bytes on disk now,
			// and this is the analysis's first push of them, so it is the save. A
			// save-triggered server (Expert compiles on didSave and on nothing else)
			// answers an MCP host's edit only because of it.
			saved: true,
		});
	} catch {
		// Best-effort warm-up; the dispatch runner still tries on its own.
	}
}

/** The paths one call is about, and whether the project ignores the file. */
export async function admitFile(
	filePath: string,
	workspaceCwd: string,
): Promise<{ cwd: string; absPath: string; ignored: boolean }> {
	// `cwd` is a free string on the MCP tool (a `~` is legal), so the root is
	// resolved once, here, and every seam below (host, root class, dispatch,
	// turn state, graph, word index) gets that one absolute path.
	// `.` against the base dir is the seam's own `~` / `file://` base expansion.
	const cwd = resolveHostToolPath(".", workspaceCwd);
	// Shape 74: `filePath` is a host tool argument, so a `~`, an `@` prefix or a
	// `file://` URL resolves as it does for every sibling tool, never as a name
	// under `cwd`.
	const absPath = resolveHostToolPath(filePath, cwd);
	// #6401: the pi per-edit path gates ignored files at `runtime-tool-result`
	// before dispatch. This pull surface asks the same project ignore matcher
	// (never a second implementation) before warm-up or dispatch, and returns an
	// explicit ignored result rather than an empty one a caller could read as
	// clean. Prime the tracked-files set first (the pi walk surfaces' own
	// `ensureTrackedIndex()` call) so a tracked file matching `.gitignore` is not
	// wrongly skipped on a cold process.
	const ignoreMatcher = getProjectIgnoreMatcher(cwd);
	await ignoreMatcher.ensureTrackedIndex();
	return { cwd, absPath, ignored: ignoreMatcher.isIgnored(absPath, false) };
}

/** Bring the review graph and the word index up to the file on disk. */
export async function refreshFileCaches(
	cwd: string,
	absPath: string,
): Promise<void> {
	// #536: maintain the review graph on a successful warm analysis — the same
	// call pi's per-edit cascade path makes (computeCascadeForFile), gated the
	// same way (CASCADE_GRAPH_KINDS: only languages the graph actually models).
	// buildOrUpdateGraph owns its own debounced
	// persist + seq machinery internally — this is the ONLY call needed; no
	// separate persist/flush step. Best-effort: a graph build failure must
	// never fail the analysis itself (the diagnostics are already computed).
	const fileKind = detectFileKind(absPath);
	if (fileKind && CASCADE_GRAPH_KINDS.has(fileKind)) {
		try {
			await buildOrUpdateGraph(cwd, [absPath], warmGraphFacts);
		} catch {
			// Best-effort — the graph update is additive; a failure here must not
			// surface as an analyze failure.
		}
	}

	// `load`: no session may publish here, and the stored copy must stay current.
	await refreshWordIndexForFile(absPath, cwd, { load: true });
}

/**
 * Run the dispatch pipeline on `filePath` and return a structured result.
 *
 * Unlike pi's per-edit path this defaults to the *full* analysis (warnings +
 * structural smells, not just blocking errors), pre-warms the LSP so a cold
 * server doesn't under-report, records into the session diagnostic state so the
 * query tools compose, and runs delta-free so a repeated analysis of an
 * unchanged file is a consistent full snapshot rather than "new issues only".
 *
 * The latency report is matched against the dispatches appended *during this
 * call* (we snapshot the report count first), so concurrent callers don't pick
 * up each other's timings.
 */
export async function analyzeFile(
	filePath: string,
	workspaceCwd: string,
	options: AnalyzeFileOptions = {},
): Promise<McpAnalyzeResult> {
	const { cwd, absPath, ignored } = await admitFile(filePath, workspaceCwd);
	if (ignored) {
		const reason = "ignored by project ignore config";
		return {
			filePath: absPath,
			cwd,
			fileKind: detectFileKind(absPath),
			durationMs: 0,
			hasBlockers: false,
			verdict: { checked: false, reason },
			ignored: { reason },
			counts: {
				diagnostics: 0,
				blockers: 0,
				warnings: 0,
				advisories: 0,
				fixed: 0,
			},
			diagnostics: [],
		};
	}
	// no-delta by default → a full snapshot every call (not delta-filtered);
	// caller flags win over the default.
	const host = createMcpHost({ "no-delta": true, ...options.flags }, cwd);

	// #3573: the recorded row's freshness reference, taken before the
	// analysis's first read (the warm-up's, whose diagnostics the dispatch can
	// serve), so a write that lands while the analysis runs is newer than it.
	const observedAt = Date.now();
	// #4242: the file's analysis-root class, asked once. It decides the dispatch
	// plan below, and whether this call may write SESSION state for the file —
	// an adopted (foreign) root is served read-only here too.
	const analysisRootMode = resolveAnalysisRoot(absPath, cwd);
	if (options.warmLsp !== false) {
		await warmLspForFile(absPath, host);
	}

	const start = Date.now();
	// No telemetryModel/telemetryProvider here (#1448): this MCP facade has no
	// RuntimeCoordinator to hold a host-reported identity (see the module doc
	// above), so any worklog entries this dispatch produces get a blank
	// model/provider — that's correct, not a gap.
	const dispatchFile = () =>
		dispatchLintWithResult(absPath, cwd, host, undefined, undefined, {
			blockingOnly: options.blockingOnly ?? false,
			analysisRootMode,
			// #3791: this is a pull surface. Each call is an independent question,
			// so the synthetic coverage notice must come back on every call rather
			// than being latched once per session by the dispatcher — otherwise a
			// second pull of an unanalysable file reads as a false clean. The pi
			// push surface keeps its once-per-session latch (the default).
			dedupeCoverageNotice: false,
		});
	// A file that belongs to no project this host serves: the binaries installed
	// beside it are a stranger's, so the spawn seam refuses the ones in any
	// `node_modules/.bin` or venv above it. Naming its `node_modules` as the root
	// keeps the user's own tools when the file lies directly in HOME.
	const result = await runInFileProject(absPath, cwd, () =>
		analysisRootMode === "none" && !isUnderDir(absPath, cwd)
			? withUnadmittedRootSpawns(
					path.join(path.dirname(absPath), "node_modules"),
					dispatchFile,
				)
			: dispatchFile(),
	);
	const durationMs = Date.now() - start;

	if (options.record !== false) {
		// Mirror pipeline.ts's recording so pilens_diagnostics (mode=all) and
		// pilens_health see what this analysis found. #3160 F1: `absPath` here
		// is derived raw from the agent-supplied `file` arg (path.resolve above)
		// — unlike pipeline.ts, which always records ctx.filePath, already
		// canonicalized to on-disk casing by createDispatchContext (#2016/
		// #3098). Normalize before recording so a mis-cased analyze call lands
		// under the SAME widget-state key a canonical per-edit write already
		// uses, instead of an orphaned key no reader (raw or normalized) can
		// reach.
		recordDiagnostics(
			normalizeMapKey(absPath),
			result.diagnostics,
			undefined,
			observedAt,
			// #5258: the footer reads the same verdict the dispatch gave.
			recordedUnchecked(result.verdict, result.inconclusiveSources),
			// #6626: a server that gave no answer keeps the rows it left.
			new Set(result.inconclusiveSources?.serverIds),
		);
		if (result.diagnostics.length > 0) {
			getDiagnosticTracker().trackShown(result.diagnostics);
		}
	}

	if (options.refreshCaches) {
		// The graph waits for a file without blockers, as pi's cascade does. The
		// search index does not (#6776): no later step brings this edit in.
		if (result.hasBlockers)
			await refreshWordIndexForFile(absPath, cwd, { load: true });
		else await refreshFileCaches(cwd, absPath);
	}

	const latencyReport = result.latencyReport;
	// #3752: the listed set, not just `result.diagnostics`, so every count above
	// has a matching entry (see {@link listDiagnosticsForCounts}).
	const listedDiagnostics = listDiagnosticsForCounts(result);

	const lspRunner = latencyReport?.runners.find(
		(runner) => runner.runnerId === "lsp",
	);
	const lsp = lspRunner
		? {
				// `deferred` means the runner entered the LSP path but its auxiliary
				// coverage is delivered later, so it still counts as ran here. The
				// status remains available to surfaces that need the coverage detail.
				ran:
					lspRunner.status !== "skipped" &&
					lspRunner.status !== "when_skipped" &&
					lspRunner.status !== "test_file_skipped",
				status: lspRunner.status,
				...(lspRunner.failureKind !== undefined && {
					failureKind: lspRunner.failureKind,
				}),
				diagnosticCount: lspRunner.diagnosticCount,
				durationMs: lspRunner.durationMs,
			}
		: undefined;

	return {
		filePath: absPath,
		cwd,
		fileKind: latencyReport?.fileKind,
		durationMs,
		hasBlockers: result.hasBlockers,
		verdict: result.verdict,
		counts: {
			diagnostics: listedDiagnostics.length,
			blockers: result.blockers.length,
			// #2420: `result.warnings` is the dispatch warnings bucket
			// (`semantic:"warning"|"none"`), which still carries `hint`/`info`-tier
			// findings folded in by the runner's severity→semantic map. Project
			// them out through the shared tier policy so the model sees real
			// warnings and advisories separately.
			...summarizeWarningTiers(result.warnings),
			fixed: result.fixed.length,
		},
		lsp,
		diagnostics: listedDiagnostics.map(toMcpDiagnostic),
		latency: latencyReport
			? {
					totalDurationMs: latencyReport.totalDurationMs,
					stoppedEarly: latencyReport.stoppedEarly,
					runners: latencyReport.runners.map((runner) => ({
						runnerId: runner.runnerId,
						durationMs: runner.durationMs,
						status: runner.status,
						diagnosticCount: runner.diagnosticCount,
						failureKind: runner.failureKind,
					})),
				}
			: undefined,
	};
}
