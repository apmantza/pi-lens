/**
 * lsp_diagnostics tool definition
 *
 * Proactive LSP diagnostics check — single files or directories.
 * Adopted from code-yeongyu/pi-lsp-client design.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	getProjectIgnoreMatcher,
	isExcludedDirName,
} from "../clients/file-utils.js";
import {
	getLSPService,
	groupFilesByPrimaryServer,
	runPerServerGroups,
} from "../clients/lsp/capabilities.js";
import {
	buildProbeScopeKey,
	createWorkspaceDiagnosticsCacheContext,
	type WorkspaceDiagnosticsCacheContext,
} from "../clients/lsp/workspace-diagnostics-cache.js";
import {
	auxiliaryServerAppliesToFile,
	getServersForFileWithConfig,
	primaryServerId,
	resolveLspCwdForFile,
} from "../clients/lsp/config.js";
import { unaskedServerIds } from "../clients/lsp/grouping.js";
import {
	describeRootFallback,
	type LspRootFallback,
} from "../clients/lsp/server.js";
import { getLspLaunchNotFound } from "../clients/lsp/server-launch.js";
import {
	resolveLensToolName,
	type LensToolHost,
} from "../clients/tool-config.js";
import {
	applyAuxiliaryRuleFilter,
	assembleAuxiliaryReport,
	auxiliaryOmittedLine,
	buildAuxiliarySummary,
	buildAuxiliarySummaryBlock,
	isAuxiliaryRow,
	MAX_OUTPUT_CHARS,
	parseAuxiliaryParams,
	partialRuleFilteredOutLine,
	partitionAuxiliaryRows,
	ruleFilteredOutLine,
	type ParsedAuxiliaryParams,
} from "../clients/dispatch/auxiliary-summary.js";
import { isAuxiliary } from "../clients/lsp/server-traits.js";
import { LSP_SEVERITY_NAMES } from "../clients/lsp/severity-names.js";
import {
	describePythonCompileWithheld,
	detectPythonTargetVersion,
	partitionOutrankedPythonCompileVerdicts,
	recordPythonCompileVerdictDrop,
	type PythonTargetVersion,
} from "../clients/python-environment.js";
import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "../clients/env-utils.js";
import { mapWithConcurrency } from "../clients/map-with-concurrency.js";
import { capFindings } from "../clients/findings-cap.js";
import {
	combineAbortSignals,
	untilAborted,
	withDeadline,
} from "../clients/deadline-utils.js";
import {
	applyAuxiliarySuppressions,
	auxiliaryNotRunSentences,
	auxiliaryServersNotRun,
	enabledDefaultAuxiliaryServerIds,
	isOptInAuxiliaryServerId,
	dropExcludedServers,
	retagAuxiliaryDiagnostics,
} from "../clients/dispatch/auxiliary-lsp.js";
import {
	applyLspFindingPolicy,
	loadProjectRulePolicy,
} from "../clients/dispatch/finding-policy.js";
import { readFileContent } from "../clients/dispatch/runners/utils.js";
import {
	cleanVerdict,
	NO_SERVER_REASON,
	SKIP_REASON_PHRASE,
} from "../clients/dispatch/types.js";
import {
	type AnswerEvidence,
	lookBeforeAnswer,
} from "../clients/out-of-band-changes.js";
import { hasStrictDispositionMarks } from "../clients/diagnostic-dispositions.js";
import { dispositionSuppressedLine } from "../clients/finding-delivery-gate.js";
import { recordDegradationOnce } from "../clients/degradation-ledger.js";
import { logLatency } from "../clients/latency-logger.js";
import { testGateRole } from "../clients/file-role.js";
import type { Diagnostic } from "../clients/dispatch/types.js";
import type { LSPDiagnostic } from "../clients/lsp/client.js";
import {
	combinePrimaryUnavailableCauses,
	hashDiagnosticContent,
	PRIMARY_UNAVAILABLE_CAUSE,
	serverLacksNode,
	primaryUnavailableCause,
	touchPrimaryAnswered,
	touchCoverageGap,
	warmAnswerBinding,
	type DiagnosticBinding,
	type PrimaryUnavailableCause,
	type TouchFileResult,
} from "../clients/lsp/diagnostic-binding.js";
import { refusedLspRootReason } from "../clients/lsp/launch.js";
import { classifyCascadeWaitTier } from "../clients/lsp/wait-policy/index.js";
import {
	attemptTsserverSyncDiagnostics,
	type TsserverProjectIdentity,
} from "../clients/lsp/tsserver-sync.js";
import { convertLspDiagnostics } from "../clients/dispatch/utils/lsp-diagnostics.js";
import { demoteLanguageServerRows } from "../clients/lsp/inferred-project.js";
import { normalizeMapKey, toDisplayPath } from "../clients/path-utils.js";
import { resolveHostToolPath } from "../clients/host-tool-path.js";
import {
	countRetainedSuppressedRows,
	isBlocking,
	reconcileScanDiagnostics,
} from "../clients/widget-state.js";
import { makeProgressReporter } from "./scan-progress.js";
import {
	isWarmAttached,
	tryWarmAttachedDiagnostics,
} from "../clients/warm-attach.js";
import {
	extensionsForLanguage,
	SCAN_LANGUAGE_PRIORITY,
} from "../clients/language-registry.js";
import {
	exceedsExplicitQueryLimits,
	exceedsLspSyncLimits,
} from "../clients/lsp/content-limits.js";
import { RUNTIME_CONFIG } from "../clients/runtime-config.js";
import {
	goPackageFilesToAnnounce,
	type ImportScope,
	importTargetsToAnnounce,
} from "../clients/lsp/created-import-targets.js";

const MAX_FILES = 100;
export const MAX_BATCH_FILES = 100;
const MAX_DIAGNOSTICS = 200;
const DEFAULT_BATCH_CONCURRENCY = 8;
const MAX_BATCH_CONCURRENCY = 16;
const DEFAULT_BATCH_FILE_DEADLINE_MS = 15_000;

// LSP severities: 1=Error, 2=Warning, 3=Information, 4=Hint — the shared
// owner table (`clients/lsp/severity-names.ts`), re-exported under the name
// this tool's readers (`lsp-navigation-text.ts`) already import.
export const SEVERITY_NAMES: Record<number, string> = LSP_SEVERITY_NAMES;
export const LSP_SEVERITY_FILTERS = [
	...Object.values(SEVERITY_NAMES),
	"all",
] as const;

/**
 * The refusal both diagnostics tools return for a `severity` that is no tier,
 * or `undefined` for a known one. Recurrence prevented (#5138 D9): an unknown
 * tier fell through `applySeverityFilter`'s `?? 0` and
 * `matchesRecordSeverity`'s trailing `return true` and answered EVERY finding
 * as if the requested tier had matched, so each tool refuses before any
 * finding is rendered. One copy: the text and the `isError` shape live here.
 */
export function unknownSeverityRefusal(severity: string):
	| {
			content: Array<{ type: "text"; text: string }>;
			isError: true;
			details: Record<string, never>;
	  }
	| undefined {
	if ((LSP_SEVERITY_FILTERS as readonly string[]).includes(severity))
		return undefined;
	return {
		content: [
			{
				type: "text" as const,
				text: `Unknown severity "${severity}". Accepted tiers: ${LSP_SEVERITY_FILTERS.join(", ")}.`,
			},
		],
		isError: true,
		details: {},
	};
}

type LspHealthLike = {
	health?: string;
	serverCountAttempted?: number;
	serverCountReady?: number;
	candidateServerIds?: string[];
	mergedCount?: number;
	unavailablePrimaryServerIds?: readonly string[];
	disabledPrimaryServerIds?: readonly string[];
	primaryUnavailableCause?: PrimaryUnavailableCause;
};

/** #4403: how many unconfirmed files no primary answered for, and why. */
type PrimaryUnavailableTally = {
	count: number;
	cause: PrimaryUnavailableCause | undefined;
	/**
	 * #4806, #6051: why no server ran for those files: a binary no launch path
	 * held, else the root verdict (a missing project).
	 */
	unavailableReasons: readonly string[];
};

type BatchOptions = {
	concurrency: number;
	waitMs?: number;
	signal?: AbortSignal;
	onProgress?: (completed: number, total: number) => void;
	// #571/#1198: threaded down to `collectFileDiagnosticResult`, which reserves
	// one per-file token before awaiting the LSP result.
	nextWriteIndex?: () => number;
	// "primary" skips every cross-cutting auxiliary scanner (ast-grep,
	// opengrep, zizmor, typos, marksman) and only touches the file's actual
	// language server — for when the caller just wants "does the type
	// checker/compiler confirm this clean", not a full security/lint pass.
	serverScope?: "primary" | "all";
	// #671: project root the workspace-diagnostics cache is rooted under
	// (`getProjectDataDir(cwd)`) — threaded down to `collectBatchDiagnostics`
	// so its per-file cache context lands in the same on-disk store
	// `runWorkspaceDiagnostics` (`lens_diagnostics mode=full`) reads/writes,
	// letting a file swept by either tool benefit the other's next sweep.
	cwd?: string;
	// #1561: per-file blocker-retire hook, threaded so a batch/directory sweep
	// retires the same stale verdicts a single-file check does. A sibling surface
	// left without it would be the very defect this fixes, one call site over.
	onConfirmedNoBlockers?: (info: ConfirmedNoBlockersInfo) => void;
	// #4323: auxiliaries the operator's configuration turns off; never acquired.
	// #4956: and an enabled opt-in one, which the all-server door never starts.
	excludeServerIds?: ReadonlySet<string>;
	// #6418: per-target-file exclusions, so a nested project's switch decides
	// that file rather than the caller's cwd.
	excludeServerIdsForFile?: (file: string) => ReadonlySet<string> | undefined;
	// #4535: see `lookBeforeAnswer`.
	mayBeStale?: (file: string) => boolean;
	diskStamp?: AnswerEvidence["diskStamp"];
	// #6680: the parsed auxiliary params + the host whose tool name inspect
	// hints name. Absent on internal callers, which get the defaults.
	auxiliaryParams?: ParsedAuxiliaryParams;
	host?: LensToolHost;
};

/** #6680: the default parsed params for a caller that named none. */
function defaultAuxiliaryParams(): ParsedAuxiliaryParams {
	const parsed = parseAuxiliaryParams({});
	if (!parsed.ok) throw new Error("default auxiliary params must parse");
	return parsed.params;
}

/** #6680: how inspect hints name the way back into summarized rows. */
function auxiliaryInspectToolName(host: LensToolHost | undefined): string {
	return (
		resolveLensToolName("lens_diagnostics", host ?? "pi") ?? "lens_diagnostics"
	);
}

/**
 * #4323: the host's flag resolver (`getLensFlag` in pi, the config-backed
 * `createMcpHost().getFlag` in the MCP server), for a target file and its
 * project root. #6418: the second argument is the target file, so a nested
 * project's switch decides that file; the optional third is the call's project
 * root for a per-request host (MCP).
 */
export type LspDiagnosticsFlagReader = (
	name: string,
	filePath?: string,
	projectRoot?: string,
) => boolean | string | undefined;

type FileDiag = {
	file: string;
	line?: number;
	character?: number;
	severity: number;
	message: string;
	source?: string;
	serverId?: string;
	code?: string | number;
};

/**
 * #4638 review (F6): the delivery disclosure a filtered result carries. One
 * shape on every tool (`details.withheldCompile`): `count` is the total and
 * `declared` the first declaration. `declarations` is set only when the total
 * spans more than one declaration (a sweep over several projects), and then
 * lists each group, so a count is never cited under a level it did not come
 * from (#4638 r4 F3).
 */
export interface PythonCompileWithheld {
	count: number;
	declared: PythonTargetVersion;
	declarations?: ReadonlyArray<{
		count: number;
		declared: PythonTargetVersion;
	}>;
}

/**
 * #4638 review (F6/F10): the disclosure sentence for any surface with a policy
 * result in hand, so the probe, the renderers, and the navigation routes say it
 * the same way. The sentence itself belongs to the declaration's owner; a
 * disclosure that spans several declarations names each of them.
 */
export function withheldCompileNote(
	withheld: PythonCompileWithheld | undefined,
): string | undefined {
	if (!withheld) return undefined;
	if (!withheld.declarations) {
		return describePythonCompileWithheld(withheld.count, {
			...withheld.declared,
			file: toDisplayPath(withheld.declared.file),
		});
	}
	const groups = withheld.declarations.map(
		(group) =>
			`${group.count} under Python ${group.declared.major}.${group.declared.minor} (${group.declared.source}) in ${toDisplayPath(group.declared.file)}`,
	);
	return `${withheld.count} python-jedi compile finding${withheld.count === 1 ? "" : "s"} withheld across ${groups.length} declarations: ${groups.join("; ")}`;
}

/**
 * The one merge of withheld disclosures: the batch and directory routes, the
 * `mode=full` sweep and the navigation snapshot all fold their per-file entries
 * here, grouped by the declaration that withheld them (#4638 r3 N2, r4 F3).
 */
export function mergeWithheld(
	entries: Iterable<PythonCompileWithheld | undefined>,
): PythonCompileWithheld | undefined {
	const groups = new Map<
		string,
		{ count: number; declared: PythonTargetVersion }
	>();
	for (const entry of entries) {
		if (!entry || entry.count <= 0) continue;
		for (const part of entry.declarations ?? [entry]) {
			const { declared } = part;
			const key = `${declared.file}\0${declared.source}\0${declared.major}.${declared.minor}`;
			const group = groups.get(key);
			if (group) group.count += part.count;
			else groups.set(key, { count: part.count, declared });
		}
	}
	const merged = [...groups.values()];
	const first = merged[0];
	if (!first) return undefined;
	const count = merged.reduce((sum, group) => sum + group.count, 0);
	return merged.length === 1
		? { count, declared: first.declared }
		: { count, declared: first.declared, declarations: merged };
}

type FileDiagnosticResult = {
	file: string;
	diagnostics: FileDiag[];
	outcome?: BatchFileOutcome;
	unavailable?: string;
	error?: string;
	inconclusiveReason?: string;
	/** #4322: see `DiagnosticsCollectionResult.primaryUnavailable`. */
	primaryUnavailable?: string;
	/** #4403: see `DiagnosticsCollectionResult.primaryUnavailableCause`. */
	primaryUnavailableCause?: PrimaryUnavailableCause;
	/** #6105: see `DiagnosticsCollectionResult.skipReason`. */
	skipReason?: "outside-project-root";
	/** #6175: every primary declares it reports no diagnostics (wording only). */
	primaryNoDiagnostics?: true;
	/** #6175: auxiliaries that answered beside a no-diagnostics primary. */
	answeredServerIds?: readonly string[];
	/** #4535: its server may hold older bytes of a file it reads. */
	staleRisk?: true;
	/** #4322: see `DiagnosticsCollectionResult.noClientAnswered`. */
	noClientAnswered?: true;
	/**
	 * #533: discriminated per-file outcome, mirroring the #240 doctrine at the
	 * LSP layer (found | clean | unresolved) up through the tool's aggregation.
	 * "found" = diagnostics.length > 0 (self-evident, doesn't need the field).
	 * "clean" = an empty result the server actually confirmed (a pull server, or
	 * a push server whose empty result isn't from a known-silent-on-clean tier).
	 * "unconfirmed" = an empty result from a push-only, silent-on-clean server
	 * (classic typescript-language-server) — indistinguishable from "still
	 * analyzing" or "never asked". Never render this bucket as "0 diagnostics".
	 */
	confirmation?: "clean" | "unconfirmed";
	/** #5258: no recognized confirmation arrived for this content. */
	unanswered?: true;
	/** #5943: auxiliaries that did not confirm when the primary confirmed clean. */
	unconfirmedAuxiliaryServerIds?: readonly string[];
	/** #4638 review (F6): what the declaration withheld from this file's delivery. */
	withheldCompile?: PythonCompileWithheld;
	tooLargeReason?: string;
	/**
	 * #570: true when `confirmation === "unconfirmed"` specifically because
	 * the priming LSP check TIMED OUT (notify write and/or diagnostics wait
	 * hit its deadline), as opposed to the server being a known silent-on-
	 * clean tier. Both land in the same "unconfirmed" bucket for counting
	 * purposes, but the reason differs and the rendered text should say so.
	 */
	timedOut?: boolean;
	/**
	 * #5487: the subset of {@link timedOut} whose primary announced it could
	 * not answer yet (still loading, or its workspace failed to load). It did
	 * not time out, and waiting longer does not help a failed load, so the
	 * text names the cause instead of the deadline.
	 */
	serverNotReady?: ServerNotReady;
	/**
	 * #3750: set when `confirmation === "unconfirmed"` because the primary
	 * server's root fell back (`lsp:server-root-fallback`) and its empty answer
	 * would otherwise have read as clean.
	 */
	rootFallback?: LspRootFallback;
	/**
	 * The file's actual language server (e.g. "typescript"), as opposed to a
	 * cross-cutting auxiliary scanner (ast-grep, opengrep, ...). Used to split
	 * `diagnostics` into a primary-confirmation section and an auxiliary-
	 * findings section so a page of aux noise never buries whether the real
	 * type checker/compiler confirmed the file clean.
	 */
	primaryServerId?: string;
	/**
	 * #3088: how many of this file's findings the probe lane's own filter stack
	 * dropped (stored disposition, `.pi-lens.json` rule policy, inline
	 * `pi-lens-ignore`). Carried so the batch/directory render can state the
	 * drop as a COUNT rather than let it read as "nothing was wrong here" —
	 * the #1616 suppressed-bucket rule, AGENTS.md shape 10.
	 */
	dispositionSuppressed?: number;
};

/** The only per-file states an explicit batch exposes to an agent. */
export type BatchFileOutcome =
	| "clean"
	| "findings"
	| "unsupported"
	| "unavailable"
	| "failed"
	| "too_large"
	| "inconclusive";

export type BatchOutcomeDetail = {
	file: string;
	outcome: BatchFileOutcome;
	// Absent when the detail arrives through the compact renderer's `details`
	// plumbing (tools/lens-diagnostics.ts), explicitly `undefined` when a
	// producer folds four optional result fields into one reason. Both are the
	// same "no reason" state to `renderBatchOutcomeLines`.
	reason?: string | undefined;
};

/** An exhaustive switch over a closed union: the compiler proves this unreachable. */
function assertNever(what: string, value: never): never {
	throw new Error(`Unhandled ${what}: ${String(value)}`);
}

/** Render the bounded per-file outcomes shared by batch, directory, and fold surfaces. */
export function renderBatchOutcomeLines(
	outcomes: readonly BatchOutcomeDetail[],
	formatFile: (file: string) => string = toDisplayPath,
): string[] {
	const lines: string[] = [];
	for (const outcome of outcomes) {
		switch (outcome.outcome) {
			case "too_large":
				lines.push(
					`${formatFile(outcome.file)}: ${outcome.reason ?? "file too large for LSP diagnostics"}`,
				);
				break;
			case "clean":
			case "findings":
			case "unsupported":
			case "unavailable":
			case "failed":
			case "inconclusive":
				break;
			default:
				assertNever("batch file outcome", outcome.outcome);
		}
	}
	return lines;
}

/** #6175: files whose server declares it reports no diagnostics. */
function noDiagnosticsFilesLine(
	results: readonly FileDiagnosticResult[],
	formatFile: (file: string) => string = toDisplayPath,
): string | undefined {
	const files = results.filter(
		(result) => result.primaryNoDiagnostics === true,
	);
	if (files.length === 0) return undefined;
	const shown = files.slice(0, 5).map((result) => formatFile(result.file));
	const more = files.length - shown.length;
	return `${files.length} file${files.length === 1 ? "" : "s"} where no server checks this file: ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}.`;
}

function batchFileDeadlineMs(): number {
	return positiveIntEnv(
		"PI_LENS_LSP_BATCH_FILE_MS",
		DEFAULT_BATCH_FILE_DEADLINE_MS,
		MAX_TIMER_DELAY_MS,
		"max",
	);
}

// #646: `primaryServerId` moved to clients/lsp/config.ts so this tool and
// tools/lens-diagnostics.ts's mode=full sweep share the exact same
// primary-vs-auxiliary classification instead of each keeping its own copy.

function lspUnavailableMessage(
	filePath: string,
	health: LspHealthLike | undefined,
): string | undefined {
	if (!health || !String(health.health ?? "").startsWith("no_clients")) {
		return undefined;
	}
	const candidates = health.candidateServerIds?.length
		? ` candidates=${health.candidateServerIds.join(",")}`
		: "";
	const reason =
		(health.serverCountAttempted ?? 0) === 0
			? NO_SERVER_REASON
			: "no LSP client is currently ready";
	const stale =
		(health.mergedCount ?? 0) > 0
			? " Showing stale last-known diagnostics below."
			: " No diagnostics were collected.";
	return `LSP unavailable for ${toDisplayPath(filePath)}: ${reason}; ready=${health.serverCountReady ?? 0}/${health.serverCountAttempted ?? 0}.${candidates}.${stale}`;
}

function boundedPositiveInt(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
): number {
	const parsed = typeof value === "number" ? Math.floor(value) : Number.NaN;
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(min, Math.min(max, parsed));
}

/**
 * #631: fan `mapper` out across `items` (a batch/directory file list) while
 * respecting per-LSP-server affinity — previously this was a flat,
 * server-oblivious bounded-concurrency pool (up to `concurrency` files
 * in flight at once, regardless of which server they belonged to). That let
 * a single-language batch (the common case) fire many concurrent touches at
 * the SAME shared, single-threaded LSP server — exactly the pattern #387
 * found doesn't parallelize (it queues server-side and cascades per-file
 * timeouts by queue position) and that `runWorkspaceDiagnostics` (the engine
 * behind `lens_diagnostics mode=full`) has been protected against since #387.
 *
 * Groups `items` by primary server via `groupFilesByPrimaryServer` (the same
 * grouping key `runWorkspaceDiagnostics` uses) and schedules them with
 * `runPerServerGroups` (both extracted from `clients/lsp/index.ts` so this
 * tool shares the real primitive instead of a second hand-copied
 * implementation): at most one in-flight `mapper` call per server group,
 * parallelized across distinct groups up to `concurrency`. A single-language
 * batch collapses to one group and runs effectively serially regardless of
 * `concurrency` — the CORRECT, intended #387 behavior, not a regression.
 *
 * Result order matches `items`' original order (not completion order),
 * matching the old flat pool's positional-assignment behavior — callers may
 * depend on `results[i]` corresponding to `items[i]`.
 *
 * #667: before a group's own per-file loop starts, calls the shared
 * `LSPService.ensureWarmForSweep` warm-check/ensure-warm step (the same one
 * `runWorkspaceDiagnostics` uses for `lens_diagnostics mode=full`) against
 * the group's first file — a no-op when that group's primary server already
 * demonstrated readiness earlier this session, one bounded warm-up round
 * trip otherwise. Fixes the first-few-files-eat-cold-start-timeouts pattern
 * for THIS tool's batch/directory sweep the same way #667 fixed it for the
 * workspace-diagnostics sweep.
 */
/**
 * Project-ignore predicate rooted at `root`, fail-open. Lets a directory scan
 * honor the user's `.pi-lens.json` / `.gitignore` patterns — not just the
 * canonical dir-name list — so `lsp_diagnostics` stays consistent with the
 * workspace-diagnostics walk and every other scan surface (#243/#297/#298). A
 * config-probe error never blocks a scan (matches the walkers' behaviour).
 */
function projectIgnorePredicate(
	root: string,
): (fullPath: string, isDir: boolean) => boolean {
	try {
		const matcher = getProjectIgnoreMatcher(root);
		return (fullPath, isDir) => matcher.isIgnored(fullPath, isDir);
	} catch {
		return () => false;
	}
}

/**
 * #1137: async so a directory read never blocks the event loop (and pi's TUI).
 *
 * This walk was fully synchronous with NO yielding of any kind, bounded only by
 * `maxFiles` *kept* — an ignored-heavy or cloud-backed (OneDrive/network) tree
 * could traverse unboundedly many entries, and a single stalled `readdirSync`
 * held the loop for the whole stall. It is also called once PER FAMILY in
 * `runDirectoryDiagnostics`'s `SCAN_LANGUAGE_PRIORITY` loop (#2434, grouped by
 * family since #2458 fix-round F1), so a directory-mode `lsp_diagnostics`
 * could pay that cost several times over.
 *
 * The traversal is deliberately still **depth-first with immediate descent**
 * (not the shared stack-based `walkTreeStackAsync`): the `maxFiles` cap makes
 * traversal ORDER observable — a stack walk would keep a different subset of
 * files on an over-large tree. Only scheduling changes here; the returned list
 * is identical. Awaiting each directory read is itself the yield point.
 */
async function collectFiles(
	dir: string,
	extensions: string[],
	maxFiles: number,
	isIgnored: (fullPath: string, isDir: boolean) => boolean = () => false,
): Promise<string[]> {
	const files: string[] = [];
	async function walk(current: string): Promise<void> {
		if (files.length >= maxFiles) return;
		let entries: fs.Dirent[];
		try {
			entries = await fs.promises.readdir(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (files.length >= maxFiles) return;
			if (entry.isSymbolicLink()) continue;
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				if (!isExcludedDirName(entry.name) && !isIgnored(full, true))
					await walk(full);
			} else if (
				entry.isFile() &&
				extensions.includes(path.extname(full).toLowerCase())
			) {
				if (isIgnored(full, false)) continue;
				files.push(full);
			}
		}
	}
	await walk(dir);
	return files;
}

export function createLspDiagnosticsTool(
	// #571/#1198: same shared write-ordering token source `lens_diagnostics`
	// mode=full uses (index.ts injects `() => runtime.nextWriteIndex()`). A
	// confirmed result reconciled into the footer reserves its token when the
	// per-file check starts, so settlement order cannot make an older result look
	// newer. Optional/undefined in tests.
	nextWriteIndex?: () => number,
	// #1561: #571 wired this tool's confirmed result into the widget footer and
	// stopped there. The inline-blocker map is a SECOND agent-facing store fed by
	// the same dispatch verdict, and nothing retired it — so pi-lens kept
	// injecting "Unresolved from this turn" for three more turns after answering
	// "confirmed clean" for the same file. index.ts injects
	// `runtime.blockers.retireInlineBlockerOnConfirmedClean`. Optional/undefined in tests.
	onConfirmedNoBlockers?: (info: ConfirmedNoBlockersInfo) => void,
	getService: () => ReturnType<typeof getLSPService> = getLSPService,
	// #4323: the write-time runner leaves an auxiliary the operator turned off
	// (`--no-opengrep`, `opengrep.enabled=false`) unstarted; this probe asks the
	// same owner, `configDisabledAuxiliaryLspServerIds`, through the host's
	// flag resolver. Both hosts inject it (index.ts, mcp/server.ts); omitted
	// in tests, where no flag is set.
	getFlag?: LspDiagnosticsFlagReader,
) {
	return {
		async execute(
			_toolCallId: string,
			params: Record<string, unknown>,
			_signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: {
				cwd?: string;
				signal?: AbortSignal;
				sessionManager?: { getSessionId?: () => string };
				// #6680: the delivery host, forwarded by `lens_diagnostics` so its
				// inspect hints name a tool this host can call.
				host?: LensToolHost;
			},
		) {
			// Escape aborts the turn via ctx.signal; honor both it and the tool-call
			// signal so a batch/directory scan cancels rather than grinding on.
			const signal = combineAbortSignals(_signal, ctx.signal);
			// Stream a throttled progress bar for batch/directory scans (opaque for
			// seconds-to-minutes otherwise).
			const onProgress = makeProgressReporter(
				onUpdate,
				"Scanning LSP diagnostics",
			);
			const typedParams = params as {
				path?: string;
				paths?: string[];
				severity?: string;
				concurrency?: number;
				waitMs?: number;
				serverScope?: string;
				// #4577 R2-2: internal provenance, set only by
				// `tools/lens-diagnostics.ts` when it injects its own cwd default.
				pathAlreadyResolved?: boolean;
				// #5371: the same provenance for `paths`. Set only by
				// `tools/lens-diagnostics.ts`, which reads the list through the shared
				// reader — host-resolved once, and with any glob entry already expanded
				// into the files it names. Re-resolving an expanded entry is #5047 F2.
				pathsAlreadyResolved?: boolean;
				// #6680: forwarded by `lens_diagnostics` on its source=lsp route.
				auxiliary?: unknown;
				includeRules?: unknown;
				excludeRules?: unknown;
				ruleOffset?: unknown;
			};
			// #6680: fail closed before any finding is rendered, exactly like an
			// unknown severity tier above.
			const auxParsed = parseAuxiliaryParams({
				auxiliary: typedParams.auxiliary,
				includeRules: typedParams.includeRules,
				excludeRules: typedParams.excludeRules,
				ruleOffset: typedParams.ruleOffset,
			});
			if (!auxParsed.ok) return auxParsed.refusal;
			const auxiliaryParams = auxParsed.params;
			const auxHost = ctx.host;
			const severity = (typedParams.severity ?? "all") as string;
			// #5138 D9: an unknown tier used to fall through `applySeverityFilter`'s
			// `?? 0` and return EVERY diagnostic, as if the requested tier had
			// matched. Refuse before any finding is rendered.
			const refused = unknownSeverityRefusal(severity);
			if (refused) return refused;
			const cwd = ctx.cwd ?? process.cwd();
			const concurrency = boundedPositiveInt(
				typedParams.concurrency,
				DEFAULT_BATCH_CONCURRENCY,
				1,
				MAX_BATCH_CONCURRENCY,
			);
			const waitMs =
				typeof typedParams.waitMs === "number" && typedParams.waitMs >= 0
					? Math.floor(typedParams.waitMs)
					: undefined;
			const serverScope: "primary" | "all" =
				typedParams.serverScope === "primary" ? "primary" : "all";
			// #4956 F2: the servers this check leaves unstarted: an auxiliary the
			// operator switched off, and an opt-in one they turned on (the all-server
			// door never starts it), so the report names both as not run.
			// #6418: a project-scoped auxiliary switch resolves for the target file,
			// so a nested project's override decides that file instead of the cwd.
			const excludeServerIdsForFile = getFlag
				? (filePath: string) =>
						auxiliaryServersNotRun(
							(name, path) => getFlag(name, path, cwd),
							filePath,
						)
				: undefined;

			const lspService = getService();
			if (!lspService) {
				return {
					content: [
						{ type: "text" as const, text: "LSP service not available." },
					],
					isError: true,
					details: {},
				};
			}

			// #6541: a batch the call refuses asks no server anything, so it is
			// refused before the look below, which may send events and closes.
			let rawPaths: string[] = [];
			if (Array.isArray(typedParams.paths) && typedParams.paths.length > 0) {
				if (typedParams.paths.length > MAX_BATCH_FILES) {
					return {
						content: [
							{
								type: "text" as const,
								text: `paths accepts at most ${MAX_BATCH_FILES} files; received ${typedParams.paths.length}.`,
							},
						],
						isError: true,
						details: { mode: "batch", filesChecked: 0 },
					};
				}
				rawPaths = typedParams.paths.filter(
					(entry): entry is string =>
						typeof entry === "string" && entry.trim().length > 0,
				);
				if (rawPaths.length !== typedParams.paths.length) {
					return {
						content: [
							{
								type: "text" as const,
								text: "paths must contain non-empty file paths.",
							},
						],
						isError: true,
						details: { mode: "batch", filesChecked: 0 },
					};
				}
			}

			// #4532 gap 5: the `tool_call` look walks at most once per
			// `PI_LENS_DECLARATION_LOOK_MS` (2 s), so a declaration file created
			// inside that window reached no server before this answer: the importer
			// kept `Cannot find name` on call 1 and cleared only after a later bash
			// result's walk. This is the extension route's half of the gap-13 rule,
			// and it rides the same pre-answer seam as the sweep below. `"always"`
			// walks on this look whatever the interval says; the walk is bounded per
			// root (`DECLARATION_WALK_MAX_DIRS`/`_FILES`), and it runs before the
			// sweep so a client a publish restarts receives the re-push that follows.
			// #5005 F3: the caller's signal rides along, so an abandoned answer is
			// neither held by this walk nor paying for it.
			// #5501: an MCP hover may have spawned a server before this cwd's first
			// look, so the look names the live clients' epoch for the config files
			// it finds; without it a manifest fixed in between was only recorded.
			// #4535: and it runs at the asked files' own server roots too.
			const named = Array.isArray(typedParams.paths)
				? typedParams.paths
				: [typedParams.path];
			const resolved =
				typedParams.pathAlreadyResolved === true ||
				typedParams.pathsAlreadyResolved === true;
			const { mayBeStale, diskStamp } = await lookBeforeAnswer(
				cwd,
				named.flatMap((entry) =>
					typeof entry === "string" && entry.trim().length > 0
						? [resolved ? entry : resolveHostToolPath(entry, cwd)]
						: [],
				),
				lspService,
				signal,
			);

			// #4532 gap 13: a document the server already holds may have changed
			// outside pi (a `cp`, a bash write) since pi last synced it. The touch
			// below re-syncs only the files this call names, and its own drift
			// sweep is rate-limited and not awaited, so a held file the named file
			// depends on answered stale on the first call and clean on the second.
			// The full forced sweep checks every held document and re-pushes each
			// drifted one before any answer is read; it sends nothing for a held
			// document whose bytes are unchanged. `lookBeforeAnswer` runs it.

			if (rawPaths.length > 0) {
				// Preserve input order (including duplicate entries); normalize each
				// path before grouping so Windows separators and dot segments cannot
				// change cache/group identity. `paths` is documented as "Files or
				// directories to filter", so directory entries expand through the
				// scalar `path` route's own bounded walk (#3965) — reaching the
				// per-file collector verbatim counted a `failed` outcome for the
				// directory and silently dropped its whole subtree.
				// #4577 M2: each entry is a host-supplied tool path, so the
				// relative→absolute step is the shared host resolver
				// (`resolveHostToolPath`, which follows the
				// running pi version), which also ignores `cwd` whenever the entry is already
				// absolute. `normalizeMapKey` still needs it — it never resolves
				// against `cwd` (a cwd fold there broke every monorepo, #2490) — and
				// then adopts on-disk CASING so an agent-typed, possibly mis-cased
				// entry keys `reconcileScanDiagnostics`'s widget-state write the same
				// way a canonical writer (clients/pipeline.ts's ctx.filePath) does.
				const expanded = await expandPathsToFiles(
					cwd,
					rawPaths,
					typedParams.pathsAlreadyResolved === true,
				);
				if (expanded.files.length === 0) {
					// A requested directory with no eligible file (empty, unreadable,
					// or fully excluded) is a real "nothing to check" answer, not a
					// per-file failure — the same sentence the scalar directory route
					// renders for it.
					const { listed, text } = describeDirectoriesWithoutFiles(
						expanded.directoriesWithoutFiles,
					);
					return {
						content: [{ type: "text" as const, text }],
						details: {
							mode: "batch",
							severity,
							filesChecked: 0,
							directoriesWithoutFiles: listed,
						},
					};
				}
				return runBatchFileDiagnostics(
					expanded.files,
					severity,
					lspService,
					{
						concurrency,
						waitMs,
						signal,
						onProgress,
						nextWriteIndex,
						serverScope,
						cwd,
						onConfirmedNoBlockers,
						excludeServerIdsForFile,
						mayBeStale,
						diskStamp,
						auxiliaryParams,
						host: auxHost,
					},
					expanded,
				);
			}

			const rawPath = typedParams.path;
			if (!rawPath || rawPath.trim().length === 0) {
				return {
					content: [
						{
							type: "text" as const,
							text: "path or paths is required.",
						},
					],
					isError: true,
					details: {},
				};
			}
			// #3184: the single-`path` sibling of the `paths` batch above, and
			// keyed the same way — `runFileDiagnostics` hands this straight to
			// `reconcileScanDiagnostics`, whose `normalizeEphemeralMapKey` key
			// derivation folds neither dot segments nor casing. Same expression as
			// :444 so both modes of this tool write under ONE key per file.
			// #4577 M2: the entry is a host-supplied tool path like any other, so it
			// resolves through the shared host resolver (it follows the running pi
			// version). `normalizeMapKey` then adopts
			// on-disk CASING where the path exists — an agent-typed, possibly
			// mis-cased `path` entry must key `reconcileScanDiagnostics`'s
			// widget-state write the same way a canonical writer
			// (clients/pipeline.ts's ctx.filePath) does. A bare `path.resolve(cwd,
			// rawPath)` pinned `~/x` under the session cwd, a path that cannot
			// exist (#4576).
			// #4577 R2-2: an internally generated default (`scope=workspace`'s
			// injected cwd) is already an absolute identity, so it skips the
			// resolver: folding its bytes named a sibling that does not exist and
			// failed the whole scan. `normalizeMapKey` still applies — it folds no
			// unicode spaces, only separators, dot segments and on-disk casing.
			const absPath = normalizeMapKey(
				typedParams.pathAlreadyResolved === true
					? rawPath
					: resolveHostToolPath(rawPath, cwd),
			);

			let stat: fs.Stats;
			try {
				stat = fs.statSync(absPath);
			} catch {
				return {
					content: [
						{
							type: "text" as const,
							text: `Path not found: ${toDisplayPath(absPath)}`,
						},
					],
					isError: true,
					details: {},
				};
			}

			if (stat.isDirectory()) {
				return runDirectoryDiagnostics(absPath, severity, lspService, {
					concurrency,
					waitMs,
					signal,
					onProgress,
					nextWriteIndex,
					serverScope,
					cwd,
					onConfirmedNoBlockers,
					excludeServerIdsForFile,
					mayBeStale,
					diskStamp,
					auxiliaryParams,
					host: auxHost,
				});
			}
			return runFileDiagnostics(
				absPath,
				severity,
				lspService,
				waitMs,
				nextWriteIndex,
				serverScope,
				cwd,
				onConfirmedNoBlockers,
				excludeServerIdsForFile?.(absPath),
				mayBeStale(absPath),
				ctx.sessionManager?.getSessionId?.(),
				auxiliaryParams,
				auxHost,
			);
		},
	};
}

/**
 * #5487: why a primary that announced its readiness gave no verdict, from the
 * touch's own reason (`TouchFileResult.inconclusiveReason`) and, for a failed
 * load, the server's message.
 */
type ServerNotReady = {
	reason: "server-loading" | "server-load-failed" | "missing-module";
	detail?: string;
};

function serverNotReadyOf(
	touched: TouchFileResult | undefined,
): ServerNotReady | undefined {
	// Only an inconclusive touch carries a reason.
	const reason = touched?.inconclusiveReason;
	if (
		reason !== "server-loading" &&
		reason !== "server-load-failed" &&
		reason !== "missing-module"
	) {
		return undefined;
	}
	return {
		reason,
		...(touched?.inconclusiveDetail !== undefined && {
			detail: touched.inconclusiveDetail,
		}),
	};
}

function touchWaitLapsed(touched: TouchFileResult | undefined): boolean {
	const reason = touched?.inconclusiveReason;
	return (
		reason === "diagnostics-wait" ||
		reason === "notify-write" ||
		reason === "mixed"
	);
}

/**
 * #5487: the cause and the next step, one wording for every route. "Timed
 * out" sends an agent to wait or retry, which never fixes a broken manifest.
 */
function serverNotReadyText(notReady: ServerNotReady): string {
	if (notReady.reason === "server-loading") {
		return "server still loading the workspace; retry shortly";
	}
	const detail = notReady.detail;
	if (notReady.reason === "missing-module") {
		return `a deleted module is still declared${detail ? ` (${detail})` : ""}, and the compiler leaves out the errors that follow from it; remove its \`mod\` line or restore the file`;
	}
	return `workspace failed to load${detail ? ` (${detail})` : ""}; fix the project manifest`;
}

/**
 * #5258: the evidence a collection carries that a server answered for this
 * file's current content.
 *   - `none`: no recognized confirmation kind (the `getDiagnostics` fallback,
 *     an incumbent answer without one, or a kind this build does not know).
 *     Nothing answered, so nothing here is clean.
 *   - `trusted`: a recognized kind that speaks for the primary: a
 *     primary-scope touch (it runs the primary's own confirmation, TypeScript's
 *     sync request included), a touch whose primary is not TypeScript, or the
 *     warm incumbent's answer (its `with-auxiliary` touch confirms TypeScript
 *     on a publication, on the judged silence the per-edit path accepts, or
 *     on a lapsed wait its gate does not retire, which #6026 owns).
 *   - `aggregate`: a recognized kind from a local all-scope TypeScript touch.
 *     The aggregate gate can settle on silence plus a liveness ping, so the
 *     primary's own answer is a row it published, a capability tier that is
 *     not silent-on-clean, or the tsserver sync request.
 */
type PrimaryAnswer = "none" | "trusted" | "aggregate";

/** #5258: one wording for a read no recognized confirmation answered. */
const NO_ANSWER_REASON =
	"no language server answer for this file's current content arrived";

function primaryNoAnswerLine(primaryId: string | undefined): string {
	return (
		`Primary LSP${primaryId ? ` (${primaryId})` : ""}: unconfirmed — ` +
		`${NO_ANSWER_REASON}. NOT the same as 0 diagnostics; re-check after ` +
		"the next edit."
	);
}

/** #4535: the reason a file `lookBeforeAnswer` could not vouch for names. */
export const STALE_RISK_REASON =
	"a file it reads may have been changed by another program, and the project is too large to check for that (or the check failed)";

type DiagnosticsCollectionResult = {
	diagnostics: LSPDiagnostic[];
	tooLargeReason?: string;
	skipReason?: "outside-project-root";
	/**
	 * #570: true when the priming `touchFile` call could not confirm its
	 * result (notify write and/or diagnostics wait timed out) before the
	 * follow-up `getDiagnostics` read below. An empty result in that case is
	 * NOT a confirmed clean answer — treat it the same as the existing
	 * "unconfirmed" (silent-on-clean server) bucket rather than reporting a
	 * bare 0.
	 */
	timedOut: boolean;
	/** #6592: `timedOut` is a deadline that passed, not a server still at work. */
	waitLapsed?: boolean;
	/** #5487: see {@link FileDiagnosticResult.serverNotReady}. */
	serverNotReady?: ServerNotReady;
	/**
	 * #5258: what answered for this content, read by `resolvePrimaryVerdict`
	 * and nothing else. Distinct from merely receiving an empty array.
	 */
	answer: PrimaryAnswer;
	/**
	 * #1470/#1493: server ids the touch carries no evidence for — an auxiliary whose
	 * push wait was cut off by the aux grace timer (#1470), or one that stayed silent
	 * with no stored publication for this content (#1493). Empty when every spawned
	 * server got to answer. The touch's `answer` stays a confirmation in that case: the primary's
	 * own confirmation is untouched, and conflating the two would report a hung or
	 * silent opengrep as "typescript could not confirm clean", a different lie. The caller
	 * demotes the FILE-level verdict to "unconfirmed" while keeping the primary line
	 * honest.
	 */
	unconfirmedServerIds: readonly string[];
	/** #6175: every primary declares it reports no diagnostics (wording only). */
	primaryNoDiagnostics: boolean;
	/** #6175: auxiliaries whose answer stands beside a no-diagnostics primary. */
	answeredServerIds: readonly string[];
	/**
	 * #6083: did the primary answer this read? The touch's own shared
	 * verdict (`touchPrimaryAnswered`), carried here so no verdict below
	 * re-reads `diagnosticsUnsupportedServerIds` or `confirmation`.
	 */
	primaryAnswered: boolean;
	/**
	 * A custom server with no pull provider has not published (unconfirmed,
	 * #5128) — the CAUSE label for the one rendering sentence and the
	 * verdict's `unanswered: false` distinction, derived once at collect
	 * from the touch's ids. Verdicts read `primaryAnswered`.
	 */
	primaryDiagnosticsUnsupported: boolean;
	/**
	 * #4322: the file has a language server, but the touch acquired only
	 * auxiliaries (`inconclusiveReason: "primary-unavailable"`). Whatever the
	 * result holds came from auxiliaries, so it is never a clean verdict for
	 * the file.
	 */
	primaryUnavailable?: string;
	/** #4403: why, so a count over many files can say it too. */
	primaryUnavailableCause?: PrimaryUnavailableCause;
	/**
	 * #4322: this read acquired no client at all: the touch resolved none and
	 * the `getDiagnostics` fallback's own health record says `no_clients`.
	 * Whatever the result holds is the last known answer, from any server.
	 * Read from this call's fallback, never from an earlier call's record.
	 */
	noClientAnswered?: true;
	/**
	 * #692: the file content read while collecting (undefined only when the
	 * read itself failed) — reused by the widget-reconcile caller so it can
	 * derive `fileRole` for `retagAuxiliaryDiagnostics`'s `skipTestFiles` gate
	 * without a second disk read.
	 */
	content?: string;
	/**
	 * #1095: content binding of the collected result — whether these diagnostics
	 * were computed against current disk. `boundToCurrentDisk === false` means the
	 * server's view diverged from disk; the caller demotes such a result to
	 * "unconfirmed" so a stale-but-fresh-looking result never re-cements the
	 * widget (#1092). Undefined when no touch produced one (the getDiagnostics
	 * fallback) → treated as "unknown" (no demotion). A warm-attach answer always
	 * carries one (#5030).
	 */
	binding?: DiagnosticBinding;
	/**
	 * #4645: the warm incumbent's membership answer for this file. This process
	 * has no live client to ask, so the demotion pipeline takes it in place of
	 * its own probe; absent on every local read and from an older incumbent.
	 */
	projectIdentity?: TsserverProjectIdentity;
};

async function collectDiagnosticsForFile(
	absPath: string,
	lspService: NonNullable<ReturnType<typeof getLSPService>>,
	/**
	 * #3041: project root the per-rule `ignores` globs (#965) are resolved
	 * against. ast-grep's LSP publishes per-document diagnostics without
	 * applying them, so this standalone `source=lsp` query has to — the same
	 * carve-out the NAPI runner applies on the same file. Positioned before the
	 * optional parameters so it is structurally REQUIRED: an optional
	 * `string | undefined` would silently disable the carve-out for whichever
	 * caller forgot to pass it.
	 */
	scanRoot: string,
	waitMs?: number,
	serverScope: "primary" | "all" = "all",
	// #4323: auxiliaries the operator's configuration turns off. Both the touch
	// and the clientless fallback below leave them unacquired.
	excludeServerIds?: ReadonlySet<string>,
	/**
	 * #5306: true only for the explicit single-file query (`runFileDiagnostics`).
	 * It takes the global `lsp.queryMaxFileLines` line limit and lets an explicit
	 * `waitMs` exceed the per-server aggregate wait. Batch, directory and sweep
	 * callers leave it unset and keep the shared 5000-line bound and budgets.
	 * It names the conversation that gets the answer (#6094) and the tool that
	 * asked.
	 */
	explicitQuery?: { sessionId: string | undefined; source: string },
): Promise<DiagnosticsCollectionResult> {
	let timedOut = false;
	let serverNotReady: ServerNotReady | undefined;
	let content: string | undefined;
	// `touchFile` is the authoritative collection boundary for every scope: it
	// preserves per-touch timeout, content-binding, and silent-clean confirmation
	// metadata while returning diagnostics from only the requested clients. The
	// getDiagnostics fallback below remains for the two states a REAL service
	// still reaches: the file read threw (no content to touch with), or the
	// touch resolved no clients and returned `undefined` (clients/lsp/index.ts
	// `touchFile`'s `no_clients`/`destroyed` returns). #2598 deleted the third
	// reason — "an older/mock service without touchFile" — because the real
	// `LSPService` has always defined the method unconditionally, so that arm
	// was reachable only from a partial test double (AGENTS.md shape 7).
	// #1179: the result is an explicit wrapper so side-channel fields survive
	// array copies; confirmation was added when Marksman's lower-level clean verdict
	// proved that a successful empty collection also needs explicit provenance.
	let touched: TouchFileResult | undefined;
	try {
		content = fs.readFileSync(absPath, "utf-8");
		const contentLimit = explicitQuery
			? exceedsExplicitQueryLimits(content)
			: exceedsLspSyncLimits(content);
		if (contentLimit.tooLarge) {
			const reason = `file too large for LSP diagnostics (${contentLimit.reason})`;
			recordDegradationOnce({
				kind: "lsp-diagnostics-file-too-large",
				subject: absPath,
				reason,
			});
			return {
				diagnostics: [],
				timedOut: false,
				answer: "none",
				unconfirmedServerIds: [],
				primaryNoDiagnostics: false,
				answeredServerIds: [],
				primaryAnswered: false,
				primaryDiagnosticsUnsupported: false,
				content,
				tooLargeReason: reason,
			};
		}
		if (isWarmAttached()) {
			// The local sweep's default service wait is bounded to the same
			// 15-second per-file envelope used by the workspace sweep. An explicit
			// waitMs remains the tighter caller-selected cap.
			const attachedBudgetMs = waitMs ?? 15_000;
			const attached = await tryWarmAttachedDiagnostics(
				absPath,
				content,
				attachedBudgetMs,
				"sweep",
				serverScope === "all"
					? enabledDefaultAuxiliaryServerIds(excludeServerIds)
					: [],
				undefined,
				// #6433: the local touch below is a saved touch, so the warm request
				// carries the same declaration.
				true,
			);
			if (attached?.available) {
				// #4944: the incumbent answers every auxiliary; a switched-off one's
				// rows and coverage-gap name are not this check's answer.
				const answer = dropExcludedServers(attached.response, excludeServerIds);
				const scopedDiagnostics =
					serverScope === "primary"
						? answer.diagnostics.filter(
								(item) => item.serverId === primaryServerId(absPath),
							)
						: answer.diagnostics;
				const filtered = applyAuxiliarySuppressions(
					scopedDiagnostics,
					content,
					{
						fileRole: testGateRole(absPath),
						filePath: absPath,
						scanRoot,
					},
				);
				return {
					diagnostics: filtered,
					timedOut: false,
					// #1253: the incumbent's touch carries the same confirmation
					// provenance a local touch does (an `available: true` answer is
					// already gated on `fresh && !inconclusive`, but that is NOT
					// evidence a silent-on-clean server was confirmed — only the
					// explicit flag is). #1470: `"partial"` counts, for the same
					// reason the local touch branch below accepts it — the
					// incumbent's primary confirmed; only a named auxiliary did not.
					// #5258 (#5658 review F1): this process has no local client, so
					// the incumbent's kind is the whole answer. TypeScript used to
					// fall through to a local classification that found no snapshot
					// and read clean whatever the incumbent sent; an answer with no
					// recognized kind now reads unconfirmed. The incumbent touches
					// `with-auxiliary`, never the all-scope liveness gate; it
					// confirms TypeScript on a publication, on the cascade class's
					// judged silence, or on a lapsed wait its gate does not retire
					// (#6026 owns that last path), so a confirmed kind is the
					// incumbent's word, not proof of a publication.
					answer: touchPrimaryAnswered(attached.response) ? "trusted" : "none",
					// #1470: the incumbent's narrowed verdict, carried as an explicit DTO
					// field across the socket. An older incumbent omits it → empty → the
					// pre-#1470 handling, unchanged.
					unconfirmedServerIds: answer.unconfirmedServerIds ?? [],
					primaryNoDiagnostics: answer.primaryNoDiagnostics === true,
					answeredServerIds: answer.answeredServerIds ?? [],
					// #6083: the incumbent's verdict crosses the socket;
					// ids never do, so the cause label derives from the
					// verdict field as the local branch does (F3).
					primaryAnswered: touchPrimaryAnswered(answer),
					primaryDiagnosticsUnsupported:
						answer.primaryAnswered === false && answer.inconclusive !== true,
					...(answer.skipReason !== undefined && {
						skipReason: answer.skipReason,
					}),
					content,
					...(attached.response.projectIdentity !== undefined && {
						projectIdentity: attached.response.projectIdentity,
					}),
					// #5030: the incumbent's content binding, so a stale-bound answer
					// is demoted to unconfirmed (`boundMismatch`) like a local one. An
					// incumbent that sends none reads as not current.
					binding: warmAnswerBinding(answer),
				};
			}
		}
		touched = await lspService.touchFile(absPath, content, {
			diagnostics: "document",
			collectDiagnostics: true,
			maxClientWaitMs: waitMs,
			...(explicitQuery && {
				explicitQuery: true,
				sessionId: explicitQuery.sessionId,
			}),
			// #6094 r5: every route waits out a trait primary's
			// progress-begin window inside its wait budget (#6094 r4);
			// the #5306 `explicitQuery` wait floor above stays
			// single-file only, so a batch `waitMs` never widens its touch.
			waitOutProgressBeginWindow: true,
			source: explicitQuery?.source ?? "lsp_diagnostics",
			clientScope: serverScope,
			excludeServerIds,
			// #3405: the caller asked whether THIS file is clean right now, and the
			// content above was just read from disk — so it is the file's saved
			// state. Without the save a save-triggered server answers zero
			// diagnostics for every file in the query, which this path would report
			// as clean.
			saved: true,
		});
		// #4322: a missing language server is not a deadline; it is reported
		// through `primaryUnavailable` below, with its own wording.
		timedOut =
			touched?.inconclusive === true &&
			touched.inconclusiveReason !== "primary-unavailable";
		serverNotReady = serverNotReadyOf(touched);
	} catch {
		// Non-fatal: getDiagnostics may still have stale/health information.
	}

	// Only fall through to the unscoped getDiagnostics() read when the touch
	// produced nothing to read — it threw, the file read threw before it ran, or
	// it resolved no clients at all. When touched IS defined it's already the
	// answer — reusing it is what makes serverScope:"primary" actually skip
	// auxiliary scanners and drops the common case back to a single LSP round
	// trip instead of two.
	const diagnostics =
		touched !== undefined
			? touched.diags
			: await lspService.getDiagnostics(
					absPath,
					waitMs !== undefined ? "document" : "full",
					excludeServerIds,
				);
	// #4322: the fallback writes a health record on every path past root
	// admission (touchFile declines an outside-root file before this runs), so
	// this is the record of the answer just read.
	const fallbackHealth =
		touched === undefined
			? (lspService.getDiagnosticsHealth?.(absPath) as
					| LspHealthLike
					| undefined)
			: undefined;
	// #586: honor each auxiliary profile's native inline-suppression comment
	// (e.g. opengrep's `// nosemgrep`, #441) the same way the per-edit dispatch
	// runner does — previously this standalone query path ignored it entirely.
	// #692: also honor a profile's `skipTestFiles` gate (e.g. ast-grep, #687) —
	// this standalone-query path had no test-file gating of its own, so an
	// `lsp_diagnostics` check on a test file surfaced ast-grep findings the
	// per-edit dispatch runner would have suppressed. `content` is only unset
	// if the read itself failed above; fail-open (no filtering) rather than
	// lose diagnostics over an unrelated read error.
	const filtered =
		content !== undefined
			? applyAuxiliarySuppressions(diagnostics, content, {
					fileRole: testGateRole(absPath),
					filePath: absPath,
					scanRoot,
				})
			: diagnostics;
	// #1095: surface the touch's content binding (only a touch that resolved
	// clients carries one; the getDiagnostics fallback leaves it undefined →
	// "unknown", no demotion).
	const binding = touched?.binding;
	// #1470: `"partial"` counts here. The answer is about the PRIMARY's own
	// verdict — and a partial touch is one whose primary confirmed while an
	// auxiliary was cut off. Excluding it would render "Primary LSP:
	// unconfirmed" for a primary that did confirm. The coverage gap is carried
	// separately, below. A primary-scope touch runs the primary's own
	// confirmation path (TypeScript's sync fallback included); an all-scope
	// TypeScript touch can settle on the aggregate silent-clean gate without
	// it, so its primary is checked again (`resolvePrimaryVerdict`).
	const answer: PrimaryAnswer = !touchPrimaryAnswered(touched)
		? "none"
		: serverScope === "primary" || primaryServerId(absPath) !== "typescript"
			? "trusted"
			: "aggregate";
	const primaryUnavailable = describePrimaryUnavailable(
		touched,
		fallbackHealth,
		absPath,
	);
	const noClientAnswered =
		fallbackHealth !== undefined &&
		String(fallbackHealth.health ?? "").startsWith("no_clients");
	return {
		diagnostics: filtered,
		timedOut,
		...(timedOut && { waitLapsed: touchWaitLapsed(touched) }),
		...(serverNotReady !== undefined && { serverNotReady }),
		skipReason: touched?.skipReason,
		answer,
		...(noClientAnswered && { noClientAnswered: true as const }),
		...(primaryUnavailable !== undefined && {
			primaryUnavailable: primaryUnavailable.text,
			primaryUnavailableCause: primaryUnavailable.cause,
		}),
		// #1470: only a touch that resolved clients contributes a coverage gap;
		// the getDiagnostics fallback never reports one, which is honest — that
		// path claims no confirmation at all.
		unconfirmedServerIds: touchCoverageGap(touched),
		primaryNoDiagnostics: touched?.primaryNoDiagnostics === true,
		answeredServerIds: touched?.answeredServerIds ?? [],
		primaryAnswered: touchPrimaryAnswered(touched),
		// #6083: the cause label. The producer's unsupported ids, or its
		// explicit `primaryAnswered: false` on a completed (non-inconclusive)
		// touch — the warm-shaped touch whose ids never crossed. A touch
		// that merely carries no confirmation is no-cause: it stays the
		// `unanswered` read below, whose rows write no footer row.
		primaryDiagnosticsUnsupported:
			touched?.primaryAnswered === false && touched.inconclusive !== true
				? true
				: touched?.primaryAnswered === undefined &&
					(touched?.diagnosticsUnsupportedServerIds ?? []).length > 0,
		content,
		binding,
	};
}

/**
 * #6051: the launch outcome of a primary whose every candidate path came back
 * `tool-not-found`. The binary is what is missing, so no sentence about a
 * project root may stand in for it.
 */
function describeLaunchNotFound(
	serverId: string | undefined,
): string | undefined {
	const outcome =
		serverId === undefined ? undefined : getLspLaunchNotFound(serverId);
	// Without Node the binary is beside the point: the cause says Node.
	return outcome === undefined || serverLacksNode(serverId as string)
		? undefined
		: `${outcome.serverName} was not found at any launch path (tried: ${outcome.tried.join(", ")}); install it or put it on PATH`;
}

/**
 * #4806, #6051: the durable cause named beside "no primary answered". A launch
 * that found no binary wins over the root verdict: the root sentence stays for
 * a server that never ran at all (declined at a project-less root, #4806).
 */
function describeUnavailableReason(
	serverId: string | undefined,
	rootFallback: LspRootFallback | undefined,
): string | undefined {
	return (
		describeLaunchNotFound(serverId) ??
		(rootFallback && describeRootFallback(rootFallback, false))
	);
}

/**
 * #4322: the reason no language server answered for a file, or undefined when
 * one did (or nothing says otherwise). Two shapes reach here: the touch
 * acquired only auxiliaries, or none and the operator disabled the primary,
 * and names the primaries that did not answer (`inconclusiveReason:
 * "primary-unavailable"`); or the touch acquired no client and the
 * `getDiagnostics` fallback acquired no primary: only auxiliaries, or no
 * client at all (`unavailablePrimaryServerIds` non-empty). The service derives
 * both lists with one rule (`UnansweredPrimaries` in clients/lsp/index.ts), so
 * either way no primary answered. #4403: each record also lists the ones the
 * operator disabled, so the cause comes from the read, not from config.
 */
export function describePrimaryUnavailable(
	touched: TouchFileResult | undefined,
	fallbackHealth: LspHealthLike | undefined,
	filePath?: string,
): { text: string; cause: PrimaryUnavailableCause } | undefined {
	let serverIds: readonly string[];
	let disabledServerIds: readonly string[];
	let carriedCause: PrimaryUnavailableCause | undefined;
	if (touched?.inconclusiveReason === "primary-unavailable") {
		// The verdict always names the primary (clients/lsp/index.ts).
		serverIds = touched.inconclusiveServerIds ?? [];
		disabledServerIds = touched.disabledPrimaryServerIds ?? [];
		carriedCause = touched.primaryUnavailableCause;
	} else if (fallbackHealth?.unavailablePrimaryServerIds?.length) {
		serverIds = fallbackHealth.unavailablePrimaryServerIds;
		disabledServerIds = fallbackHealth.disabledPrimaryServerIds ?? [];
		carriedCause = fallbackHealth.primaryUnavailableCause;
	} else {
		return undefined;
	}
	// The service computes the cause once (`unansweredPrimaries`); a record
	// without one (an older shape or a test double) is classified from its ids.
	const cause =
		carriedCause ?? primaryUnavailableCause(serverIds, disabledServerIds);
	const refused = filePath
		? refusedLspRootReason(filePath, serverIds)
		: undefined;
	return {
		text:
			`Primary LSP (${serverIds.join(", ")}): not available — no primary ` +
			`language server answered for this file (${PRIMARY_UNAVAILABLE_CAUSE[cause]}). ` +
			"NOT the same as 0 diagnostics; auxiliary scanners do not check the " +
			"language itself." +
			(refused ? ` ${refused}.` : ""),
		cause,
	};
}

function diagnosticsToFileDiags(
	file: string,
	diagnostics: LSPDiagnostic[],
): FileDiag[] {
	return diagnostics.map((d) => ({
		file,
		line: d.range?.start?.line,
		character: d.range?.start?.character,
		severity: d.severity,
		message: d.message,
		source: d.source,
		serverId: d.serverId,
		code: d.code,
	}));
}

/**
 * #533: the primary's capability tier, read only when the primary published
 * nothing for an aggregate touch. Reuses the capability-snapshot classifier
 * the #458 cascade lane already trusts (`classifyCascadeWaitTier`) so this
 * tool's notion of "silent tier-3" stays in lockstep with the rest of the LSP
 * layer. `undefined` when the primary has no live snapshot (the wait policy
 * reads that as `waits`, which is no evidence of an answer) or the read
 * failed (#5258, shape 10: recorded, never a pass).
 */
async function readPrimaryTier(
	file: string,
	lspService: NonNullable<ReturnType<typeof getLSPService>>,
): Promise<ReturnType<typeof classifyCascadeWaitTier> | undefined> {
	try {
		const capabilities = await lspService.getCapabilitySnapshots(file);
		const primaryId = primaryServerId(file);
		if (!capabilities.some((entry) => entry.serverId === primaryId)) {
			return undefined;
		}
		return classifyCascadeWaitTier(lspService, file, capabilities);
	} catch (cause) {
		recordDegradationOnce({
			kind: "lsp-empty-classification-failed",
			subject: file,
			reason: `the silent-on-clean classification of an empty answer failed (${cause instanceof Error ? cause.message : String(cause)}); the file reads unconfirmed, not clean`,
		});
		return undefined;
	}
}

/**
 * #5258: the one positive predicate behind every clean this tool reports. A
 * file is `proven` only when a server answered for its current content: a
 * recognized confirmation kind that speaks for the primary, a row the primary
 * published on an aggregate touch, a capability tier that is not
 * silent-on-clean, or the tsserver sync request (#611). A missing or unknown
 * confirmation is `unanswered`, and so is an aggregate touch whose primary
 * gave none of those three; a timeout, a skip, a custom server that has
 * not published (#5128) and a missing primary (#4322) are unproven too.
 *
 * `confirmation` is then `"clean"` (proven, nothing at this severity),
 * `undefined` (proven, with findings) or `"unconfirmed"` (unproven, findings
 * or not), so an absent field never stands for an unanswered file. The later
 * demotions (content binding, root fallback, auxiliary gap) only lower it.
 */
async function resolvePrimaryVerdict(
	file: string,
	severity: string,
	collected: Pick<
		DiagnosticsCollectionResult,
		| "diagnostics"
		| "answer"
		| "timedOut"
		| "skipReason"
		| "primaryUnavailable"
		| "primaryDiagnosticsUnsupported"
	>,
	lspService: NonNullable<ReturnType<typeof getLSPService>>,
): Promise<{
	confirmation: "clean" | "unconfirmed" | undefined;
	diagnostics: LSPDiagnostic[];
	unanswered: boolean;
}> {
	const raw = collected.diagnostics;
	const proven = (rows: LSPDiagnostic[]) => ({
		confirmation:
			applySeverityFilter(rows, severity).length === 0
				? ("clean" as const)
				: undefined,
		diagnostics: rows,
		unanswered: false,
	});
	const unproven = (unanswered: boolean) => ({
		confirmation: "unconfirmed" as const,
		diagnostics: raw,
		unanswered,
	});
	if (
		collected.primaryDiagnosticsUnsupported ||
		collected.skipReason !== undefined ||
		collected.primaryUnavailable !== undefined ||
		// #570: a timed-out priming check is never a confirmed answer; its
		// rows are shown, and the rendered text names the deadline.
		collected.timedOut
	) {
		return unproven(false);
	}
	switch (collected.answer) {
		case "none":
			return unproven(true);
		case "trusted":
			return proven(raw);
		case "aggregate": {
			const primaryId = primaryServerId(file);
			if (raw.some((row) => row.serverId === primaryId)) return proven(raw);
			const tier = await readPrimaryTier(file, lspService);
			if (tier !== undefined && tier !== "tier3-silent") return proven(raw);
			// #611: a silent-on-clean primary (classic typescript-language-server)
			// answers only through the sync request. Its rows are the primary's,
			// so they carry its id beside any auxiliary rows.
			const sync = await attemptTsserverSyncDiagnostics(file, lspService);
			// PR #6027 review B3: without the sync the primary never answered,
			// so any rows here are auxiliary-only, as for an unanswered read.
			if (sync === undefined) return unproven(true);
			return proven([
				...raw,
				...sync.map((row) =>
					row.serverId === undefined && primaryId !== undefined
						? { ...row, serverId: primaryId }
						: row,
				),
			]);
		}
		default:
			return assertNever("primary answer", collected.answer);
	}
}

/**
 * The verdict both routes report: {@link resolvePrimaryVerdict}, lowered by
 * what makes an answer unfit to rest on. One place, so neither route can read a
 * lowered answer as proven.
 */
async function settlePrimaryVerdict(
	file: string,
	severity: string,
	cwd: string,
	collected: DiagnosticsCollectionResult,
	lspService: NonNullable<ReturnType<typeof getLSPService>>,
	/** #4535: see `lookBeforeAnswer`. */
	mayBeStale: boolean,
) {
	const verdict = await resolvePrimaryVerdict(
		file,
		severity,
		collected,
		lspService,
	);
	let confirmation = verdict.confirmation;
	// #1095: a result whose content binding demonstrably mismatches disk is
	// demoted to "unconfirmed": it must neither confirm the footer nor be cached
	// as clean, regardless of how many diagnostics it carries (the #1092
	// re-cementing path). "unknown"/true bindings leave the verdict untouched.
	const boundMismatch = collected.binding?.boundToCurrentDisk === false;
	if (boundMismatch) confirmation = "unconfirmed";
	// #3750: a clean verdict from a server whose root fell back is unconfirmed.
	const rootFallback =
		confirmation === "clean" || collected.primaryUnavailable !== undefined
			? await primaryRootFallback(file, cwd)
			: undefined;
	if (rootFallback) confirmation = "unconfirmed";
	// #4535: findings do not prove the answer either: with an auxiliary's alone
	// the primary still read clean, and the primary's own may lack the new one.
	const staleRisk = mayBeStale && confirmation !== "unconfirmed";
	if (staleRisk) confirmation = "unconfirmed";
	return { ...verdict, confirmation, boundMismatch, rootFallback, staleRisk };
}

/**
 * #3750: did the primary server's project root fall back for this file? The
 * answer comes from `resolveLspServerCwd`, the seam that records the
 * `lsp:server-root-fallback` degradation, not from a second marker check. A
 * server in that state is hosted at the file's own directory and may analyse
 * nothing, so its empty answer cannot be reported as clean.
 */
async function primaryRootFallback(
	file: string,
	cwd: string,
): Promise<LspRootFallback | undefined> {
	const seen: LspRootFallback[] = [];
	await resolveLspCwdForFile(file, cwd, (fallback) => seen.push(fallback));
	// Only a server that needs a project is demoted; see `requiresProjectRoot`.
	return seen.find((fallback) => fallback.requiresProjectRoot);
}

/**
 * #571: reconcile this tool's fresh LSP result into the footer cache
 * (`widget-state.ts`'s `allDiagnostics`) — same shared choke point
 * `lens_diagnostics` mode=full uses (`clients/widget-state.ts`'s
 * `reconcileScanDiagnostics`). A manual `lsp_diagnostics` check that proves a
 * stale footer error is actually gone (the real-world case that surfaced
 * #571) is exactly the kind of confirmed result that should correct it.
 * Direct `lsp_diagnostics` deliberately does not perform a second disk read at
 * this reconciliation seam: its collecting touch already read the content and
 * supplies the binding verdict. `false` is unconfirmed and is never written;
 * `true` is trusted, while an absent/`unknown` verdict preserves the legacy
 * fail-open policy for servers that cannot bind their diagnostics to content.
 *
 * `rawDiags` (pre-severity-filter) is what gets written — the footer records
 * the true known state, independent of this call's display-only severity
 * filter. A check that proved the file (`resolvePrimaryVerdict`, #533, #5258)
 * replaces the footer's rows with them. A read nothing answered, or whose
 * primary is unavailable (`auxiliariesOnly`, #4322, #5258), writes nothing. One
 * that did not prove the file but heard some server (the primary timed out, has
 * not published or is still loading) only ADDS its rows (#6034, which revises
 * #570's "a non-empty answer is confirmed"): the server that did not answer
 * still holds its earlier rows, a second server on the file may have answered
 * while the first did not, and neither a stored row nor a blocker says whose it
 * is. So it removes no row, retires no blocker (`confirmed: false`, `blocking:
 * true`) and leaves the record unfinished; a real finding it carries still
 * reaches the footer (#570's purpose). The fixed error of a server that did
 * answer stays until the next proven read; per-server removal waits on the
 * blocker ledger (#5999). An empty unproven result writes nothing: it is
 * "unconfirmed" (silent push-only server, indistinguishable from
 * still-analyzing/never-asked), and must not overwrite a real prior footer
 * entry.
 *
 * #692: `retagAuxiliaryDiagnostics` re-tags aux-sourced entries (ast-grep,
 * opengrep, zizmor, typos) with their real tool id + semantic policy before
 * they're written — the same treatment the per-edit dispatch runner gives
 * them — so a scan-reconciled entry no longer keeps tool `"lsp"`. `content`
 * is the file content `collectDiagnosticsForFile`/the cache already read (or
 * undefined for a cache-hit branch, whose `rawDiags` were already suppression-
 * /skipTestFiles-filtered at write time — an empty string here is then a safe
 * no-op re-check, not a behavior gap).
 */
/**
 * #1561: what the reconcile actually established about this file.
 *
 * `confirmed: false` means the result was not trustworthy enough to replace
 * the footer's rows or retire a blocker (unconfirmed, whose findings are only
 * added, #6034; content-binding mismatch; or the reconcile threw), and
 * `blocking` is then pinned `true` — an unknown verdict must never read as
 * evidence of clean.
 */
type LspReconcileVerdict = {
	confirmed: boolean;
	blocking: boolean;
	/** The check's rows, when it is confirmed. */
	rows?: readonly Diagnostic[];
};

/**
 * #1561 F1: what this check is entitled to speak for.
 *
 * Inline blockers are raised by the whole dispatch — eslint, biome-check,
 * actionlint, ast-grep security rules — while this tool only ever consults
 * language servers. Retiring one therefore needs an explicit coverage claim,
 * and the honest claim is exactly the servers this check consulted and got an
 * answer from. `serverScope: "primary"` consults only the primary, so its claim
 * is `"lsp"` alone; an all-scope check adds each auxiliary server by id, which
 * is the same vocabulary `retagAuxiliaryDiagnostics` tags their findings with.
 *
 * A server named in `unconfirmedServerIds` is dropped: it produced no evidence
 * for this content, so claiming coverage for it would be the #1470/#1493 lie one
 * layer up. (Today an aux gap also demotes the whole verdict to "unconfirmed",
 * so the hook does not fire at all — this stays correct if that ever narrows.)
 *
 * #4323: a server in `excludeServerIds` (an auxiliary the operator's
 * configuration turns off) was never asked, so it is dropped as well; an
 * Opengrep-origin blocker must outlive a check that left Opengrep unstarted.
 */
function coveredSourcesForCheck(
	file: string,
	serverScope: "primary" | "all",
	unconfirmedServerIds: readonly string[],
	excludeServerIds?: ReadonlySet<string>,
): string[] {
	const unconfirmed = new Set(unconfirmedServerIds);
	const covered = new Set<string>();
	let servers: Array<{ id: string; role?: string }> = [];
	try {
		servers = (getServersForFileWithConfig(file) ?? []) as Array<{
			id: string;
			role?: string;
		}>;
	} catch {
		// A registry we cannot read is not a coverage claim. Returning an empty
		// set makes every retire fail closed, which is the safe direction for a
		// commit gate.
		return [];
	}
	for (const server of servers) {
		const auxiliary = isAuxiliary(server);
		if (auxiliary && serverScope === "primary") continue;
		if (unconfirmed.has(server.id)) continue;
		if (excludeServerIds?.has(server.id)) continue;
		// #4956 F2: the all-server door never starts an opt-in auxiliary, whether
		// or not the operator enabled it, so this check never consulted it.
		if (isOptInAuxiliaryServerId(server.id)) continue;
		// The dispatch runner tags the primary language server's findings `lsp`;
		// auxiliaries keep their own tool id.
		covered.add(auxiliary ? server.id : "lsp");
	}
	return [...covered];
}

/**
 * #3088: the probe lane's stored-disposition / rule-policy / inline-suppression
 * gate — the same `clients/dispatch/finding-policy.ts` stack `mode=full` and
 * the per-edit dispatcher apply, called once per file at the position
 * the demotion pipeline already established: AFTER the confirmation verdict
 * (which asks "did the server answer for this content" and must not be
 * influenced by a policy drop) and BEFORE the rendered output, the severity
 * filter and `reconcileWidgetFromLspResult`. One filtered set for all three, so
 * the text, the counts and the widget footer cannot disagree — and so the
 * footer reconcile can no longer re-arm a finding the mark-time
 * `reconcileWidgetDisposition` demoted.
 *
 * Fails OPEN: a filter that throws returns the unfiltered set plus one bounded
 * degradation record. A finding that stays visible is recoverable; one silently
 * hidden by a broken filter is the harm this lane exists to prevent
 * (AGENTS.md shape 48).
 */
export function applyProbeFindingPolicy(
	file: string,
	diagnostics: LSPDiagnostic[],
	cwd: string,
	content: string | undefined,
	/**
	 * Round 2 F1: the caller's severity threshold. The count reported to the
	 * agent must be scoped to the SAME threshold the rendered result is, or a
	 * `severity: "error"` probe of a repo carrying warning-level marks prints
	 * "suppressed by disposition: N … Not a clean verdict" on a result that IS
	 * clean at that threshold — the skill's own folder-check recipe would emit
	 * the banner on every check. The threshold is applied HERE, in the tool that
	 * owns both the render and the record, rather than in the three call sites
	 * (three copies of one subtraction) or in
	 * `clients/dispatch/finding-policy.ts`, which must stay threshold-free: its
	 * other caller (`mode=full`) has no severity axis at all.
	 */
	severity: string,
	/**
	 * The tool whose result renders this filter's output, stamped on the
	 * `lsp_probe_disposition_filter` record (#4459 review F5: the
	 * `lsp_navigation` route's records said `lsp_diagnostics`).
	 */
	toolName: "lsp_diagnostics" | "lsp_navigation" = "lsp_diagnostics",
	/**
	 * #4638: the project's declared Python syntax level, prepared by the caller
	 * (resolving it needs the filesystem, and this seam is synchronous). Present
	 * only for a Python file; absent leaves every finding delivered.
	 */
	pythonCompileTarget?: PythonTargetVersion,
): {
	kept: LSPDiagnostic[];
	inlineKept: LSPDiagnostic[];
	suppressed: number;
	/** #4638 review (F6): rows withheld from DELIVERY by the declaration, so a
	 * filtered result can disclose instead of reading as clean. */
	withheld?: PythonCompileWithheld;
} {
	const started = Date.now();
	try {
		const result = applyLspFindingPolicy(diagnostics, {
			cwd,
			filePath: file,
			content,
			policyMap: loadProjectRulePolicy(cwd),
			fileRole: testGateRole(file),
		});
		// #4638: jedi compiles with the interpreter it launched, so under a
		// declared 3.14+ its `compile` verdict describes a grammar the project
		// does not use. Drop those rows from what is DELIVERED (kept), never
		// from `inlineKept`: the cache must hold them so a replay re-evaluates
		// the drop against the declaration current at that read. The rule and its
		// record live in the declaration's owner, shared with the post-write lane.
		const { kept: delivered, dropped } =
			partitionOutrankedPythonCompileVerdicts(result.kept, pythonCompileTarget);
		if (dropped > 0 && pythonCompileTarget) {
			recordPythonCompileVerdictDrop(file, pythonCompileTarget, dropped);
		}
		const inScopeBefore = applySeverityFilter(diagnostics, severity).length;
		const suppressed =
			inScopeBefore - applySeverityFilter(result.kept, severity).length;
		if (suppressed > 0) {
			// One record per FILE that actually dropped something the caller would
			// otherwise have SEEN, never one per finding (AGENTS.md "bounded
			// observability"). `total` is the in-scope population for the same
			// reason the count is, so the record and the rendered line agree.
			//
			// #3158 round 2 F4: `retainedSuppressed` is the widget store's
			// SUCCESS-path number — how many suppressed rows the store is carrying
			// INTO this scan, written by the scans before it. Until this, retention
			// was observable only when its per-file cap truncated
			// (`widget-suppressed-retention-capped`), so a healthy footer chip had no
			// record behind it at all. Folded into the record this lane already emits
			// rather than added as a second one: same cardinality (one per filtered
			// file per scan, never one per row), no new sink, and the two numbers are
			// read together — `suppressed` is what THIS scan dropped,
			// `retainedSuppressed` is what the footer chip is still counting.
			logLatency({
				type: "phase",
				toolName,
				filePath: file,
				phase: "lsp_probe_disposition_filter",
				durationMs: Date.now() - started,
				metadata: {
					suppressed,
					total: inScopeBefore,
					retainedSuppressed: countRetainedSuppressedRows(file),
				},
			});
		}
		return {
			kept: delivered,
			inlineKept: result.inlineKept,
			suppressed,
			...(delivered.length !== result.kept.length &&
				pythonCompileTarget && {
					withheld: {
						count: result.kept.length - delivered.length,
						declared: pythonCompileTarget,
					},
				}),
		};
	} catch (err) {
		recordDegradationOnce({
			kind: "lsp-probe-finding-policy",
			subject: cwd,
			reason: err instanceof Error ? err.message : String(err),
		});
		return { kept: diagnostics, inlineKept: diagnostics, suppressed: 0 };
	}
}

/**
 * #3088 AC5/AC7: the content a cache REPLAY needs to evaluate STRICT
 * (`false-positive`) disposition anchors, which hash the finding's own line.
 * A cache hit means the file is unchanged since the entry was recorded, so this
 * is the same content the recording touch read — but it is a disk read the
 * replay path exists to avoid, so it is paid ONLY when the store actually holds
 * a strict mark. With no marks (the overwhelmingly common case) the probe path
 * adds zero I/O and the weak-anchored marks apply without content at all.
 */
function replayContentForStrictMarks(
	file: string,
	cwd: string,
): string | undefined {
	// Fail open — an unreadable file degrades to the weak-anchored filter
	// rather than hiding or dropping anything.
	return hasStrictDispositionMarks(cwd) ? readFileContent(file) : undefined;
}

/** #1561: everything the retire decision needs, as one argument. */
export type ConfirmedNoBlockersInfo = {
	filePath: string;
	writeIndex?: number;
	coveredSources: string[];
	/** #6603: the check's rows, none of them blocking. */
	reported: readonly Diagnostic[] | undefined;
	cwd: string;
	/** #5790 r3: when the read behind the verdict started (epoch ms). */
	observedAt: number;
};

function reconcileWidgetFromLspResult(
	file: string,
	rawDiags: LSPDiagnostic[],
	confirmation: "clean" | "unconfirmed" | undefined,
	writeIndex: number | undefined,
	cwd: string,
	content: string | undefined,
	// #1095: true when the result's content binding demonstrably mismatches disk
	// (boundToCurrentDisk === false). Such a result — even a NON-EMPTY one, which
	// the pre-#1095 "non-empty is definitionally confirmed" doctrine would have
	// written straight through — must NOT re-cement the footer with a stale view
	// (#1092's window-1 transcript: 17 live-looking diagnostics while tsc exits
	// 0). "unknown"/true bindings leave the doctrine unchanged (fallback preserved
	// for servers that never bind a version).
	boundMismatch = false,
	// #1093: when these `rawDiags` were actually OBSERVED. Fresh touches observe
	// now (`undefined` → `Date.now()`); a cache HIT replays diagnostics scanned
	// earlier, so its caller passes the cache entry's `scannedAt` here so the
	// footer's `touchedAt` isn't re-armed to now() and the mtime-staleness gate
	// stays live (the #1092 re-arming defect).
	observedAt?: number,
	// #4322: true when no language server answered (`primaryUnavailable`).
	// Auxiliaries' findings are not the file's current view: reconciling them
	// would replace the footer's language rows with the scanners' rows alone, and
	// a non-blocking scanner finding would retire a language-server blocker
	// (`coveredSourcesForCheck` would claim `lsp`). Same verdict as #1095's
	// stale view: not confirmed, still blocking.
	auxiliariesOnly = false,
	// #6536: what this check asked, so it replaces only those servers' rows.
	check: {
		serverScope: "primary" | "all";
		excludeServerIds?: ReadonlySet<string> | undefined;
		unconfirmedServerIds?: readonly string[];
	} = { serverScope: "all" },
): LspReconcileVerdict {
	// A stale view adds nothing either: its rows are not the content's.
	if (auxiliariesOnly || boundMismatch) {
		return { confirmed: false, blocking: true };
	}
	const incomplete = confirmation === "unconfirmed";
	if (incomplete && rawDiags.length === 0)
		return { confirmed: false, blocking: true };
	try {
		// #692: provenance label ONLY — must never affect `rule`/identity (see
		// `ConvertLspDiagnosticsOptions.scanOrigin`'s doc comment).
		const diagnostics = convertLspDiagnostics(rawDiags, file, {
			scanOrigin: "lsp_diagnostics",
		});
		const retagged = retagAuxiliaryDiagnostics(
			diagnostics,
			rawDiags,
			content ?? "",
			{ cwd, fileRole: testGateRole(file) },
		);
		// `primary` asks no helper. A server that was asked and never answered
		// keeps its rows too, unless this answer carries rows of its own.
		const keep = new Set([
			...unaskedServerIds(
				file,
				check.excludeServerIds,
				check.serverScope === "primary"
					? getServersForFileWithConfig(file)
							.filter(isAuxiliary)
							.map((server) => server.id)
					: [],
			),
			...(check.unconfirmedServerIds ?? []).filter(
				(id) => !retagged.some((d) => d.serverId === id),
			),
		]);
		const reconciled = reconcileScanDiagnostics(
			file,
			retagged,
			true,
			writeIndex,
			observedAt,
			incomplete,
			keep,
		);
		// An incomplete check adds rows and is never the answer (`false`).
		if (!reconciled) return { confirmed: false, blocking: true };
		// #1561: the blocking tally comes from the SAME `isBlocking` predicate the
		// footer counts with — no second severity rule for the blocker-retire
		// decision to drift away from.
		return {
			confirmed: true,
			blocking: retagged.some(isBlocking),
			rows: retagged,
		};
	} catch {
		// Never let a footer-reconciliation hiccup fail the diagnostics check.
		// A verdict we could not compute is NOT evidence of clean: report it as
		// still-blocking so no caller retires a blocker off a failed reconcile.
		return { confirmed: false, blocking: true };
	}
}

async function collectFileDiagnosticResult(
	file: string,
	severity: string,
	lspService: NonNullable<ReturnType<typeof getLSPService>>,
	waitMs?: number,
	nextWriteIndex?: () => number,
	serverScope: "primary" | "all" = "all",
	// #671: shared workspace-diagnostics cache (see `createWorkspaceDiagnostics
	// CacheContext`'s doc) — optional so single-file callers of this function
	// (there are none today, but keep it non-breaking) can omit it and simply
	// always touch. Only `collectBatchDiagnostics` (the batch/directory sweep)
	// passes these.
	cacheCtx?: WorkspaceDiagnosticsCacheContext,
	scopeKey?: string,
	// #692: threaded through so `reconcileWidgetFromLspResult` can compute
	// `allowBlocking(cwd)` for a scan-reconciled aux finding — defaults to
	// `process.cwd()` for any call site that predates this (there are none
	// today besides the two below, both of which now pass it explicitly).
	cwd: string = process.cwd(),
	// #1561: see `createLspDiagnosticsTool`'s parameter doc. Called only for a
	// FRESH observation — never on the cache-hit replay below, whose `rawDiags`
	// are an OLD observation (#1093) and therefore no evidence about now.
	onConfirmedNoBlockers?: (info: ConfirmedNoBlockersInfo) => void,
	// #4323: see `BatchOptions.excludeServerIds`.
	excludeServerIds?: ReadonlySet<string>,
	/** #4535: see `lookBeforeAnswer`. */
	mayBeStale = false,
): Promise<FileDiagnosticResult> {
	// Reserve the ordering token when this diagnostic operation starts, not when
	// its LSP promise settles. A slower old result must not receive a newer token
	// merely because it completed later (#1198).
	const writeIndex = nextWriteIndex?.();
	// #3505: the cache entry's `scannedAt`, taken before the stat and the read,
	// so a dependency written while this file is analysed is newer than it.
	const scannedAt = Date.now();
	let stat: ReturnType<typeof fs.statSync>;
	try {
		stat = fs.statSync(file);
		if (!stat.isFile()) {
			return {
				file,
				diagnostics: [],
				error: `${toDisplayPath(file)}: not a file`,
			};
		}
	} catch {
		return {
			file,
			diagnostics: [],
			error: `${toDisplayPath(file)}: path not found`,
		};
	}

	// #4638: one resolution per file, shared by the fresh touch below and the
	// cache replay: the drop is a revocable delivery policy, not part of the
	// cached observation. A non-Python path short-circuits inside the resolver.
	const pythonCompileTarget = await detectPythonTargetVersion(file);

	if (cacheCtx && scopeKey !== undefined && !mayBeStale) {
		const cached = cacheCtx.lookup(file, scopeKey);
		// #1095: a cached entry whose content binding demonstrably mismatches disk
		// (bytes changed without the mtime bump the freshness gate would catch) is
		// NOT served — fall through to a fresh touch instead of replaying a stale
		// cached result. "unknown"/true bindings serve as before.
		if (cached && cached.binding.boundToCurrentDisk !== false) {
			const confirmation: "clean" | undefined =
				cached.diagnostics.length === 0 ? "clean" : undefined;
			// #1645 review F3: a cache REPLAY writes the widget store exactly like a
			// fresh touch does, so it gets the same demotion. Without this, replaying
			// yesterday's cached blocker would re-cement an orphan file as blocking
			// after mode=full had demoted it.
			const demotedCached = (
				await demoteLanguageServerRows(cached.diagnostics, {
					filePath: file,
					cwd,
					service: lspService,
				})
			).rows;
			// #3088 AC5: a replay is served to the agent exactly like a fresh
			// observation, so it passes the same filter. The cached set is already
			// inline-suppression-clean (the record below stores `inlineKept`), so
			// only the revocable store/config filters run here.
			const cachedPolicy = applyProbeFindingPolicy(
				file,
				demotedCached,
				cwd,
				replayContentForStrictMarks(file, cwd),
				severity,
				undefined,
				pythonCompileTarget,
			);
			const cachedDiags = cachedPolicy.kept;
			const filteredDiags = applySeverityFilter(cachedDiags, severity);
			// #692: cached.diagnostics were already suppression-/skipTestFiles-
			// filtered at write time (this same code path); no file content was
			// cached alongside them, so `undefined` here is a safe re-check, not
			// a gap.
			// #1093: this is a CACHE HIT — a replay of an OLD observation. Stamp the
			// footer's `touchedAt` with the cache entry's original `scannedAt`, NOT
			// now(), or a repeat check that only re-serves the cache would keep
			// re-arming the mtime-staleness gate and a resolved finding would render
			// forever (the #1092 defect).
			reconcileWidgetFromLspResult(
				file,
				cachedDiags,
				confirmation,
				writeIndex,
				cwd,
				undefined,
				// This branch only runs when the cache binding is not a mismatch
				// (guarded above), so boundMismatch is false; #1093's observedAt is
				// the cache entry's original scan time.
				false,
				cached.scannedAt,
				false,
				{ serverScope, excludeServerIds },
			);
			return {
				file,
				diagnostics: diagnosticsToFileDiags(file, filteredDiags),
				confirmation,
				primaryServerId: primaryServerId(file),
				...(cachedPolicy.suppressed > 0 && {
					dispositionSuppressed: cachedPolicy.suppressed,
				}),
				...(cachedPolicy.withheld && {
					withheldCompile: cachedPolicy.withheld,
				}),
			};
		}
	}

	const collected = await collectDiagnosticsForFile(
		file,
		lspService,
		cwd,
		waitMs,
		serverScope,
		excludeServerIds,
	);
	const {
		timedOut,
		serverNotReady,
		unconfirmedServerIds,
		primaryNoDiagnostics,
		answeredServerIds,
		primaryAnswered,
		primaryDiagnosticsUnsupported,
		content: collectedContent,
		tooLargeReason,
		skipReason,
		primaryUnavailable,
		primaryUnavailableCause,
		noClientAnswered,
		projectIdentity,
	} = collected;
	if (tooLargeReason !== undefined) {
		return { file, diagnostics: [], outcome: "too_large", tooLargeReason };
	}
	const health = lspService.getDiagnosticsHealth?.(file) as
		| LspHealthLike
		| undefined;
	// #5258: one predicate decides whether a server answered for this
	// content (`resolvePrimaryVerdict`); the demotions below only lower it.
	const primaryVerdict = await settlePrimaryVerdict(
		file,
		severity,
		cwd,
		collected,
		lspService,
		mayBeStale,
	);
	const { boundMismatch, rootFallback, staleRisk } = primaryVerdict;
	let effectiveRawDiags = primaryVerdict.diagnostics;
	let confirmation = primaryVerdict.confirmation;
	// #1470/#1493: an auxiliary that never reported — cut off by the aux grace timer,
	// or silent with nothing published for this content — contributed no evidence
	// about this file, so a "clean" verdict computed from the merged result would
	// be claiming coverage this batch does not have. Demote it — that also keeps
	// the entry out of the workspace cache below, which would otherwise replay the
	// partial answer as a confirmed clean on every later sweep.
	const auxiliaryUnconfirmedOnly =
		unconfirmedServerIds.length > 0 && confirmation === "clean";
	if (auxiliaryUnconfirmedOnly) {
		confirmation = "unconfirmed";
	}
	// #1645 review F3: one demotion rule for every writer of the widget store.
	// Applied AFTER the confirmation verdict above (which asks "did the server
	// answer for this content" and must not be influenced by it), on every
	// serve, the cache replay included.
	const demotion = await demoteLanguageServerRows(effectiveRawDiags, {
		filePath: file,
		cwd,
		service: lspService,
		// #4645: the warm incumbent's answer stands in for this process's probe.
		...(projectIdentity !== undefined && {
			identityCache: new Map([[file, projectIdentity]]),
		}),
	});
	const shownRows = demotion.rows;
	effectiveRawDiags = shownRows;
	// #3088: one filter for the output, the counts and the footer reconcile.
	const policy = applyProbeFindingPolicy(
		file,
		effectiveRawDiags,
		cwd,
		collectedContent,
		severity,
		undefined,
		pythonCompileTarget,
	);
	effectiveRawDiags = policy.kept;
	const filteredDiags = applySeverityFilter(effectiveRawDiags, severity);
	const verdict = reconcileWidgetFromLspResult(
		file,
		effectiveRawDiags,
		confirmation,
		writeIndex,
		cwd,
		collectedContent,
		boundMismatch,
		// #3505 r1 F1: the widget row is observed at the read, as the cache
		// entry recorded below is.
		scannedAt,
		// #5258: an unanswered read is not the file's current view either.
		primaryUnavailable !== undefined || primaryVerdict.unanswered,
		{ serverScope, excludeServerIds, unconfirmedServerIds },
	);
	if (verdict.confirmed && !verdict.blocking) {
		onConfirmedNoBlockers?.({
			filePath: file,
			writeIndex,
			coveredSources: coveredSourcesForCheck(
				file,
				serverScope,
				unconfirmedServerIds,
				excludeServerIds,
			),
			reported: verdict.rows,
			cwd,
			observedAt: scannedAt,
		});
	}
	// #671: only a CONFIRMED outcome ("clean", or a non-empty result — either
	// is definitionally confirmed per this function's own doctrine above) is
	// safe to cache; "unconfirmed" (timeout OR a silent-tier server's
	// unescapable empty push) must never be persisted as a cacheable clean
	// result — same false-clean bug class `runWorkspaceDiagnostics`'s cache
	// wiring guards against. #1095: the entry carries the content fingerprint so a
	// later lookup can verify it against disk beyond the mtime proxy.
	if (
		cacheCtx &&
		scopeKey !== undefined &&
		confirmation !== "unconfirmed" &&
		primaryAnswered &&
		!primaryDiagnosticsUnsupported &&
		unconfirmedServerIds.length === 0
	) {
		// #3088: the entry records the INLINE-suppressed set, never the
		// disposition/rule-policy-filtered one. An inline `pi-lens-ignore` comment
		// cannot change without invalidating this content-keyed entry, so baking it
		// in is safe and makes every later replay consistent with a fresh probe; a
		// disposition mark or a `.pi-lens.json` rule can be revoked at any moment,
		// so caching THEIR effect would keep a finding hidden after its mark was
		// removed. The replay branch above re-applies those two on every serve.
		// #4532 rounds 5-6 (review F5, r5 verify NEW-1): the entry stores the
		// pipeline's REPLAYABLE form, the membership verdict applied and the
		// environment rule not, mapped back row by row (both forms are
		// index-aligned with the server's rows). The replay above re-runs the
		// environment rule against the install state of that serve, and keeps a
		// membership verdict it may have no live client to re-ask.
		const replayable = await demotion.replayable();
		const replayRowOf = new Map<LSPDiagnostic, LSPDiagnostic>();
		for (const [index, row] of shownRows.entries()) {
			const stored = replayable[index];
			if (stored !== undefined) replayRowOf.set(row, stored);
		}
		cacheCtx.record(
			file,
			scopeKey,
			policy.inlineKept.map((row) => replayRowOf.get(row) ?? row),
			stat.mtimeMs,
			collectedContent !== undefined
				? hashDiagnosticContent(collectedContent)
				: undefined,
			stat.size,
			scannedAt,
		);
	}
	return {
		file,
		diagnostics: diagnosticsToFileDiags(file, filteredDiags),
		unavailable: lspUnavailableMessage(file, health),
		confirmation,
		timedOut: confirmation === "unconfirmed" ? timedOut : undefined,
		// #5487: the per-file `reason` (`batchOutcomeReason`) names it too.
		...(confirmation === "unconfirmed" &&
			timedOut &&
			serverNotReady !== undefined && {
				serverNotReady,
				inconclusiveReason: serverNotReadyText(serverNotReady),
			}),
		// #5258: the per-file reason and the tally name the missing answer.
		...(primaryVerdict.unanswered && {
			unanswered: true as const,
			inconclusiveReason: NO_ANSWER_REASON,
		}),
		...(staleRisk && {
			staleRisk: true as const,
			inconclusiveReason: STALE_RISK_REASON,
		}),
		...(rootFallback && { rootFallback }),
		...(auxiliaryUnconfirmedOnly && {
			unconfirmedAuxiliaryServerIds: [...unconfirmedServerIds],
		}),
		...(primaryNoDiagnostics && { primaryNoDiagnostics: true as const }),
		...(primaryNoDiagnostics &&
			answeredServerIds.length > 0 && {
				answeredServerIds: [...answeredServerIds],
			}),
		...(skipReason !== undefined && { skipReason }),
		...(primaryUnavailable !== undefined && {
			primaryUnavailable,
			primaryUnavailableCause,
		}),
		...(noClientAnswered && { noClientAnswered }),
		primaryServerId: primaryServerId(file),
		...(policy.suppressed > 0 && {
			dispositionSuppressed: policy.suppressed,
		}),
		...(policy.withheld && {
			withheldCompile: policy.withheld,
		}),
	};
}

/** What one explicit read of a file learned. */
export type FileCheck = {
	/** The primary's own verdict: no auxiliary's silence lowers it. */
	verdict: Awaited<ReturnType<typeof settlePrimaryVerdict>>;
	collected: DiagnosticsCollectionResult;
	/** #4638: the declaration this file's project makes, if any. */
	pythonCompileTarget: Awaited<ReturnType<typeof detectPythonTargetVersion>>;
	/** #3505 r2: read before the touch, not after it. */
	observedAt: number;
};

/**
 * #6592: the one reading of a single file, for `lsp_diagnostics` and
 * `lsp_navigation workspaceDiagnostics`. The verdict is `touchFile`'s, which
 * holds the rules for a server that is silent on a clean file or answers only
 * the sync request; a tool that reads the stored rows instead does not know them.
 */
export async function checkFile(
	absPath: string,
	lspService: NonNullable<ReturnType<typeof getLSPService>>,
	options: {
		cwd: string;
		severity: string;
		source: "lsp_diagnostics" | "lsp_navigation";
		sessionId: string | undefined;
		waitMs?: number | undefined;
		serverScope?: "primary" | "all";
		/** #4323: see `BatchOptions.excludeServerIds`. */
		excludeServerIds?: ReadonlySet<string> | undefined;
		/** #4535: see `lookBeforeAnswer`. */
		mayBeStale?: boolean;
	},
): Promise<FileCheck> {
	// Resolved once, before the touch, so the policy seam stays synchronous.
	const pythonCompileTarget = await detectPythonTargetVersion(absPath);
	// #4346: a module this file imports, created outside pi-lens, reaches its
	// servers before the touch (the batch path gates this on cached findings;
	// one file needs no gate), and so do a Go file's package files.
	lspService.announceCreatedFiles(
		goPackageFilesToAnnounce([absPath]),
		await importTargetsToAnnounce(options.cwd, [absPath]),
	);
	const observedAt = Date.now();
	const collected = await collectDiagnosticsForFile(
		absPath,
		lspService,
		options.cwd,
		options.waitMs,
		options.serverScope,
		options.excludeServerIds,
		{ sessionId: options.sessionId, source: options.source },
	);
	const verdict = await settlePrimaryVerdict(
		absPath,
		options.severity,
		options.cwd,
		collected,
		lspService,
		options.mayBeStale ?? false,
	);
	return { verdict, collected, pythonCompileTarget, observedAt };
}

/**
 * The primary's own line for one read, the same in both tools.
 */
export function primaryVerdictLine(
	absPath: string,
	{ verdict, collected }: FileCheck,
	/** The rows the caller shows; only a confirmed or stale line counts them. */
	primaryRows: readonly LSPDiagnostic[],
	/** False where the tool has no `waitMs` parameter to point at. */
	takesWaitMs = true,
): string {
	const primaryId = primaryServerId(absPath);
	const { rootFallback, staleRisk } = verdict;
	const {
		timedOut,
		serverNotReady,
		primaryDiagnosticsUnsupported,
		skipReason,
		primaryUnavailable,
	} = collected;
	const noAnswerLine = primaryNoAnswerLine(primaryId);
	// #1470: an auxiliary that was cut off does not lower this; the coverage
	// line names what is missing.
	const unconfirmed = verdict.confirmation === "unconfirmed";
	// #4322: the language server never answered, so neither "timed out" nor
	// "silent-on-clean" describes it.
	// #4806: no client ran, so the root verdict is the durable cause (a
	// project-less directory), which the start-problem wording cannot name.
	if (primaryUnavailable !== undefined) {
		const why = describeUnavailableReason(primaryId, rootFallback);
		return why ? `${primaryUnavailable} ${why}.` : primaryUnavailable;
	}
	// #6175: the declared server reports no diagnostics, so no server checks this
	// file. Wording-only: the outcome is master's timed-out primary outcome.
	if (collected.primaryNoDiagnostics === true) {
		return `Primary LSP${primaryId ? ` (${primaryId})` : ""}: no server checks this file — the server reports no diagnostics. NOT the same as 0 diagnostics.`;
	}
	// #6105: nothing was asked, so no server-shaped cause fits.
	if (skipReason !== undefined) {
		return `Primary LSP${primaryId ? ` (${primaryId})` : ""}: unconfirmed — ${SKIP_REASON_PHRASE[skipReason]}. NOT the same as 0 diagnostics.`;
	}
	if (primaryDiagnosticsUnsupported) {
		return `Primary LSP${primaryId ? ` (${primaryId})` : ""}: unconfirmed — a custom server with no pull provider has not published diagnostics yet. NOT the same as 0 diagnostics; it is checked again once the server publishes.`;
	}
	// #5487: the server said why it gave no verdict; it did not time out.
	if (timedOut && serverNotReady !== undefined) {
		return `Primary LSP${primaryId ? ` (${primaryId})` : ""}: unconfirmed — ${serverNotReadyText(serverNotReady)}. NOT the same as 0 diagnostics.`;
	}
	if (timedOut) {
		return (
			"Primary LSP: check timed out — NOT the same as 0 diagnostics; the " +
			"file may still have errors that just hadn't been reported yet. " +
			`Re-check after the server settles${takesWaitMs ? `, or pass a larger waitMs (this single-file query honours it up to ${RUNTIME_CONFIG.pipeline.lspExplicitQueryMaxWaitMs} ms)` : ""}.`
		);
	}
	if (rootFallback) {
		return (
			`Primary LSP${primaryId ? ` (${primaryId})` : ""}: unconfirmed — ` +
			`${describeRootFallback(rootFallback)}. NOT the same as 0 diagnostics; ` +
			"check the file from inside its project and re-run."
		);
	}
	// #5258 (#5658 review F1): no recognized confirmation arrived, so nothing
	// answered for this content; the silent-on-clean wording would name a
	// cause this file does not have.
	if (verdict.unanswered) return noAnswerLine;
	if (staleRisk) {
		const listed =
			primaryRows.length > 0
				? `${primaryRows.length} diagnostic${primaryRows.length === 1 ? "" : "s"}, `
				: "";
		return `Primary LSP${primaryId ? ` (${primaryId})` : ""}: ${listed}unconfirmed — ${STALE_RISK_REASON}. NOT the same as 0 diagnostics.`;
	}
	// #5258: the clean line reads the predicate's proof, never the absence
	// of an unconfirmed marker.
	const primaryClean = cleanVerdict({
		// A file no primary handles has no primary verdict to prove.
		scope: primaryId ? 1 : 0,
		proven: unconfirmed ? 0 : 1,
		findings: primaryRows.length,
	});
	const notCleanLine = unconfirmed
		? `Primary LSP${primaryId ? ` (${primaryId})` : ""}: unconfirmed — ` +
			"cannot confirm clean (push-only, silent-on-clean, e.g. classic " +
			"typescript-language-server never publishes on a clean re-check). " +
			`NOT the same as 0 diagnostics; re-check after an edit${takesWaitMs ? ", or use waitMs to wait longer" : ""}.`
		: primaryRows.length > 0
			? `Primary LSP${primaryId ? ` (${primaryId})` : ""}: ${primaryRows.length} diagnostic${primaryRows.length === 1 ? "" : "s"}.`
			: noAnswerLine;
	return primaryClean
		? `Primary LSP${primaryId ? ` (${primaryId})` : ""}: confirmed clean.`
		: notCleanLine;
}

/**
 * #1470: names the auxiliaries a read does not speak for, so "no auxiliary
 * findings" can never be read as "the security scanners found nothing".
 */
export function auxiliaryCoverageLine(
	unconfirmedServerIds: readonly string[],
	takesWaitMs = true,
): string | undefined {
	return unconfirmedServerIds.length > 0
		? `Auxiliary coverage INCOMPLETE — ${[...unconfirmedServerIds].join(", ")} did not answer within the wait budget, so ${unconfirmedServerIds.length === 1 ? "its findings are" : "their findings are"} NOT included here. This is not a clean bill of health for ${unconfirmedServerIds.length === 1 ? "that scanner" : "those scanners"}; re-check after the next edit.${takesWaitMs ? " waitMs can extend an ordinary wait, but it cannot override a session-demoted scanner." : ""}`
		: undefined;
}

async function runFileDiagnostics(
	absPath: string,
	severity: string,
	lspService: NonNullable<ReturnType<typeof getLSPService>>,
	waitMs?: number,
	nextWriteIndex?: () => number,
	serverScope: "primary" | "all" = "all",
	cwd: string = process.cwd(),
	// #1561: see `createLspDiagnosticsTool`'s parameter doc. This is the path the
	// live incident took (`mode: "file"`).
	onConfirmedNoBlockers?: (info: ConfirmedNoBlockersInfo) => void,
	// #4323: see `BatchOptions.excludeServerIds`.
	excludeServerIds?: ReadonlySet<string>,
	/** #4535: see `lookBeforeAnswer`. */
	mayBeStale = false,
	sessionId?: string,
	// #6680: parsed auxiliary params + host, forwarded by the tool entry.
	auxiliaryParams: ParsedAuxiliaryParams = defaultAuxiliaryParams(),
	host?: LensToolHost,
) {
	// Reserve the token before awaiting this file's LSP result. The direct-file
	// path performs its own confirmation/reconciliation below (#1198).
	const writeIndex = nextWriteIndex?.();
	const check = await checkFile(absPath, lspService, {
		cwd,
		severity,
		source: "lsp_diagnostics",
		sessionId,
		waitMs,
		serverScope,
		excludeServerIds,
		mayBeStale,
	});
	const {
		collected,
		verdict: primaryVerdict,
		pythonCompileTarget,
		observedAt,
	} = check;
	const {
		timedOut,
		unconfirmedServerIds,
		primaryNoDiagnostics,
		answeredServerIds,
		content: collectedContent,
		tooLargeReason,
		skipReason,
		primaryUnavailable,
		projectIdentity,
	} = collected;
	if (tooLargeReason !== undefined) {
		return {
			content: [{ type: "text" as const, text: tooLargeReason }],
			details: {
				filePath: absPath,
				mode: "file",
				severity,
				serverScope,
				outcome: "too_large",
				tooLargeReason,
				diagnostics: [],
				totalDiagnostics: 0,
			},
		};
	}
	const lspHealth = lspService.getDiagnosticsHealth?.(absPath) as
		| LspHealthLike
		| undefined;
	const unavailable = lspUnavailableMessage(absPath, lspHealth);
	// The demotions below only lower the shared verdict.
	const { boundMismatch, rootFallback } = primaryVerdict;
	let effectiveRawDiags = primaryVerdict.diagnostics;
	let confirmation = primaryVerdict.confirmation;
	// #1470/#1493: NARROWED, not collapsed. An auxiliary that never reported — the aux
	// grace timer cut it off, or it stayed silent with nothing published for this
	// content — makes the FILE-level verdict unconfirmed. The merged result is missing
	// whatever that scanner would have said, and this tool is the security lane's read surface. The
	// PRIMARY's own verdict is untouched (`primaryCoverageGapOnly` below), so a
	// TypeScript answer stays "confirmed clean" on its own line while an explicit
	// line names the scanner whose coverage is absent.
	const primaryCoverageGapOnly =
		unconfirmedServerIds.length > 0 && confirmation === "clean";
	if (primaryCoverageGapOnly) confirmation = "unconfirmed";
	// #1645 review F3: one demotion rule for every writer of the widget store.
	effectiveRawDiags = (
		await demoteLanguageServerRows(effectiveRawDiags, {
			filePath: absPath,
			cwd,
			service: lspService,
			...(projectIdentity !== undefined && {
				identityCache: new Map([[absPath, projectIdentity]]),
			}),
		})
	).rows;
	// #3088: one filter for the output, the counts and the footer reconcile.
	const policy = applyProbeFindingPolicy(
		absPath,
		effectiveRawDiags,
		cwd,
		collectedContent,
		severity,
		undefined,
		pythonCompileTarget,
	);
	effectiveRawDiags = policy.kept;
	const filtered = applySeverityFilter(effectiveRawDiags, severity);
	const total = filtered.length;
	const primaryId = primaryServerId(absPath);
	// #6680 pipeline: severity (above) -> rule filter -> partition -> promote
	// -> full summary -> row cap + char cap. The primary verdict and counts
	// below read the PRE-rule-filter, post-severity population (`primaryRows`),
	// so hiding a row never reads as clean. Partition uses the #1488 role
	// predicate, never a serverId comparison against the primary.
	const primaryRows = filtered.filter((d) => !isAuxiliaryRow(d));
	const auxiliaryRowsPre = filtered.filter((d) => isAuxiliaryRow(d));
	const ruleFiltered = applyAuxiliaryRuleFilter(filtered, auxiliaryParams);
	const partition = partitionAuxiliaryRows(
		ruleFiltered.kept,
		auxiliaryParams,
		cwd,
	);
	const promotedSet = new Set(partition.promoted);
	const inlineCandidates =
		auxiliaryParams.effectiveMode === "full"
			? ruleFiltered.kept
			: ruleFiltered.kept.filter(
					(row) => promotedSet.has(row) || !isAuxiliaryRow(row),
				);
	const capped = capDiagnostics(
		inlineCandidates,
		(d) => !isAuxiliaryRow(d),
		MAX_DIAGNOSTICS,
		(d) => promotedSet.has(d),
	);
	const limited = capped.kept;
	const primaryDiags = limited.filter((d) => !isAuxiliaryRow(d));
	const promotedDiags = limited.filter((d) => promotedSet.has(d));
	const restInlineDiags =
		auxiliaryParams.effectiveMode === "full"
			? limited.filter((d) => isAuxiliaryRow(d) && !promotedSet.has(d))
			: [];
	const auxiliaryDiags = limited.filter((d) => isAuxiliaryRow(d));
	const truncated = capped.truncated;
	const summaryRows =
		auxiliaryParams.effectiveMode === "summary" ? partition.rest : [];
	const withFile = summaryRows.map((d) => ({ ...d, file: absPath }));
	const auxiliarySummary = buildAuxiliarySummary(withFile);
	const summaryBlock = buildAuxiliarySummaryBlock(
		withFile,
		auxiliarySummary,
		auxiliaryParams,
		auxiliaryInspectToolName(host),
	);
	const unconfirmed = confirmation === "unconfirmed";
	const verdict = reconcileWidgetFromLspResult(
		absPath,
		effectiveRawDiags,
		confirmation,
		writeIndex,
		cwd,
		collectedContent,
		boundMismatch,
		observedAt,
		// #5258: an unanswered read is not the file's current view either.
		primaryUnavailable !== undefined || primaryVerdict.unanswered,
		{ serverScope, excludeServerIds, unconfirmedServerIds },
	);
	// #1561: a confirmed current view with nothing at the blocking tier retires
	// this file's stale inline blocker — the store #571 corrected the footer for
	// but never reached, which is how a resolved cross-file finding kept being
	// injected as "Unresolved from this turn" for the rest of the session.
	if (verdict.confirmed && !verdict.blocking) {
		onConfirmedNoBlockers?.({
			filePath: absPath,
			writeIndex,
			coveredSources: coveredSourcesForCheck(
				absPath,
				serverScope,
				unconfirmedServerIds,
				excludeServerIds,
			),
			reported: verdict.rows,
			cwd,
			observedAt,
		});
	}

	// Primary confirmation is always its own line, independent of how many
	// auxiliary findings exist — a wall of ast-grep/opengrep noise must never
	// bury whether the actual language server confirmed the file clean.
	const primaryLine = primaryVerdictLine(absPath, check, primaryRows);

	const coverageLine = auxiliaryCoverageLine(unconfirmedServerIds);

	// #3088: the #1616 suppressed-bucket rule on this lane — a policy drop is
	// stated as a count, never left to read as "nothing was wrong here"
	// (AGENTS.md shape 10). Bounded: one line per call, whatever the count.
	const suppressedLine = dispositionSuppressedLine(policy.suppressed);
	// #4638 review (F6): the single-file route discloses a withheld row on the
	// model-facing text exactly as the batch and directory renderers do; the
	// ledger alone is silencing (AGENTS.md shape 10).
	const withheldLine = withheldCompileNote(policy.withheld);

	// #4323 (#4391 F8): an auxiliary the operator turned off never ran, so a bare
	// "No auxiliary findings." would read like a scanner result. Name it. A
	// primary-only check never asks an auxiliary, so it keeps the plain line.
	const notRunServerIds =
		serverScope === "all" && excludeServerIds && excludeServerIds.size > 0
			? [...excludeServerIds]
					.filter((id) => auxiliaryServerAppliesToFile(id, absPath))
					.sort()
			: [];
	// #4956 F2: an enabled opt-in server is not "switched off"; the all-server
	// door simply does not start it (its findings arrive with edits).
	const noAuxiliaryLine = [
		"No auxiliary findings.",
		...auxiliaryNotRunSentences(notRunServerIds),
	].join(" ");
	const auxiliaryAnsweredLine =
		primaryNoDiagnostics && answeredServerIds.length > 0
			? `Auxiliary answered: ${answeredServerIds.join(", ")}.`
			: undefined;

	// #6680 disclosures that ride beside survivors (and on an all-filtered
	// result, where they are the only text): counted, never a clean read.
	const auxDisclosures: string[] = [];
	if (auxiliaryParams.effectiveMode === "none" && partition.rest.length > 0) {
		auxDisclosures.push(
			"",
			auxiliaryOmittedLine(partition.rest.length, partition.rest),
		);
	}
	if (ruleFiltered.kept.length === 0 && ruleFiltered.filteredOutCount > 0) {
		auxDisclosures.push("", ruleFilteredOutLine(ruleFiltered.filteredOutCount));
	} else if (ruleFiltered.filteredOutCount > 0) {
		// A partial exclusion is counted beside the
		// survivors, not hidden until every row is filtered out.
		auxDisclosures.push(
			"",
			partialRuleFilteredOutLine(
				ruleFiltered.filteredOutCount,
				ruleFiltered.kept.length,
			),
		);
	}
	const primaryBlockRows = primaryDiags;
	const promotedBlockRows = promotedDiags;
	const restBlockRows = restInlineDiags;
	let text: string;
	let shownRows: typeof limited = limited;
	let truncatedByChars = false;
	let nextRuleOffset: number | undefined;
	let charOmittedErrors = 0;
	if (total === 0) {
		text = [
			primaryLine,
			"",
			unavailable ?? auxiliaryAnsweredLine ?? noAuxiliaryLine,
			...(coverageLine ? [coverageLine] : []),
			...(suppressedLine ? [suppressedLine] : []),
			...(withheldLine ? [withheldLine] : []),
		].join("\n");
	} else {
		const before: string[] = [];
		if (truncated) {
			before.push(diagnosticsCapSummary(total, limited.length, capped), "");
		}
		if (unavailable) before.push(unavailable, "");
		before.push(primaryLine, "");
		if (auxiliaryAnsweredLine) before.push(auxiliaryAnsweredLine, "");
		const after: string[] = [
			...(summaryBlock.outOfRangeLine
				? [summaryBlock.outOfRangeLine, summaryBlock.inspectLine]
				: summaryBlock.rowLines.length > 0
					? [summaryBlock.inspectLine]
					: []),
			...auxDisclosures,
			...(coverageLine ? ["", coverageLine] : []),
			...(suppressedLine ? ["", suppressedLine] : []),
			...(withheldLine ? ["", withheldLine] : []),
		];
		// Headings ride inside their own priority block (first line), so a
		// char-budget cut that empties a block takes its heading with it.
		const auxHeading =
			auxiliaryParams.effectiveMode === "full"
				? auxiliaryDiags.length > 0
					? `Auxiliary findings (${auxiliaryDiags.length}):`
					: undefined
				: promotedDiags.length > 0
					? `Auxiliary findings (${promotedDiags.length}):`
					: undefined;
		const primaryBlockLines = [
			...primaryBlockRows.map(formatDiag),
			...(primaryBlockRows.length > 0 &&
			(auxHeading !== undefined ||
				summaryBlock.headerLines.length > 0 ||
				summaryBlock.outOfRangeLine !== undefined)
				? [""]
				: []),
		];
		const promotedBlockLines = [
			...(auxHeading !== undefined && promotedBlockRows.length > 0
				? [auxHeading]
				: []),
			...promotedBlockRows.map(formatDiag),
		];
		const summaryBlockLines = summaryBlock.outOfRangeLine
			? []
			: [...summaryBlock.headerLines, ...summaryBlock.rowLines];
		const restBlockLines = [
			...(auxHeading !== undefined && promotedBlockRows.length === 0
				? [auxHeading]
				: []),
			...restBlockRows.map(formatDiag),
		];
		const assembled = assembleAuxiliaryReport({
			before,
			blocks: [
				{
					kind: "primary",
					lines: primaryBlockLines,
					rows: primaryBlockRows,
					isErrorRow: (d) => d.severity === 1,
				},
				{
					kind: "promoted",
					lines: promotedBlockLines,
					rows: promotedBlockRows,
					preambleCount: promotedBlockLines.length - promotedBlockRows.length,
					isErrorRow: (d) => d.severity === 1,
				},
				{
					kind: "summary",
					lines: summaryBlockLines,
					rows:
						auxiliaryParams.effectiveMode === "summary"
							? summaryBlock.rowLines
							: [],
					preambleCount: summaryBlock.headerLines.length,
				},
				{
					kind: "rest",
					lines: restBlockLines,
					rows: restBlockRows,
					preambleCount: restBlockLines.length - restBlockRows.length,
					isErrorRow: (d) => d.severity === 1,
				},
			],
			after,
			ruleOffset: auxiliaryParams.ruleOffset,
			summaryOutOfRange: summaryBlock.outOfRangeLine !== undefined,
			priorOmittedErrors: capped.omittedErrors,
		});
		text = assembled.text;
		truncatedByChars = assembled.truncatedByChars;
		nextRuleOffset = assembled.nextRuleOffset;
		charOmittedErrors = assembled.charOmittedErrors;
		const shownSet = new Set([
			...(assembled.keptRowsByBlock[0] ?? []),
			...(assembled.keptRowsByBlock[1] ?? []),
			...(assembled.keptRowsByBlock[3] ?? []),
		]);
		shownRows = limited.filter((d) => shownSet.has(d));
	}

	return {
		content: [{ type: "text" as const, text }],
		details: {
			filePath: absPath,
			mode: "file",
			severity,
			serverScope,
			...(unavailable ? { unavailable } : {}),
			primaryServerId: primaryId,
			primaryDiagnosticsCount: primaryRows.length,
			auxiliaryDiagnosticsCount: auxiliaryRowsPre.length,
			auxiliaryMode: auxiliaryParams.effectiveMode,
			auxiliaryShownCount: shownRows.filter((d) => isAuxiliaryRow(d)).length,
			auxiliaryOmittedCount:
				ruleFiltered.kept.filter((d) => isAuxiliaryRow(d)).length -
				shownRows.filter((d) => isAuxiliaryRow(d)).length,
			auxiliarySummary,
			truncatedByChars,
			...(truncatedByChars ? { outputCharCap: MAX_OUTPUT_CHARS } : {}),
			...(nextRuleOffset !== undefined ? { nextRuleOffset } : {}),
			...(ruleFiltered.filteredOutCount > 0
				? { ruleFilteredOutCount: ruleFiltered.filteredOutCount }
				: {}),
			diagnostics: shownRows.map((d) => ({
				line: d.range?.start?.line,
				character: d.range?.start?.character,
				severity: d.severity,
				message: d.message,
				source: d.source,
				code: d.code,
			})),
			totalDiagnostics: total,
			...(policy.suppressed > 0 && {
				dispositionSuppressed: policy.suppressed,
			}),
			...(policy.withheld && {
				withheldCompile: policy.withheld,
			}),
			truncated,
			...(truncated || charOmittedErrors > 0
				? { omittedErrors: capped.omittedErrors + charOmittedErrors }
				: {}),
			unconfirmed,
			timedOut: unconfirmed ? timedOut : undefined,
			...(skipReason !== undefined && { skipReason }),
			...(primaryUnavailable !== undefined && { primaryUnavailable }),
			...(rootFallback && {
				rootFallbackReason: describeRootFallback(
					rootFallback,
					primaryUnavailable === undefined,
				),
			}),
			// #1470: which servers this result does NOT speak for. Absent when it
			// speaks for all of them.
			...(unconfirmedServerIds.length > 0 && {
				unconfirmedServerIds: [...unconfirmedServerIds],
			}),
			...(primaryNoDiagnostics && {
				primaryNoDiagnostics: true as const,
				...(answeredServerIds.length > 0 && {
					answeredServerIds: [...answeredServerIds],
				}),
			}),
			lspHealth,
			waitMs,
		},
	};
}

/**
 * #533: tally the per-file discriminated outcome across a batch/directory
 * result set. `unconfirmed` files are those whose diagnostics collapsed to an
 * empty array from a push-only, silent-on-clean server (see
 * `resolvePrimaryVerdict`) — they must never be folded into "clean" in the
 * aggregate render, or a majority-unconfirmed result reads as a false "0
 * diagnostics across N files".
 */
type AuxiliaryUnconfirmedTally = {
	count: number;
	serverIds: readonly string[];
};

function tallyConfirmation(results: FileDiagnosticResult[]): {
	clean: number;
	unconfirmed: number;
	timedOut: number;
	notChecked: string[];
	primaryUnavailable: PrimaryUnavailableTally;
	rootFallbackReasons: string[];
	auxiliaryUnconfirmed: AuxiliaryUnconfirmedTally;
	tooLarge: number;
} {
	let clean = 0;
	let unconfirmed = 0;
	let timedOut = 0;
	const notChecked: string[] = [];
	let primaryUnavailable = 0;
	const primaryUnavailableCauses: PrimaryUnavailableCause[] = [];
	const primaryUnavailableReasons = new Set<string>();
	const rootFallbackReasons = new Set<string>();
	let auxiliaryUnconfirmedCount = 0;
	const auxiliaryUnconfirmedServerIds = new Set<string>();
	let tooLarge = 0;
	for (const result of results) {
		if (result.tooLargeReason) {
			tooLarge += 1;
			continue;
		}
		// #5258: an unanswered read is counted even when auxiliaries gave it
		// findings, so the directory scan says the primary did not answer.
		// #6034: so is any unproven read with rows (a timed-out or unpublished
		// primary): its rows are not the file's view. One whose primary is
		// unavailable keeps its own line (`auxiliaryOnlyFindingsLine`).
		if (
			result.diagnostics.length > 0 &&
			!result.unanswered &&
			(result.confirmation !== "unconfirmed" ||
				result.primaryUnavailable !== undefined)
		)
			continue;
		// #5258: an unanswered file with a more specific outcome (no language
		// server handles it, or its server is unavailable) is not counted as an
		// unconfirmed check; `classifyBatchFileOutcome` owns that split.
		if (
			result.unanswered &&
			classifyBatchFileOutcome(result) !== "inconclusive"
		) {
			continue;
		}
		if (result.confirmation === "unconfirmed") {
			unconfirmed += 1;
			// #570: timed-out checks are a subset of "unconfirmed" — tallied
			// separately so the aggregate text can say WHY, not just THAT.
			// #5487: a server that said why it gave no verdict did not time out.
			// #5258: neither did a read no recognized confirmation answered.
			if (result.serverNotReady)
				notChecked.push(serverNotReadyText(result.serverNotReady));
			else if (result.unanswered) notChecked.push(NO_ANSWER_REASON);
			else if (result.staleRisk) notChecked.push(STALE_RISK_REASON);
			else if (result.primaryNoDiagnostics === true) {
				const answered = result.answeredServerIds ?? [];
				notChecked.push(
					`no server checks this file (the server reports no diagnostics)${
						answered.length > 0 ? `; ${answered.join(", ")} answered` : ""
					}`,
				);
			} else if (result.skipReason)
				notChecked.push(SKIP_REASON_PHRASE[result.skipReason]);
			else if (result.timedOut) timedOut += 1;
			// #4322: so is a file whose language server never answered.
			if (result.primaryUnavailable !== undefined) {
				primaryUnavailable += 1;
				if (result.primaryUnavailableCause !== undefined)
					primaryUnavailableCauses.push(result.primaryUnavailableCause);
			}
			// #4806: a file no server answered names its cause with the unavailable
			// files, not with the files a hosted server answered. #6051: a missing
			// binary is that cause even where no project root was found either.
			if (result.primaryUnavailable !== undefined) {
				const why = describeUnavailableReason(
					result.primaryServerId,
					result.rootFallback,
				);
				if (why) primaryUnavailableReasons.add(why);
			} else if (result.rootFallback) {
				rootFallbackReasons.add(describeRootFallback(result.rootFallback));
			}
			// #5943: primary confirmed clean, only auxiliary server(s) unconfirmed.
			if (
				result.unconfirmedAuxiliaryServerIds &&
				result.unconfirmedAuxiliaryServerIds.length > 0
			) {
				auxiliaryUnconfirmedCount += 1;
				for (const serverId of result.unconfirmedAuxiliaryServerIds) {
					auxiliaryUnconfirmedServerIds.add(serverId);
				}
			}
		} else if (classifyBatchFileOutcome(result) === "clean") {
			// Unsupported, unavailable and failed files were never checked.
			clean += 1;
		}
	}
	return {
		clean,
		unconfirmed,
		timedOut,
		notChecked,
		primaryUnavailable: {
			count: primaryUnavailable,
			cause: combinePrimaryUnavailableCauses(primaryUnavailableCauses),
			unavailableReasons: [...primaryUnavailableReasons],
		},
		rootFallbackReasons: [...rootFallbackReasons],
		auxiliaryUnconfirmed: {
			count: auxiliaryUnconfirmedCount,
			serverIds: [...auxiliaryUnconfirmedServerIds],
		},
		tooLarge,
	};
}

function classifyBatchFileOutcome(
	result: FileDiagnosticResult,
): BatchFileOutcome {
	if (result.error) return "failed";
	if (result.tooLargeReason) return "too_large";
	// #4322: this read acquired no client at all, and a primary resolved a root
	// for the file. The result is unconfirmed, but "unavailable" names why.
	if (result.noClientAnswered && result.primaryUnavailable !== undefined) {
		return "unavailable";
	}
	// #5258: nothing answered because no language server handles the file, or
	// its server's health says it is unavailable: the specific outcome, never
	// an unconfirmed check and never clean.
	if (result.unanswered && result.diagnostics.length === 0) {
		if (!result.primaryServerId) return "unsupported";
		if (result.unavailable) return "unavailable";
	}
	// A timed-out/unconfirmed answer may contain partial findings, but it cannot
	// honestly be called a complete findings result. Keep the raw findings for
	// investigation while making the aggregate incomplete.
	if (result.timedOut || result.confirmation === "unconfirmed") {
		return "inconclusive";
	}
	if (result.diagnostics.length > 0) return "findings";
	if (result.unavailable) {
		return result.primaryServerId ? "unavailable" : "unsupported";
	}
	if (!result.primaryServerId) return "unsupported";
	return "clean";
}

function inconclusiveBatchResult(
	file: string,
	reason: string,
): FileDiagnosticResult {
	return {
		file,
		diagnostics: [],
		confirmation: "unconfirmed",
		timedOut: true,
		outcome: "inconclusive",
		inconclusiveReason: reason,
	};
}

/** The one reason a batch or directory names for a file's outcome. */
function batchOutcomeReason(result: FileDiagnosticResult): string | undefined {
	return (
		result.tooLargeReason ??
		(result.skipReason !== undefined
			? SKIP_REASON_PHRASE[result.skipReason]
			: undefined) ??
		// #4322: a file only auxiliaries answered for names its language server.
		result.primaryUnavailable ??
		// #5258: only an inconclusive file carries the no-answer wording; an
		// unsupported or unavailable one keeps its specific reason below.
		(result.outcome === "inconclusive"
			? result.inconclusiveReason
			: undefined) ??
		result.error ??
		result.unavailable
	);
}

/**
 * #4322: the unconfirmed tally counts files with no findings, so a file whose
 * findings came from auxiliaries alone needs its own line: without it a batch
 * shows those findings and never says the language itself was not checked.
 * A read no client answered is left out: its rows are the last known answer,
 * which can hold the language server's own rows, and its health warning
 * already says they are stale.
 */
function auxiliaryOnlyFindingsLine(
	results: readonly FileDiagnosticResult[],
): string | undefined {
	const auxiliaryOnly = results.filter(
		(result) =>
			result.diagnostics.length > 0 &&
			result.primaryUnavailable !== undefined &&
			result.noClientAnswered === undefined,
	);
	const count = auxiliaryOnly.length;
	if (count === 0) return undefined;
	const cause =
		combinePrimaryUnavailableCauses(
			auxiliaryOnly.flatMap((result) => result.primaryUnavailableCause ?? []),
		) ?? "unstarted";
	return (
		`${count} file${count === 1 ? "" : "s"} with auxiliary or fallback findings only: ` +
		`no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE[cause]}), ` +
		"so the language itself was not confirmed."
	);
}

/**
 * #570: build the explanatory clause for a batch/directory result that has
 * unconfirmed files, distinguishing timed-out checks from the pre-existing
 * #533 silent-on-clean-server bucket — both are "unconfirmed" for counting,
 * but the reason differs and misreporting a timeout as "server can't confirm
 * clean" would itself be misleading.
 */
function unconfirmedReasonClause(
	unconfirmed: number,
	timedOut: number,
	rootFallbackReasons: readonly string[] = [],
	primaryUnavailable: PrimaryUnavailableTally = {
		count: 0,
		cause: undefined,
		unavailableReasons: [],
	},
	notChecked: readonly string[] = [],
	auxiliaryUnconfirmed: AuxiliaryUnconfirmedTally = {
		count: 0,
		serverIds: [],
	},
): string {
	// #4322: a fourth, disjoint reason — no language server answered at all.
	// The rest of the unconfirmed files keep their own explanation.
	if (primaryUnavailable.count > 0) {
		const head =
			`${primaryUnavailable.count} with no primary language server answer ` +
			`(${PRIMARY_UNAVAILABLE_CAUSE[primaryUnavailable.cause ?? "unstarted"]})` +
			(primaryUnavailable.unavailableReasons.length > 0
				? `: ${primaryUnavailable.unavailableReasons.join("; ")}`
				: "");
		const rest = unconfirmed - primaryUnavailable.count;
		return rest > 0
			? `${head}; the other ${rest}: ${unconfirmedReasonClause(rest, timedOut, rootFallbackReasons, undefined, notChecked, auxiliaryUnconfirmed)}`
			: `${head}.`;
	}
	// #5487: a fifth, disjoint reason — the server said why it gave no verdict
	// (still loading, or its workspace failed to load). Not a timeout: one line
	// per cause, with the next step. #5258: a read nothing answered is the
	// same shape, with its own cause.
	if (notChecked.length > 0) {
		const counts = new Map<string, number>();
		for (const text of notChecked) {
			counts.set(text, (counts.get(text) ?? 0) + 1);
		}
		const head = [...counts]
			.map(([text, count]) => `${count} not checked: ${text}.`)
			.join(" ");
		const rest = unconfirmed - notChecked.length;
		return rest > 0
			? `${head} The other ${rest}: ${unconfirmedReasonClause(rest, timedOut, rootFallbackReasons, undefined, undefined, auxiliaryUnconfirmed)}`
			: head;
	}
	// #5943 (CR2): primary confirmed clean, only auxiliary server(s) did not
	// confirm. Name the auxiliary server(s) instead of blaming a silent
	// primary. This branch is checked BEFORE the #3750 root-fallback one so a
	// mixed batch names both: the recursion below passes the root-fallback
	// reasons on, and an earlier return here would swallow them the other way.
	if (auxiliaryUnconfirmed.count > 0) {
		const names = auxiliaryUnconfirmed.serverIds.join(", ");
		const label =
			auxiliaryUnconfirmed.serverIds.length === 1
				? `auxiliary server ${names}`
				: `auxiliary servers ${names}`;
		const head =
			auxiliaryUnconfirmed.count === unconfirmed
				? `${label} did not confirm clean (primary confirmed clean)`
				: `${auxiliaryUnconfirmed.count} where ${label} did not confirm clean (primary confirmed clean)`;
		const rest = unconfirmed - auxiliaryUnconfirmed.count;
		return rest > 0
			? `${head}; the other ${rest}: ${unconfirmedReasonClause(rest, timedOut, rootFallbackReasons)}`
			: `${head}.`;
	}
	// #3750: a third, disjoint reason — the file's server root fell back, so its
	// empty answer was demoted (`primaryRootFallback`). Named per server.
	if (rootFallbackReasons.length > 0) {
		return `${rootFallbackReasons.join("; ")} (${unconfirmed} unconfirmed in all).`;
	}
	const silent = unconfirmed - timedOut;
	if (timedOut > 0 && silent > 0) {
		return (
			`${timedOut} timed out (check didn't complete within budget) and ` +
			`${silent} from a server that cannot confirm clean (push-only, ` +
			"silent-on-clean)."
		);
	}
	if (timedOut > 0) {
		return `${timedOut} timed out (check didn't complete within the wait budget).`;
	}
	return (
		"from a server that cannot confirm clean (push-only, silent-on-clean; " +
		"e.g. classic typescript-language-server does not publish on a clean " +
		"re-check)."
	);
}

/**
 * Fan out `collectFileDiagnosticResult` across a file list at bounded
 * concurrency and reduce the results into the shape both batch-style callers
 * (`runBatchFileDiagnostics`/`runDirectoryDiagnostics`) render from —
 * previously duplicated identically between them (SonarCloud
 * `new_duplicated_lines_density` gate, surfaced when #571 added the
 * `nextWriteIndex` threading to both call sites). Purely mechanical
 * extraction: no behavior change, and does NOT touch the confirmed/
 * unconfirmed semantics `collectFileDiagnosticResult`/`tallyConfirmation`
 * already encode — those, and `lens_diagnostics` mode=full's separate,
 * deliberately different confirmation gate in `tools/lens-diagnostics.ts`,
 * are unrelated to this file's internal duplication and are left exactly
 * as they were.
 */
async function collectBatchDiagnostics(
	files: string[],
	severity: string,
	lspService: NonNullable<ReturnType<typeof getLSPService>>,
	options: BatchOptions,
): Promise<{
	results: FileDiagnosticResult[];
	fileErrors: string[];
	lspHealthWarnings: string[];
	total: number;
	truncated: boolean;
	omittedDiagnostics: number;
	omittedErrors: number;
	display: FileDiag[];
	primaryDisplay: FileDiag[];
	auxiliaryDisplay: FileDiag[];
	clean: number;
	unconfirmed: number;
	timedOut: number;
	notChecked: string[];
	rootFallbackReasons: string[];
	primaryUnavailable: PrimaryUnavailableTally;
	auxiliaryUnconfirmed: AuxiliaryUnconfirmedTally;
	outcomeCounts: Record<BatchFileOutcome, number>;
	incompleteFiles: number;
	// #6680: the aggregate auxiliary plan (see the pipeline in the body).
	auxiliaryParams: ParsedAuxiliaryParams;
	auxiliaryRowsPreCount: number;
	ruleFilteredOutCount: number;
	filteredTotal: number;
	auxiliaryFilteredCount: number;
	promotedRows: FileDiag[];
	promotedSet: Set<FileDiag>;
	restRows: FileDiag[];
	summaryRows: FileDiag[];
	auxiliarySummary: ReturnType<typeof buildAuxiliarySummary>;
	primaryCandidates: FileDiag[];
}> {
	// #671: one cache context for this whole batch/directory sweep — loaded
	// once, written back once after every file has been processed (see the
	// `persist()` call below), rather than round-tripping the on-disk cache
	// file per-file. Shared store with `runWorkspaceDiagnostics` (`lens_
	// diagnostics mode=full`'s engine); `scopeKey` keeps the two tools'
	// differently-scoped touches from cross-serving entries that wouldn't
	// actually match what each asked for (see `buildScopeKey`'s doc). #4323:
	// a check excludes the auxiliaries the operator turned off, so they are
	// part of its key. A primary-only check is included: its clientless
	// fallback read acquires auxiliaries too. `buildProbeScopeKey` keeps
	// this writer's keys apart from the sweep's, whose payload skips
	// `pi-lens-ignore`.
	const resolvedCwd = options.cwd ?? process.cwd();
	const cacheCtx = createWorkspaceDiagnosticsCacheContext(
		resolvedCwd,
		options.diskStamp,
	);
	const serverScope = options.serverScope ?? "all";
	// #6418: each file's exclusions and cache scope key come from its target
	// config when the caller supplies a per-file resolver.
	const excludeForFile = (file: string): ReadonlySet<string> | undefined =>
		options.excludeServerIdsForFile
			? options.excludeServerIdsForFile(file)
			: options.excludeServerIds;
	const scopeKeyFor = (file: string): string =>
		buildProbeScopeKey(serverScope, excludeForFile(file));
	const resultsByIndex = new Map<number, FileDiagnosticResult>();
	let completed = 0;
	const pendingIndices = new Map<string, number[]>();
	files.forEach((file, index) => {
		const queue = pendingIndices.get(file);
		if (queue) queue.push(index);
		else pendingIndices.set(file, [index]);
	});
	// #4320: a module created since a file was cached must reach its servers
	// before any lookup below, whatever the order of `files`. #4346: so must a
	// module named only by a file's imports, which nothing reports when it was
	// created outside pi-lens. So must a Go file's package files, which no
	// import names; and each resolved file's imports go to the cache. #4532
	// gap 13: a file that was clean on these bytes is resolved too, in its own
	// capped call so it displaces none of the others.
	const wasClean: string[] = [];
	const others: string[] = [];
	for (const file of files)
		(cacheCtx.wasClean(file, scopeKeyFor(file)) ? wasClean : others).push(file);
	const noteScope = (file: string, scope: ImportScope) =>
		cacheCtx.noteImportScope(file, scope);
	lspService.announceCreatedFiles(
		[...files, ...goPackageFilesToAnnounce(files)],
		[
			...(await importTargetsToAnnounce(resolvedCwd, others, noteScope)),
			...(await importTargetsToAnnounce(resolvedCwd, wasClean, noteScope)),
		],
	);
	const groups = groupFilesByPrimaryServer(files);
	await runPerServerGroups(
		groups,
		options.concurrency,
		async (group) => {
			if (options.signal?.aborted) return;
			const first = group.files[0];
			if (
				first &&
				lspService &&
				!isWarmAttached() &&
				typeof lspService.ensureWarmForSweep === "function"
			) {
				await lspService.ensureWarmForSweep(first, {
					signal: options.signal,
				});
				if (options.signal?.aborted) return;
			}
			await mapWithConcurrency(
				group.files,
				1,
				async (file) => {
					// Keep duplicate explicit paths in their original result slots.
					const index = pendingIndices.get(file)!.shift()!;
					const work = collectFileDiagnosticResult(
						file,
						severity,
						lspService,
						options.waitMs,
						options.nextWriteIndex,
						options.serverScope,
						cacheCtx,
						scopeKeyFor(file),
						resolvedCwd,
						options.onConfirmedNoBlockers,
						excludeForFile(file),
						options.mayBeStale?.(file),
					);
					const bounded = withDeadline(work, {
						ms: batchFileDeadlineMs(),
						onTimeout: "undefined",
						onReject: "undefined",
					});
					const result = await untilAborted(bounded, options.signal);
					resultsByIndex.set(
						index,
						result ??
							inconclusiveBatchResult(
								file,
								options.signal?.aborted
									? "Batch aborted before this file completed."
									: `File check exceeded ${batchFileDeadlineMs()}ms.`,
							),
					);
					completed += 1;
					options.onProgress?.(completed, files.length);
				},
				options.signal,
			);
		},
		options.signal,
	);
	// The retired local pool returned only slots whose mapper had run. Keep that
	// dense abort contract while restoring the original file order for callers.
	const results = [...resultsByIndex.entries()]
		.sort(([left], [right]) => left - right)
		.map(([, result]) => result);
	// Persist whatever was recorded, including a partial/aborted sweep's
	// already-completed files — same "don't throw away confirmed work"
	// posture as `runWorkspaceDiagnostics`.
	cacheCtx.persist();
	const fileErrors = results.flatMap((result) =>
		result.error ? [result.error] : [],
	);
	const lspHealthWarnings = results.flatMap((result) =>
		result.unavailable ? [result.unavailable] : [],
	);
	const allDiags = results.flatMap((result) => result.diagnostics);
	const total = allDiags.length;
	// #6680 pipeline over the flattened post-severity rows: rule filter ->
	// partition (the #1488 role predicate, never a per-file serverId
	// comparison) -> promote -> full summary -> row cap. Summarizing BEFORE
	// the cap keeps summary counts over every row, never the capped subset.
	// `clean`/`unconfirmed` below read the per-file results (pre-rule-filter),
	// so a hidden finding never makes a file read clean.
	const auxParams = options.auxiliaryParams ?? defaultAuxiliaryParams();
	const auxiliaryRowsPre = allDiags.filter((d) => isAuxiliaryRow(d));
	const ruleFiltered = applyAuxiliaryRuleFilter(allDiags, auxParams);
	const partition = partitionAuxiliaryRows(
		ruleFiltered.kept,
		auxParams,
		resolvedCwd,
	);
	const promotedSet = new Set(partition.promoted);
	const inlineCandidates =
		auxParams.effectiveMode === "full"
			? ruleFiltered.kept
			: ruleFiltered.kept.filter(
					(row) => promotedSet.has(row) || !isAuxiliaryRow(row),
				);
	const summaryRows =
		auxParams.effectiveMode === "summary" ? partition.rest : [];
	const auxiliarySummary = buildAuxiliarySummary(summaryRows);
	const isPrimaryRow = (d: FileDiag): boolean => !isAuxiliaryRow(d);
	const capped = capDiagnostics(
		inlineCandidates,
		isPrimaryRow,
		MAX_DIAGNOSTICS,
		(d) => promotedSet.has(d),
	);
	const display = capped.kept;
	const truncated = capped.truncated;
	const {
		clean,
		unconfirmed,
		timedOut,
		notChecked,
		primaryUnavailable,
		rootFallbackReasons,
		auxiliaryUnconfirmed,
	} = tallyConfirmation(results);
	for (const result of results) {
		result.outcome = classifyBatchFileOutcome(result);
	}
	const outcomeCounts = Object.fromEntries(
		(
			[
				"clean",
				"findings",
				"unsupported",
				"unavailable",
				"failed",
				"too_large",
				"inconclusive",
			] as const
		).map((outcome) => [
			outcome,
			results.filter((result) => result.outcome === outcome).length,
		]),
	) as Record<BatchFileOutcome, number>;
	const primaryDisplay = display.filter(isPrimaryRow);
	const auxiliaryDisplay = display.filter((d) => !isPrimaryRow(d));
	return {
		results,
		fileErrors,
		lspHealthWarnings,
		total,
		truncated,
		omittedDiagnostics: capped.omitted,
		omittedErrors: capped.omittedErrors,
		display,
		primaryDisplay,
		auxiliaryDisplay,
		clean,
		unconfirmed,
		timedOut,
		notChecked,
		rootFallbackReasons,
		primaryUnavailable,
		auxiliaryUnconfirmed,
		outcomeCounts,
		incompleteFiles: Math.max(0, files.length - results.length),
		// #6680: the aggregate plan both renderers present and count from.
		auxiliaryParams: auxParams,
		auxiliaryRowsPreCount: auxiliaryRowsPre.length,
		ruleFilteredOutCount: ruleFiltered.filteredOutCount,
		filteredTotal: ruleFiltered.kept.length,
		auxiliaryFilteredCount: ruleFiltered.kept.filter((d) => isAuxiliaryRow(d))
			.length,
		promotedRows: partition.promoted,
		promotedSet,
		restRows: partition.rest,
		summaryRows,
		auxiliarySummary,
		primaryCandidates: inlineCandidates.filter(isPrimaryRow),
	};
}

/**
 * #3965: resolve a `paths` entry list into the concrete files a batch check
 * scans. A directory entry expands through the scalar `path` route's own
 * bounded walk ({@link collectDirectoryScanFiles}) — same exclusions, same
 * scan-language decision; a file entry keeps its exact existing semantics
 * (input order preserved, explicit duplicates kept, a nonexistent entry kept
 * so the per-file collector's `path not found` failure survives). A file
 * named explicitly anywhere in the list is never re-added by a directory that
 * contains it, so overlapping entries check each file once.
 *
 * `directoriesWithoutFiles` carries the requested directories that yielded no
 * eligible file (empty, unreadable, or fully excluded): the caller renders
 * them as "no supported source files", not as per-file failures.
 */
async function expandPathsToFiles(
	cwd: string,
	rawPaths: string[],
	// #5371: entries the shared reader already resolved (and expanded from a
	// glob) skip the host resolver — running `resolveHostToolPath` twice on a
	// path it produced is the #5047 F2 fold.
	pathsAlreadyResolved = false,
): Promise<{
	files: string[];
	directoriesWithoutFiles: string[];
	capped: boolean;
}> {
	const explicitFiles: string[] = [];
	const directories: string[] = [];
	const seenFileKeys = new Set<string>();
	for (const entry of rawPaths) {
		const abs = normalizeMapKey(
			pathsAlreadyResolved ? entry : resolveHostToolPath(entry, cwd),
		);
		let stat: fs.Stats | undefined;
		try {
			stat = fs.statSync(abs);
		} catch {
			// Nonexistent on disk. Kept as a file entry below so the per-file
			// collector still reports `path not found` — a caller that names a
			// path must never read its absence as a clean answer.
		}
		if (stat?.isDirectory()) {
			directories.push(abs);
		} else {
			explicitFiles.push(abs);
			seenFileKeys.add(abs);
		}
	}

	const files = [...explicitFiles];
	const directoriesWithoutFiles: string[] = [];
	let capped = false;
	for (const directory of directories) {
		// The budget is shared across the whole request: a directory expands only
		// into what is left of MAX_FILES, so a list of directories cannot exceed
		// the single-directory route's own bound. Files an earlier entry already
		// covers are dropped BEFORE the budget is spent, so overlapping or
		// duplicate entries neither truncate early nor read as capped.
		const collected = await collectDirectoryScanFiles(
			directory,
			MAX_FILES - files.length,
			seenFileKeys,
		);
		capped ||= collected.capped;
		// Only a directory that held NO eligible file is "without files"; one
		// fully covered by an earlier entry, or starved by the shared budget,
		// held files and is not an empty answer.
		if (collected.eligible === 0) directoriesWithoutFiles.push(directory);
		for (const file of collected.files) {
			seenFileKeys.add(normalizeMapKey(file));
			files.push(file);
		}
	}
	if (capped) {
		// Bounded, once per workspace: the request asked for more eligible files
		// than the walk bound admits. The rendered result discloses the same cap.
		recordDegradationOnce({
			kind: "lsp-diagnostics-paths-cap",
			subject: cwd,
			reason: `paths directory expansion reached the ${MAX_FILES}-file cap; later entries were not checked`,
		});
	}
	return { files, directoriesWithoutFiles, capped };
}

async function runBatchFileDiagnostics(
	absPaths: string[],
	severity: string,
	lspService: NonNullable<ReturnType<typeof getLSPService>>,
	options: BatchOptions,
	// #3965: what directory expansion left out of the scan. `capped` is true
	// when it hit the MAX_FILES population bound; `directoriesWithoutFiles`
	// are requested directories that held no eligible file. A bounded scan
	// whose truncation or omission is invisible reads as a full answer
	// (AGENTS.md shape 10), so the render names both.
	scan: {
		capped: boolean;
		directoriesWithoutFiles: string[];
	} = { capped: false, directoriesWithoutFiles: [] },
) {
	const { capped, directoriesWithoutFiles } = scan;
	if (absPaths.length === 0) {
		return {
			content: [{ type: "text" as const, text: "No file paths provided." }],
			isError: true,
			details: { mode: "batch", severity, filesChecked: 0 },
		};
	}

	const {
		results,
		fileErrors,
		lspHealthWarnings,
		total,
		truncated,
		omittedDiagnostics,
		omittedErrors,
		display,
		primaryDisplay,
		auxiliaryDisplay,
		clean,
		unconfirmed,
		timedOut,
		notChecked,
		rootFallbackReasons,
		primaryUnavailable,
		auxiliaryUnconfirmed,
		outcomeCounts,
		incompleteFiles,
		auxiliaryParams: auxParams,
		auxiliaryRowsPreCount,
		ruleFilteredOutCount,
		filteredTotal,
		auxiliaryFilteredCount,
		promotedSet,
		restRows,
		summaryRows,
		auxiliarySummary,
	} = await collectBatchDiagnostics(absPaths, severity, lspService, options);
	// #3088: the batch's own suppressed bucket — one summed line, never one per
	// file or per finding.
	const dispositionSuppressed = results.reduce(
		(sum, result) => sum + (result.dispositionSuppressed ?? 0),
		0,
	);

	const lines: string[] = [
		`Files checked: ${results.length}${capped ? ` (capped at ${MAX_FILES})` : ""}`,
		ruleFilteredOutCount > 0
			? `Total diagnostics: ${filteredTotal} matching (${ruleFilteredOutCount} filtered out by rule filters)`
			: `Total diagnostics: ${total}`,
		`Concurrency: ${options.concurrency}`,
	];
	if (options.waitMs !== undefined)
		lines.push(`Wait budget: ${options.waitMs}ms`);
	lines.push(
		`Outcomes: ${Object.entries(outcomeCounts)
			.map(([outcome, count]) => `${outcome}=${count}`)
			.join(", ")}`,
	);
	// One bounded line, however many requested directories held no file.
	const { listed: emptyListed, text: emptyText } =
		describeDirectoriesWithoutFiles(directoriesWithoutFiles);
	if (directoriesWithoutFiles.length > 0) lines.push("", emptyText);
	const notConfirmed =
		outcomeCounts.inconclusive +
		outcomeCounts.unavailable +
		outcomeCounts.unsupported +
		outcomeCounts.failed +
		outcomeCounts.too_large +
		incompleteFiles;
	if (notConfirmed > 0) {
		lines.push(
			"",
			`Checks not confirmed: ${notConfirmed} (inconclusive/unavailable/unsupported/failed or not started).`,
		);
	}
	if (incompleteFiles > 0) {
		lines.push(
			"",
			`Batch incomplete: ${incompleteFiles} file${incompleteFiles === 1 ? "" : "s"} were not confirmed because the batch was aborted.`,
		);
	}
	const noDiagnosticsLine = noDiagnosticsFilesLine(results);
	if (noDiagnosticsLine) lines.push("", noDiagnosticsLine);
	// Individual file-error rows are NOT reserved here;
	// they ride in a budgeted block below (headings/counts stay reserved), so
	// a 100-path batch of missing paths cannot blow the char budget.
	const outcomeDetails: BatchOutcomeDetail[] = results.map((result) => ({
		file: normalizeMapKey(result.file),
		outcome: result.outcome!,
		reason: batchOutcomeReason(result),
	}));
	const tooLargeLines = renderBatchOutcomeLines(outcomeDetails);
	if (tooLargeLines.length > 0) {
		lines.push("", "Files too large for LSP diagnostics:", ...tooLargeLines);
	}
	if (lspHealthWarnings.length > 0) {
		lines.push("", "LSP health warnings:", ...lspHealthWarnings.slice(0, 10));
	}
	// #533/#570: surface unconfirmed files regardless of whether OTHER files in
	// the batch found real diagnostics — a mixed found/unconfirmed result must
	// not let the unconfirmed files silently pass as clean just because the
	// batch as a whole isn't "0 diagnostics". This tally is primary-server-only
	// (see collectFileDiagnosticResult) — it's the batch-level equivalent of
	// the single-file "Primary LSP: ..." line, always reported on its own.
	if (unconfirmed > 0) {
		lines.push(
			"",
			`${clean} file${clean === 1 ? "" : "s"} confirmed clean, ${unconfirmed} unconfirmed: ` +
				`${unconfirmedReasonClause(unconfirmed, timedOut, rootFallbackReasons, primaryUnavailable, notChecked, auxiliaryUnconfirmed)} NOT the same as 0 diagnostics.`,
		);
	}
	const auxiliaryOnlyLine = auxiliaryOnlyFindingsLine(results);
	if (auxiliaryOnlyLine) lines.push("", auxiliaryOnlyLine);
	// A withheld row is disclosed whatever else the call found, so the agent never
	// reads a partial filter as a complete answer (AGENTS.md shape 10): beside
	// survivors, beside a failed or unconfirmed file, and on a clean result.
	const withheldBatch = mergeWithheld(results.map((r) => r.withheldCompile));
	const withheld = withheldCompileNote(withheldBatch);
	const allClean =
		display.length === 0 &&
		unconfirmed === 0 &&
		outcomeCounts.clean === results.length;
	if (withheld && !allClean) lines.push("", withheld);
	// #6680: the summary/none/filtered presentation over the post-severity
	// population; `allClean` above already read the pre-filter per-file
	// outcomes, so a summarized or filtered finding never reads clean here.
	const summaryBlock = buildAuxiliarySummaryBlock(
		summaryRows,
		auxiliarySummary,
		auxParams,
		auxiliaryInspectToolName(options.host),
	);
	const promotedKept = auxiliaryDisplay.filter((d) => promotedSet.has(d));
	const restKept =
		auxParams.effectiveMode === "full"
			? auxiliaryDisplay.filter((d) => !promotedSet.has(d))
			: [];
	const auxHeading =
		auxParams.effectiveMode === "full"
			? auxiliaryDisplay.length > 0
				? `Auxiliary findings (${auxiliaryDisplay.length}):`
				: undefined
			: promotedKept.length > 0
				? `Auxiliary findings (${promotedKept.length}):`
				: undefined;
	const primaryBlockLines = [
		...(primaryDisplay.length > 0
			? ["", `Primary findings (${primaryDisplay.length}):`]
			: []),
		...primaryDisplay.map(formatDisplayDiag),
	];
	const promotedBlockLines = [
		...(auxHeading !== undefined && promotedKept.length > 0
			? ["", auxHeading]
			: []),
		...promotedKept.map(formatDisplayDiag),
	];
	const summaryBlockLines = summaryBlock.outOfRangeLine
		? []
		: [
				...(summaryBlock.rowLines.length > 0 ? [""] : []),
				...summaryBlock.headerLines,
				...summaryBlock.rowLines,
			];
	const restBlockLines = [
		...(auxHeading !== undefined && promotedKept.length === 0
			? ["", auxHeading]
			: []),
		...restKept.map(formatDisplayDiag),
	];
	const afterLines: string[] = [];
	if (summaryBlock.outOfRangeLine) {
		afterLines.push("", summaryBlock.outOfRangeLine, summaryBlock.inspectLine);
	} else if (summaryBlock.rowLines.length > 0) {
		afterLines.push(summaryBlock.inspectLine);
	}
	if (auxParams.effectiveMode === "none" && restRows.length > 0) {
		afterLines.push("", auxiliaryOmittedLine(restRows.length, restRows));
	}
	if (filteredTotal === 0 && ruleFilteredOutCount > 0) {
		afterLines.push("", ruleFilteredOutLine(ruleFilteredOutCount));
	} else if (ruleFilteredOutCount > 0) {
		// Partial exclusions counted beside survivors.
		afterLines.push(
			"",
			partialRuleFilteredOutLine(ruleFilteredOutCount, filteredTotal),
		);
	}
	if (truncated) {
		afterLines.push(
			"",
			omittedDiagnosticsLine(omittedDiagnostics, omittedErrors),
		);
	}
	const suppressedLine = dispositionSuppressedLine(dispositionSuppressed);
	if (suppressedLine) afterLines.push("", suppressedLine);
	const assembled = assembleAuxiliaryReport({
		before: lines,
		blocks: [
			{
				kind: "primary",
				lines: primaryBlockLines,
				rows: primaryDisplay,
				preambleCount: primaryBlockLines.length - primaryDisplay.length,
				isErrorRow: (d) => d.severity === 1,
			},
			{
				kind: "promoted",
				lines: promotedBlockLines,
				rows: promotedKept,
				preambleCount: promotedBlockLines.length - promotedKept.length,
				isErrorRow: (d) => d.severity === 1,
			},
			{
				kind: "summary",
				lines: summaryBlockLines,
				rows: summaryBlock.rowLines,
				preambleCount: summaryBlockLines.length - summaryBlock.rowLines.length,
			},
			{
				kind: "rest",
				lines: restBlockLines,
				rows: restKept,
				preambleCount: restBlockLines.length - restKept.length,
				isErrorRow: (d) => d.severity === 1,
			},
			{
				// Budgeted (lowest priority) with the assembler's counted
				// omission clause when cut: the heading is this block's
				// protected prefix (never popped, counted first), so it
				// renders immediately before its rows and still renders
				// when every row is popped.
				kind: "fileErrors",
				lines: fileErrors.length > 0 ? ["", "File errors:", ...fileErrors] : [],
				rows: fileErrors,
				preambleCount: fileErrors.length > 0 ? 2 : 0,
				protectedPrefixCount: fileErrors.length > 0 ? 2 : 0,
			},
		],
		after: afterLines,
		ruleOffset: auxParams.ruleOffset,
		summaryOutOfRange: summaryBlock.outOfRangeLine !== undefined,
		priorOmittedErrors: omittedErrors,
	});
	const shownSet = new Set([
		...(assembled.keptRowsByBlock[0] ?? []),
		...(assembled.keptRowsByBlock[1] ?? []),
		...(assembled.keptRowsByBlock[3] ?? []),
	]);
	const shownDisplay = display.filter((d) => shownSet.has(d));
	const charOmittedErrors = assembled.charOmittedErrors;
	const truncatedByChars = assembled.truncatedByChars;
	const nextRuleOffset = assembled.nextRuleOffset;
	const auxiliaryShownCount = shownDisplay.filter((d) =>
		isAuxiliaryRow(d),
	).length;
	const text =
		allClean &&
		display.length === 0 &&
		summaryBlock.rowLines.length === 0 &&
		promotedKept.length === 0 &&
		primaryDisplay.length === 0
			? [
					...lines,
					"",
					withheld
						? `No diagnostics found. ${withheld}`
						: "No diagnostics found.",
					// The all-filtered disclosure belongs to this
					// path too — it bypasses the assembled text entirely.
					...(filteredTotal === 0 && ruleFilteredOutCount > 0
						? ["", ruleFilteredOutLine(ruleFilteredOutCount)]
						: []),
					...(suppressedLine ? ["", suppressedLine] : []),
				].join("\n")
			: assembled.text;

	return {
		content: [{ type: "text" as const, text }],
		details: {
			mode: "batch",
			severity,
			serverScope: options.serverScope ?? "all",
			filesChecked: results.length,
			...(capped ? { capped: true } : {}),
			...(directoriesWithoutFiles.length > 0
				? { directoriesWithoutFiles: emptyListed }
				: {}),
			concurrency: options.concurrency,
			waitMs: options.waitMs,
			diagnostics: shownDisplay,
			primaryDiagnosticsCount: primaryDisplay.length,
			auxiliaryDiagnosticsCount: auxiliaryRowsPreCount,
			auxiliaryMode: auxParams.effectiveMode,
			auxiliaryShownCount,
			auxiliaryOmittedCount: auxiliaryFilteredCount - auxiliaryShownCount,
			auxiliarySummary,
			truncatedByChars,
			...(truncatedByChars ? { outputCharCap: MAX_OUTPUT_CHARS } : {}),
			...(nextRuleOffset !== undefined ? { nextRuleOffset } : {}),
			...(ruleFilteredOutCount > 0 ? { ruleFilteredOutCount } : {}),
			totalDiagnostics: total,
			...(dispositionSuppressed > 0 && { dispositionSuppressed }),
			...(withheldBatch && { withheldCompile: withheldBatch }),
			truncated,
			...(truncated || charOmittedErrors > 0
				? { omittedErrors: omittedErrors + charOmittedErrors }
				: {}),
			cleanFiles: clean,
			unconfirmedFiles: unconfirmed,
			timedOutFiles: timedOut > 0 ? timedOut : undefined,
			outcomes: results.map((result) => ({
				file: normalizeMapKey(result.file),
				outcome: result.outcome,
				reason: batchOutcomeReason(result),
				primaryDiagnosticsCount: result.diagnostics.filter(
					(diagnostic) => !isAuxiliaryRow(diagnostic),
				).length,
				auxiliaryDiagnosticsCount: result.diagnostics.filter((diagnostic) =>
					isAuxiliaryRow(diagnostic),
				).length,
			})),
			outcomeCounts,
			incompleteFiles: incompleteFiles > 0 ? incompleteFiles : undefined,
			fileErrors: fileErrors.length > 0 ? fileErrors : undefined,
			lspHealthWarnings:
				lspHealthWarnings.length > 0 ? lspHealthWarnings : undefined,
		},
	};
}

/**
 * The scan-language DECISION `runDirectoryDiagnostics` makes, pulled out as
 * its own function so `tests/tools/lsp-diagnostics-scan-family.test.ts` can
 * pin it against the golden `LANG_EXTENSIONS` table for every 1- and
 * 2-extension combination in that table's universe without spinning up one
 * real directory (and the full LSP-mocked tool) per combination — `hasMatch`
 * is the only I/O-shaped seam, so the caller decides whether it is backed by
 * a real `collectFiles` walk (production) or an in-memory extension-set probe
 * (tests).
 *
 * Walks `SCAN_LANGUAGE_PRIORITY`'s FAMILIES in order and unions each member
 * id's {@link extensionsForLanguage} into ONE `hasMatch` call — the first
 * family with any match wins the whole directory for this pass. Grouping by
 * family (not trying each id alone) is what makes a directory mixing BOTH
 * extensions of a registry-split pair (`.ts`+`.tsx`, `.css`+`.scss`, ...)
 * behavior-preserving vs the pre-#2434 bundled-key table: a flat per-id loop
 * stopped at the first id with ANY match, silently losing the sibling half of
 * a split pair present in the same directory (#2458 fix-round F1).
 */
export async function resolveDirectoryScanExtensions(
	hasMatch: (extensions: readonly string[]) => boolean | Promise<boolean>,
): Promise<readonly string[] | undefined> {
	for (const family of SCAN_LANGUAGE_PRIORITY) {
		const exts = family.flatMap((languageId) =>
			extensionsForLanguage(languageId),
		);
		if (await hasMatch(exts)) {
			return exts;
		}
	}
	return undefined;
}

/**
 * #3965: the bounded directory collection the scalar `path` route
 * ({@link runDirectoryDiagnostics}) and the `paths` batch's directory
 * expansion ({@link expandPathsToFiles}) both use — ONE walker with the one
 * exclusion rule (`projectIgnorePredicate`) and the one scan-language decision
 * (`resolveDirectoryScanExtensions`), never a second traversal. `maxFiles`
 * bounds the returned list (the caller owns the budget across a multi-entry
 * `paths` request); `capped` reports that the directory held more eligible
 * files than that bound, so the caller discloses the truncation instead of
 * silently narrowing the scan (AGENTS.md shape 10).
 */
async function collectDirectoryScanFiles(
	absPath: string,
	maxFiles: number,
	// Files the caller already covers (the `paths` batch's earlier entries),
	// keyed by `normalizeMapKey`. They are dropped before `maxFiles` is applied.
	seen: ReadonlySet<string> = new Set(),
): Promise<{ files: string[]; capped: boolean; eligible: number }> {
	const isIgnored = projectIgnorePredicate(absPath);
	let collectedFiles: string[] = [];
	await resolveDirectoryScanExtensions(async (exts) => {
		collectedFiles = await collectFiles(
			absPath,
			[...exts],
			// At most `seen.size` collected files can be dropped below, so this
			// walk still sees `maxFiles + 1` new files when the directory has them.
			maxFiles + seen.size + 1,
			isIgnored,
		);
		return collectedFiles.length > 0;
	});
	const fresh = collectedFiles.flatMap((file) =>
		seen.has(normalizeMapKey(file)) ? [] : [file],
	);
	return {
		files: fresh.slice(0, maxFiles),
		capped: fresh.length > maxFiles,
		// Raw count: a directory whose files are all `seen` is not empty.
		eligible: collectedFiles.length,
	};
}

/**
 * The "no supported source files" sentence for requested directories that held
 * no eligible file — one site for the scalar route, the all-empty `paths`
 * request, and the mixed `paths` request. At most five are named and the rest
 * counted, so the line stays bounded.
 */
function describeDirectoriesWithoutFiles(directories: string[]): {
	listed: string[];
	text: string;
} {
	const listed = directories.slice(0, 5);
	const more = directories.length - listed.length;
	return {
		listed,
		text: `No supported source files found in: ${listed.map(toDisplayPath).join(", ")}${more > 0 ? ` (+${more} more)` : ""}`,
	};
}

async function runDirectoryDiagnostics(
	absPath: string,
	severity: string,
	lspService: NonNullable<ReturnType<typeof getLSPService>>,
	options: BatchOptions,
) {
	const { files: filesToProcess, capped: wasCapped } =
		await collectDirectoryScanFiles(absPath, MAX_FILES);

	if (filesToProcess.length === 0) {
		return {
			content: [
				{
					type: "text" as const,
					text: describeDirectoriesWithoutFiles([absPath]).text,
				},
			],
			details: {
				filePath: absPath,
				mode: "directory",
				severity,
				filesScanned: 0,
			},
		};
	}

	const {
		results,
		fileErrors,
		lspHealthWarnings,
		total,
		truncated,
		omittedDiagnostics,
		omittedErrors,
		display,
		primaryDisplay,
		auxiliaryDisplay,
		clean,
		unconfirmed,
		timedOut,
		notChecked,
		rootFallbackReasons,
		primaryUnavailable,
		auxiliaryUnconfirmed,
		outcomeCounts,
		auxiliaryParams: auxParams,
		auxiliaryRowsPreCount,
		ruleFilteredOutCount,
		filteredTotal,
		auxiliaryFilteredCount,
		promotedSet,
		restRows,
		summaryRows,
		auxiliarySummary,
	} = await collectBatchDiagnostics(
		filesToProcess,
		severity,
		lspService,
		options,
	);
	// #3088: the directory scan's own suppressed bucket — one summed line.
	const dispositionSuppressed = results.reduce(
		(sum, result) => sum + (result.dispositionSuppressed ?? 0),
		0,
	);
	const suppressedLine = dispositionSuppressedLine(dispositionSuppressed);
	const outcomeDetails: BatchOutcomeDetail[] = results.map((result) => ({
		file: normalizeMapKey(result.file),
		outcome: result.outcome!,
		reason: batchOutcomeReason(result),
	}));
	const auxiliaryOnlyLine = auxiliaryOnlyFindingsLine(results);
	const tooLargeLines = renderBatchOutcomeLines(outcomeDetails, (file) =>
		toDisplayPath(path.relative(absPath, file)),
	);
	const noDiagnosticsLine = noDiagnosticsFilesLine(results, (file) =>
		toDisplayPath(path.relative(absPath, file)),
	);

	const withheldDirectory = mergeWithheld(
		results.map((r) => r.withheldCompile),
	);
	const withheldDisclosure = withheldCompileNote(withheldDirectory);
	let shownDisplay = display;
	let dirTruncatedByChars = false;
	let dirNextRuleOffset: number | undefined;
	let dirCharOmittedErrors = 0;
	let text: string;
	if (total === 0) {
		// #533/#570: an unconfirmed-containing directory result must never
		// render as a bare "no diagnostics" — that reads as an affirmative
		// clean scan the server never actually gave for those files.
		const cleanLine =
			unconfirmed > 0
				? `${clean} clean · ${unconfirmed} unconfirmed: ` +
					`${unconfirmedReasonClause(unconfirmed, timedOut, rootFallbackReasons, primaryUnavailable, notChecked, auxiliaryUnconfirmed)} NOT the same as 0 diagnostics.`
				: withheldDisclosure
					? `No diagnostics found. ${withheldDisclosure}`
					: "No diagnostics found.";
		const cleanLineShown =
			unconfirmed > 0 ||
			(lspHealthWarnings.length === 0 &&
				outcomeCounts.clean === filesToProcess.length);
		text = [
			`Directory: ${toDisplayPath(absPath)}`,
			`Files scanned: ${filesToProcess.length}${wasCapped ? ` (capped at ${MAX_FILES})` : ""}`,
			...(lspHealthWarnings.length > 0
				? [
						"LSP unavailable for one or more files:",
						...lspHealthWarnings.slice(0, 10),
					]
				: []),
			...(noDiagnosticsLine ? ["", noDiagnosticsLine] : []),
			// #4403: an unconfirmed file says why even beside a health warning,
			// which names what was missing but not that the file is unconfirmed.
			...(cleanLineShown ? [cleanLine] : []),
			// The clean sentence carries the disclosure only when nothing is
			// unconfirmed; every other shape names it on its own line (#4638 r3 N2).
			...(withheldDisclosure && !(cleanLineShown && unconfirmed === 0)
				? ["", withheldDisclosure]
				: []),
			...(tooLargeLines.length > 0
				? ["", "Files too large for LSP diagnostics:", ...tooLargeLines]
				: []),
			...(suppressedLine ? ["", suppressedLine] : []),
		].join("\n");
	} else {
		const lines: string[] = [
			`Directory: ${toDisplayPath(absPath)}`,
			`Files scanned: ${filesToProcess.length}${wasCapped ? ` (capped at ${MAX_FILES})` : ""}`,
			`Files with errors: ${new Set(results.filter((result) => result.diagnostics.length > 0).map((result) => result.file)).size}`,
			ruleFilteredOutCount > 0
				? `Total diagnostics: ${filteredTotal} matching (${ruleFilteredOutCount} filtered out by rule filters)`
				: `Total diagnostics: ${total}`,
			...(lspHealthWarnings.length > 0
				? ["", "LSP health warnings:", ...lspHealthWarnings.slice(0, 10)]
				: []),
			...(noDiagnosticsLine ? ["", noDiagnosticsLine] : []),
			// #533/#570: the remaining clean-looking files in a mixed scan may
			// still be unconfirmed — say so even though the directory as a
			// whole found diagnostics elsewhere.
			...(unconfirmed > 0
				? [
						"",
						`${clean} other file${clean === 1 ? "" : "s"} confirmed clean, ${unconfirmed} unconfirmed: ` +
							unconfirmedReasonClause(
								unconfirmed,
								timedOut,
								rootFallbackReasons,
								primaryUnavailable,
								notChecked,
								auxiliaryUnconfirmed,
							),
					]
				: []),
			...(auxiliaryOnlyLine ? ["", auxiliaryOnlyLine] : []),
			"",
		];
		const toRelative = (d: FileDiag): FileDiag => ({
			...d,
			file: path.relative(absPath, d.file),
		});
		// #6680: same presentation plan as the batch renderer, over the
		// directory-relative rows.
		const summaryBlock = buildAuxiliarySummaryBlock(
			summaryRows,
			auxiliarySummary,
			auxParams,
			auxiliaryInspectToolName(options.host),
		);
		const promotedKept = auxiliaryDisplay.filter((d) => promotedSet.has(d));
		const restKept =
			auxParams.effectiveMode === "full"
				? auxiliaryDisplay.filter((d) => !promotedSet.has(d))
				: [];
		const auxHeading =
			auxParams.effectiveMode === "full"
				? auxiliaryDisplay.length > 0
					? `Auxiliary findings (${auxiliaryDisplay.length}):`
					: undefined
				: promotedKept.length > 0
					? `Auxiliary findings (${promotedKept.length}):`
					: undefined;
		const primaryBlockLines = [
			...(primaryDisplay.length > 0
				? [`Primary findings (${primaryDisplay.length}):`]
				: []),
			...primaryDisplay.map(toRelative).map(formatDisplayDiag),
			...(primaryDisplay.length > 0 &&
			(auxHeading !== undefined || summaryBlock.rowLines.length > 0)
				? [""]
				: []),
		];
		const promotedBlockLines = [
			...(auxHeading !== undefined && promotedKept.length > 0
				? [auxHeading]
				: []),
			...promotedKept.map(toRelative).map(formatDisplayDiag),
		];
		const summaryBlockLines = summaryBlock.outOfRangeLine
			? []
			: [...summaryBlock.headerLines, ...summaryBlock.rowLines];
		const restBlockLines = [
			...(auxHeading !== undefined && promotedKept.length === 0
				? [auxHeading]
				: []),
			...restKept.map(toRelative).map(formatDisplayDiag),
		];
		const afterLines: string[] = [];
		if (summaryBlock.outOfRangeLine) {
			afterLines.push(
				"",
				summaryBlock.outOfRangeLine,
				summaryBlock.inspectLine,
			);
		} else if (summaryBlock.rowLines.length > 0) {
			afterLines.push(summaryBlock.inspectLine);
		}
		if (auxParams.effectiveMode === "none" && restRows.length > 0) {
			afterLines.push("", auxiliaryOmittedLine(restRows.length, restRows));
		}
		if (filteredTotal === 0 && ruleFilteredOutCount > 0) {
			afterLines.push("", ruleFilteredOutLine(ruleFilteredOutCount));
		} else if (ruleFilteredOutCount > 0) {
			// Partial exclusions counted beside survivors.
			afterLines.push(
				"",
				partialRuleFilteredOutLine(ruleFilteredOutCount, filteredTotal),
			);
		}
		if (truncated) {
			afterLines.push(
				"",
				omittedDiagnosticsLine(omittedDiagnostics, omittedErrors),
			);
		}
		if (suppressedLine) afterLines.push("", suppressedLine);
		if (withheldDisclosure) afterLines.push("", withheldDisclosure);
		if (tooLargeLines.length > 0) {
			afterLines.push(
				"",
				"Files too large for LSP diagnostics:",
				...tooLargeLines,
			);
		}
		const assembled = assembleAuxiliaryReport({
			before: lines,
			blocks: [
				{
					kind: "primary",
					lines: primaryBlockLines,
					rows: primaryDisplay,
					preambleCount: primaryDisplay.length > 0 ? 1 : 0,
					isErrorRow: (d) => d.severity === 1,
				},
				{
					kind: "promoted",
					lines: promotedBlockLines,
					rows: promotedKept,
					preambleCount: promotedBlockLines.length - promotedKept.length,
					isErrorRow: (d) => d.severity === 1,
				},
				{
					kind: "summary",
					lines: summaryBlockLines,
					rows: summaryBlock.rowLines,
					preambleCount:
						summaryBlockLines.length - summaryBlock.rowLines.length,
				},
				{
					kind: "rest",
					lines: restBlockLines,
					rows: restKept,
					preambleCount: restBlockLines.length - restKept.length,
					isErrorRow: (d) => d.severity === 1,
				},
			],
			after: afterLines,
			ruleOffset: auxParams.ruleOffset,
			summaryOutOfRange: summaryBlock.outOfRangeLine !== undefined,
			priorOmittedErrors: omittedErrors,
		});
		const shownSet = new Set([
			...(assembled.keptRowsByBlock[0] ?? []),
			...(assembled.keptRowsByBlock[1] ?? []),
			...(assembled.keptRowsByBlock[3] ?? []),
		]);
		shownDisplay = display.filter((d) => shownSet.has(d));
		dirCharOmittedErrors = assembled.charOmittedErrors;
		dirTruncatedByChars = assembled.truncatedByChars;
		dirNextRuleOffset = assembled.nextRuleOffset;
		text = assembled.text;
	}

	return {
		content: [{ type: "text" as const, text }],
		details: {
			filePath: absPath,
			mode: "directory",
			severity,
			serverScope: options.serverScope ?? "all",
			filesScanned: filesToProcess.length,
			capped: wasCapped,
			diagnostics: shownDisplay.map((d) => ({
				file: path.relative(absPath, d.file),
				line: d.line,
				character: d.character,
				severity: d.severity,
				message: d.message,
				source: d.source,
				code: d.code,
			})),
			primaryDiagnosticsCount: primaryDisplay.length,
			auxiliaryDiagnosticsCount: auxiliaryRowsPreCount,
			auxiliaryMode: auxParams.effectiveMode,
			auxiliaryShownCount: shownDisplay.filter((d) => isAuxiliaryRow(d)).length,
			auxiliaryOmittedCount:
				auxiliaryFilteredCount -
				shownDisplay.filter((d) => isAuxiliaryRow(d)).length,
			auxiliarySummary,
			truncatedByChars: dirTruncatedByChars,
			...(dirTruncatedByChars ? { outputCharCap: MAX_OUTPUT_CHARS } : {}),
			...(dirNextRuleOffset !== undefined
				? { nextRuleOffset: dirNextRuleOffset }
				: {}),
			...(ruleFilteredOutCount > 0 ? { ruleFilteredOutCount } : {}),
			totalDiagnostics: total,
			...(dispositionSuppressed > 0 && { dispositionSuppressed }),
			...(withheldDirectory && { withheldCompile: withheldDirectory }),
			truncated,
			...(truncated || dirCharOmittedErrors > 0
				? { omittedErrors: omittedErrors + dirCharOmittedErrors }
				: {}),
			cleanFiles: clean,
			unconfirmedFiles: unconfirmed,
			outcomes: outcomeDetails,
			outcomeCounts,
			timedOutFiles: timedOut > 0 ? timedOut : undefined,
			fileErrors: fileErrors.length > 0 ? fileErrors : undefined,
			lspHealthWarnings:
				lspHealthWarnings.length > 0 ? lspHealthWarnings : undefined,
			concurrency: options.concurrency,
			waitMs: options.waitMs,
		},
	};
}

// ── helpers ─────────────────────────────────────────────────────────────

/**
 * #6680: the one cap for a diagnostics list. `capFindings` (the shared owner
 * in `clients/findings-cap.ts`) selects in priority order (primary errors,
 * other primary rows, promoted auxiliary rows, auxiliary errors, other
 * auxiliary rows; without a promoted predicate the middle three collapse to
 * auxiliary errors); this caller counts the hidden rows by kind. A slice before
 * ranking let auxiliary hints in an early file decide which later primary
 * errors survived.
 */
type CappedDiagnostics<T> = {
	kept: T[];
	truncated: boolean;
	omitted: number;
	omittedErrors: number;
	/** Hidden primary rows that are not errors. */
	omittedPrimary: number;
	omittedAuxiliary: number;
};

function capDiagnostics<T extends { severity: number }>(
	rows: readonly T[],
	isPrimary: (row: T) => boolean,
	cap = MAX_DIAGNOSTICS,
	// #6680: promoted auxiliary rows outrank the inline auxiliary remainder
	// (budget priority 3 over 5); absent, the pre-#6680 four buckets hold.
	isPromoted?: (row: T) => boolean,
): CappedDiagnostics<T> {
	const { kept, hidden } = capFindings(rows, cap, (row) => {
		const error = row.severity === 1;
		if (isPrimary(row)) return error ? 0 : 1;
		if (isPromoted !== undefined) return isPromoted(row) ? 2 : error ? 3 : 4;
		return error ? 2 : 3;
	});
	let omittedErrors = 0;
	let omittedPrimary = 0;
	let omittedAuxiliary = 0;
	for (const row of hidden) {
		const error = row.severity === 1;
		if (error) omittedErrors += 1;
		if (!isPrimary(row)) omittedAuxiliary += 1;
		else if (!error) omittedPrimary += 1;
	}
	return {
		kept,
		truncated: hidden.length > 0,
		omitted: hidden.length,
		omittedErrors,
		omittedPrimary,
		omittedAuxiliary,
	};
}

function diagnosticsCapSummary(
	total: number,
	shown: number,
	omitted: Pick<
		CappedDiagnostics<unknown>,
		"omittedErrors" | "omittedPrimary" | "omittedAuxiliary"
	>,
): string {
	const reasons: string[] = [];
	if (omitted.omittedErrors > 0) {
		reasons.push(
			`${omitted.omittedErrors} error${omitted.omittedErrors === 1 ? "" : "s"} not shown`,
		);
	}
	if (omitted.omittedPrimary > 0) {
		reasons.push(
			`${omitted.omittedPrimary} non-error primary row${omitted.omittedPrimary === 1 ? "" : "s"} not shown`,
		);
	}
	if (omitted.omittedAuxiliary > 0)
		reasons.push("auxiliary rows dropped first");
	return `Found ${total} diagnostics (showing ${shown}; ${reasons.join("; ")}):`;
}

function omittedDiagnosticsLine(
	omitted: number,
	omittedErrors: number,
): string {
	const errorClause =
		omittedErrors > 0
			? `, including ${omittedErrors} error${omittedErrors === 1 ? "" : "s"}`
			: "";
	return `... (${omitted} more diagnostics not shown${errorClause})`;
}

function applySeverityFilter<T extends { severity: number }>(
	diags: T[],
	severity: string,
): T[] {
	if (severity === "all") return diags;
	const maxLevel: Record<string, number> = {
		error: 1,
		warning: 2,
		information: 3,
		hint: 4,
	};
	const max = maxLevel[severity] ?? 0;
	if (max === 0) return diags;
	return diags.filter((d) => (d.severity ?? 3) <= max);
}

function formatDisplayDiag(d: FileDiag): string {
	const sevName = SEVERITY_NAMES[d.severity] ?? "unknown";
	const file = toDisplayPath(d.file);
	const loc =
		d.line !== undefined
			? `${file}:${d.line + 1}:${(d.character ?? 0) + 1}`
			: file;
	const src = d.source ? `[${d.source}]` : "";
	const code = d.code ? ` (${d.code})` : "";
	return `${loc}: ${sevName}${src}${code}: ${d.message}`;
}

function formatDiag(diag: LSPDiagnostic): string {
	const loc =
		diag.range?.start?.line !== undefined
			? `L${diag.range.start.line + 1}:${(diag.range.start.character ?? 0) + 1}`
			: "";
	const src = diag.source ? `[${diag.source}]` : "";
	const code = diag.code ? ` (${diag.code})` : "";
	const sevName = SEVERITY_NAMES[diag.severity] ?? "unknown";
	return `${loc}: ${sevName}${src}${code}: ${diag.message}`;
}
