/**
 * Declarative Tool Dispatcher for pi-lens
 *
 * Redesigned to handle the full complexity of pi-lens's tool_result handler:
 * - Multiple tools with different semantics (blocking, warning, silent)
 * - Delta mode (baseline tracking)
 * - Autofix handling
 * - Output aggregation and formatting
 *
 * Key abstractions:
 * - RunnerDefinition: A tool that can be run
 * - Diagnostic: Structured issue representation
 * - OutputSemantic: How to display (blocking, warning, silent, etc.)
 * - BaselineStore: Track pre-existing issues for delta mode
 */

import type { GenerationHandle } from "../generation-guard.js";
import { logExtension, type ExtensionLogLevel } from "../extension-log.js";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FileKind } from "../file-kinds.js";
import { recordRunner } from "../widget-state.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "../degradation-ledger.js";
import { detectFileKind } from "../file-kinds.js";
import { detectFileRole } from "../file-role.js";
import {
	classifyGeneratedOrArtifactDetailed,
	type GeneratedArtifactEvidence,
} from "../generated-artifacts.js";
import { createGitAttributeWalkMemo } from "../git-check-attr.js";
import { isTestFile } from "../file-utils.js";
import { primaryGroupFor } from "./primary-group.js";
import { resolveLanguageRootForFile } from "../language-profile.js";
import { logLatency, phaseFinished, phaseStarted } from "../latency-logger.js";
import { isSpawnableCommand } from "../installer/index.js";
import {
	isAbsoluteFilePath,
	isWindowsPath,
	normalizeEphemeralMapKey,
	normalizeMapKey,
	toPosix,
} from "../path-utils.js";
import { loadPiLensProjectConfig } from "../project-lens-config.js";
import { withBudget } from "../deadline-utils.js";
import { isCallerRelease } from "../single-flight.js";
import { getAmbientAbortSignal } from "../safe-spawn.js";
import {
	type SpawnCooldownIdentity,
	spawnCooldownScope,
} from "../spawn-abort-scope.js";
import { freshnessFromMtime } from "../freshness.js";
import {
	isInSpawnTimeoutCooldown,
	reserveSpawnTimeoutRetry,
	retargetSpawnTimeoutRetry,
	type SpawnTimeoutRetry,
	settleSpawnTimeoutRetry,
	startSpawnTimeoutRetry,
} from "../spawn-timeout-cooldown.js";
import { RUNTIME_CONFIG, getRunnerTimeoutFloorMs } from "../runtime-config.js";
import {
	classifyDiagnostic,
	isSecretDiagnostic,
} from "./diagnostic-taxonomy.js";
import { createAvailabilityChecker } from "./runners/utils/runner-helpers.js";
import type { FactStore } from "./fact-store.js";
import {
	crossLaneKey,
	foldSpace,
	standingFindings,
} from "../finding-identity.js";
import { linesOfRanges, rangesOfLines } from "../line-alignment.js";
import {
	applyFindingPolicyByOwner,
	inlineBlockerIdentities,
} from "./finding-policy.js";
import { getToolPlan } from "./plan.js";
import { resolveRunnerPath, toRunnerDisplayPath } from "./runner-context.js";
import {
	DROPPED_BY_RESET,
	classifyObservedRunner,
	holdFlight,
	runnerFlightKey,
	COLLECT_LATER_THRESHOLD_MS,
	observeRunnerLatency,
	runCollectLater,
	type CollectLaterTier,
} from "./collect-later-tier.js";
import { deferRunnerFindings } from "./pending-runner-findings.js";
import {
	ADOPTED_ROOT_RUNNER_ALLOWLIST,
	filterGroupsForAdoptedRoot,
} from "./adopted-root-runners.js";

import { laneCopyStandsFor, semanticRank } from "./lane-copies.js";
import {
	findingClassKey,
	reportsSameProblem,
	restatesFinding,
	withClassSeverity,
} from "./rule-id-normalize.js";
import {
	applyRulePolicy,
	projectRulePolicy,
	resolveDispatchPolicyConfigForFile,
	rulePolicyMapFromResolution,
	ruleThresholdFromResolution,
} from "./rule-policy.js";
import {
	DISABLED_BY_CONFIG_SKIP_REASON,
	disabledRunnerIdsFor,
} from "./disabled-runners.js";
import {
	configuredLintFor,
	continuesPastSuccess,
	endsLintFallback,
	endsLintFallbackWhenDeferred,
	isUnconfiguredLinter,
	NOT_CONFIGURED_FOR_LANGUAGE_SKIP_REASON,
	orderLintFallback,
} from "./language-lint.js";
import { getToolProfile } from "./tool-profile.js";
import {
	type EarlierLook,
	earlierLookFactKey,
	movedKey,
	notInLook,
	pairMovedRows,
	writtenLine,
	stampRows,
	withoutUnknownNotes,
} from "./earlier-look.js";
import {
	extendLateDeltaAnswer,
	lateDeltaAnswer,
	rememberLateDelta,
} from "./late-delta.js";
import { hasPendingAuxiliaryCoverage } from "../lsp/pending-aux-coverage.js";
import {
	originReader,
	takeOrigins,
	withUnknownOrigin,
} from "./pre-edit-seed.js";
import {
	checkedVerdict,
	emptyDispatchResult,
	IN_FLIGHT_REASON,
	isRunnerClaimSource,
	isNotApplicableSkipReason,
	isReportedError,
	isRunnerSkipReason,
	NO_ANALYZER_REASON,
	NO_SERVER_REASON,
	noPrimaryCheckerReason,
	hasUsableResult,
	reachedNoVerdict,
	SKIP_REASON_PHRASE,
	skipped,
	spanOverlapsModifiedRanges,
	TOOL_UNUSABLE_SKIP_REASONS,
	unchecked,
} from "./types.js";

import type {
	Diagnostic,
	DispatchContext,
	DispatchResult,
	OutputSemantic,
	PiAgentAPI,
	RejectedConfig,
	RejectedConfigNotice,
	RunnerDefinition,
	RunnerGroup,
	RunnerLane,
	RunnerRegistry as RunnerRegistryContract,
	RunnerResult,
	RunnerClaimSource,
	RunnerSkipReason,
	UnansweredScanners,
} from "./types.js";
import {
	DELTA_UNUSED_PROMOTION_NOTE,
	formatDiagnostics,
	WARNINGS_AS_ERRORS_PROMOTION_NOTE,
} from "./utils/format-utils.js";
import { isCrossFileBlocker } from "../inline-blocker-fields.js";
import { primaryServerId } from "../lsp/config.js";
import { registerRunnerId } from "./known-runner-ids.js";
import {
	combinePrimaryUnavailableCauses,
	noDiagnosticsStatus,
	PRIMARY_UNAVAILABLE_CAUSE,
	SERVER_TURNED_OFF_BY,
	TOUCH_INCONCLUSIVE_REASON_PHRASE,
	type PrimaryUnavailableCause,
} from "../lsp/diagnostic-binding.js";

// --- Runner Registry ---

export class RunnerRegistry implements RunnerRegistryContract {
	private readonly runners = new Map<string, RunnerDefinition>();

	register(runner: RunnerDefinition): void {
		if (this.runners.has(runner.id)) return;
		this.runners.set(runner.id, runner);
		// The registry is the runner-id identity source (#3968): every id that
		// enters any registry is the set `lsp.servers.<id>.covers` validation
		// projects from (`clients/dispatch/known-runner-ids.ts`, an import
		// leaf so the config loader can ask without importing this graph).
		registerRunnerId(runner.id);
	}

	get(id: string): RunnerDefinition | undefined {
		return this.runners.get(id);
	}

	getForKind(kind: FileKind, filePath?: string): RunnerDefinition[] {
		const matching: RunnerDefinition[] = [];
		const isTest = filePath ? isTestFile(filePath) : false;

		for (const runner of this.runners.values()) {
			if (isTest && runner.skipTestFiles) continue;
			if (runnerAppliesToKind(runner, kind)) {
				matching.push(runner);
			}
		}

		return matching.sort((a, b) => a.priority - b.priority);
	}

	list(): RunnerDefinition[] {
		return Array.from(this.runners.values());
	}

	clear(): void {
		this.runners.clear();
	}
}

function runnerAppliesToKind(
	runner: RunnerDefinition,
	kind: FileKind | undefined,
): boolean {
	// #6711: a file with no kind reaches a group only through `primaryGroupFor`,
	// which plans the `lsp` runner alone.
	if (kind === undefined)
		return runner.appliesTo.length === 0 || runner.id === "lsp";
	return runner.appliesTo.length === 0 || runner.appliesTo.includes(kind);
}

// --- Tool Availability Cache ---

/**
 * Normalize a command name to a FactStore session key.
 * Strips .cmd/.exe/.bat/.com suffixes (case-insensitive) and lowercases,
 * then prefixes with "session.toolCache.".
 */
export function normalizeCacheKey(cmd: string): string {
	const normalized = cmd.replace(/\.(cmd|exe|bat|com)$/i, "").toLowerCase();
	return `session.toolCache.${normalized}`;
}

/** Probe budget for the generic `hasTool` availability check, ms. */
const TOOL_PROBE_TIMEOUT_MS = 5000;

/**
 * One PATH-only checker per command (#5410), keyed like the session fact key
 * it replaces, so `ruff` and `ruff.exe` share one verdict.
 */
const commandCheckers = new Map<
	string,
	ReturnType<typeof createAvailabilityChecker>
>();

/**
 * Is `command` usable on PATH right now? The verdict, its transient cooldown
 * ladder (#1467/#1476), the trust stamp and the decision row are the shared
 * checker's (#5410); this keeps only the PATH-only contract of `hasTool`,
 * whose callers spawn the bare name. A command not on disk is refused without
 * a spawn, and a probe that throws latches nothing: the throw reaches the
 * caller and the next call asks again.
 */
export async function checkToolAvailability(command: string): Promise<boolean> {
	if (!(await isSpawnableCommand(command))) return false;
	const key = normalizeCacheKey(command);
	let checker = commandCheckers.get(key);
	if (!checker) {
		checker = createAvailabilityChecker(command, "", ["--version"], {
			pathOnly: true,
			probeTimeout: TOOL_PROBE_TIMEOUT_MS,
			// A non-zero exit with no typed failure keeps its pre-#1476 meaning:
			// durable, cached for the session.
			unclassifiedFailureOutcome: "missing",
		});
		commandCheckers.set(key, checker);
	}
	return checker.isAvailableAsync();
}

// --- Dispatch Context Factory ---

function readFilePrefix(filePath: string, maxBytes = 4096): string | undefined {
	let fd: number | undefined;
	try {
		fd = fs.openSync(filePath, "r");
		const buffer = Buffer.alloc(maxBytes);
		const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
		return buffer.subarray(0, bytesRead).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore close errors
			}
		}
	}
}

export function createDispatchContext(
	filePath: string,
	cwd: string,
	pi: PiAgentAPI,
	facts: FactStore,
	blockingOnly?: boolean,
	modifiedRanges?: import("./types.js").ModifiedRange[],
	/** Authoritative workspace root; `cwd` may be a nested language root. */
	projectRoot?: string,
	/** Ordered per-file pipeline token, when this is a post-write dispatch. */
	writeIndex?: number,
	/** Runtime telemetry identity, when known (#1448) — threaded to the
	 * worklog append; see DispatchContext.telemetryModel's doc. */
	telemetryModel?: string,
	telemetryProvider?: string,
	/** #3568: the session of a post-write dispatch, for its deferred runners. */
	sessionGeneration?: GenerationHandle,
	/** Stable session identity for deferred runner delivery. */
	sessionId?: string,
	/** Root ownership selected by the shared analysis-root seam. */
	analysisRootMode?: import("../analysis-root.js").AnalysisRootMode,
): DispatchContext {
	const absoluteFilePath = resolveRunnerPath(cwd, filePath);
	const normalizedProjectRoot = normalizeMapKey(
		path.resolve(projectRoot ?? cwd),
	);
	const normalizedCwd = normalizeMapKey(
		resolveLanguageRootForFile(absoluteFilePath, cwd),
	);
	const normalizedFilePath = normalizeMapKey(absoluteFilePath);
	// `resolveRunnerPath` intentionally normalizes map keys, which folds a
	// literal POSIX backslash into a separator. Preserve that one proven
	// classifier distinction while still resolving relative inputs from `cwd`.
	const kindFilePath =
		!isWindowsPath(filePath) && filePath.includes("\\")
			? path.resolve(cwd, filePath)
			: absoluteFilePath;
	const kind = detectFileKind(kindFilePath);
	const contentPrefix = readFilePrefix(normalizedFilePath);
	// One per-edit walk memo shared by the role probe and the evidence probe
	// below: a single file edit pays the ancestor attribute-file stats once.
	const attributeMemo = createGitAttributeWalkMemo();
	const fileRole = detectFileRole(
		normalizedFilePath,
		contentPrefix,
		attributeMemo,
	);
	// Captured once here so the generated short-circuit below can emit a
	// `dispatch_skipped_generated` record carrying the deciding evidence tier
	// and the measured line-shape statistic — without re-reading the file
	// (refs #2346). The content passed is the same 4096-byte prefix already
	// read for role detection, so this classification costs no extra I/O.
	const generatedDetail =
		fileRole === "generated"
			? classifyGeneratedOrArtifactDetailed(
					normalizedFilePath,
					{
						content: contentPrefix,
						includeDeclarations: false,
					},
					attributeMemo,
				)
			: undefined;
	const projectConfig = loadPiLensProjectConfig(normalizedCwd);
	// One resolution from the file's config owner, read by both policy keys,
	// so a nested `.pi-lens.json` governs its own files' rules and denials.
	const policyConfig = resolveDispatchPolicyConfigForFile(
		absoluteFilePath,
		normalizedProjectRoot,
	);
	const rulePolicy = rulePolicyMapFromResolution(
		policyConfig,
		normalizedProjectRoot,
	);
	const disabledRunnerIds = disabledRunnerIdsFor(policyConfig);
	// Same resolution again: the file's `languages.<id>.lint` policy (#195)
	// follows the edited file's config owner like the denial list does.
	const configuredLint = configuredLintFor(policyConfig, absoluteFilePath);

	return {
		filePath: normalizedFilePath,
		projectRoot: normalizedProjectRoot,
		cwd: normalizedCwd,
		kind,
		fileRole,
		analysisRootMode,
		generatedEvidence: generatedDetail?.evidence,
		generatedLineShapeMean: generatedDetail?.lineShapeMean,
		pi,
		autofix: false,
		deltaMode: !pi.getFlag("no-delta"),
		facts,
		projectConfig,
		rulePolicy,
		// Same resolution as `rulePolicy`, so a rule threshold follows the
		// edited file's nearest `.pi-lens.json` field by field (#5292).
		ruleThreshold: (ruleId) =>
			ruleThresholdFromResolution(policyConfig, ruleId),
		...(disabledRunnerIds !== undefined && { disabledRunnerIds }),
		...(configuredLint !== undefined && { configuredLint }),
		blockingOnly,
		modifiedRanges,
		writeIndex,
		sessionGeneration,
		sessionId,
		telemetryModel,
		telemetryProvider,
		toolCwdMemo: {},

		async hasTool(command: string): Promise<boolean> {
			return checkToolAvailability(command);
		},

		log(message: string, level?: ExtensionLogLevel): void {
			// #1333: pi owns the terminal — a runner advisory must never be a raw
			// write. Every DispatchContext.log line lands in extension.log instead.
			logExtension({
				subsystem: "dispatch",
				// exactOptionalPropertyTypes: an omitted level must stay omitted.
				...(level !== undefined && { level }),
				message,
				metadata: { filePath: normalizedFilePath, kind },
			});
		},
	};
}

// --- Delta Mode Logic ---

/**
 * The session fact holding a file's delta baseline (absolute, normalized
 * path; the #2489 note in `dispatchForFile`). The #4483 pre-edit capture reads
 * it to tell a file's first dispatch from a later one.
 */
export function deltaBaselineFactKey(filePath: string): string {
	return `session.baseline.${filePath}`;
}

/**
 * Filter diagnostics to only show NEW issues (delta mode). Each earlier row
 * holds back ONE later row, so a write that adds a row always shows one
 * (#6085: ids repeat or shift within a lane. Clippy's id holds no line, mypy's
 * no column, and `withMessageIds` numbers copies from the top). Rows pair off,
 * the surest evidence first:
 *
 * 0. the same finding on a line with the same text (`copyOf.movedKey`, #6636),
 *    wherever that line is now: a line added above moves a note or a blocker,
 *    and the steps below then name it by its old place. One old row pairs with
 *    a current copy on a line the edit did not write before a written copy
 *    (`pairMovedRows`), so a copy the edit wrote is new;
 * 1. the same message at the same `copyOf.key`, whatever tool reports it: the
 *    dedupe lists a message once, so the baseline names it under one tool and a
 *    later write may report it under another;
 * 2. the same id and message: clippy's one id for two findings would otherwise
 *    hold back the added one and show the one that moved;
 * 3. the same key from a lane the earlier side does not hold there (#4629: a
 *    language server and its CLI word one finding differently). One lane's other
 *    message there is another finding (#5816), and different line text at that
 *    line is another line's finding;
 * 4. the same id on a line with the same text (`copyOf.lineHash`), the
 *    weakest: it may name no place, and the words changed. On other text it is
 *    another finding: a rewrite that renames an unused function leaves a new
 *    unused one at its id (#6636);
 * 5. the same problem under another tool's rule (`copyOf.restates`, #6590), at
 *    the same column first. The earlier row is then not fixed, and the later
 *    one is held back only where `copyOf.takesOver` accepts it.
 *
 * What is left is new after, and fixed before, unless a paired row at its
 * column stated its problem beside it: that problem is still reported.
 */
function filterDelta<
	T extends { id: string; message: string; column?: number | undefined },
>(
	after: T[],
	before: T[],
	copyOf: {
		key: (d: T) => string;
		lane: (d: T) => string;
		restates: (a: T, b: T) => boolean;
		takesOver: (d: T) => boolean;
		movedKey: (d: T) => string | undefined;
		lineHash: (d: T) => number | undefined;
		line: (d: T) => number | undefined;
		written: (d: T) => boolean;
	},
): { new: T[]; fixed: T[] } {
	const unpaired = new Set(before);
	let fresh = after;
	const pair = (
		nameOf: (d: T) => string | undefined,
		mayPair?: (d: T) => boolean,
		accept?: (d: T, seen: T) => boolean,
	) => {
		const named = new Map<string, T[]>();
		for (const d of unpaired) {
			const name = nameOf(d);
			if (name === undefined) continue;
			const rows = named.get(name);
			if (rows) rows.push(d);
			else named.set(name, [d]);
		}
		fresh = fresh.filter((d) => {
			if (mayPair?.(d) === false) return true;
			const rows = named.get(nameOf(d) ?? "");
			if (!rows) return true;
			const index = accept ? rows.findIndex((seen) => accept(d, seen)) : 0;
			if (index < 0) return true;
			const [seen] = rows.splice(index, 1);
			if (seen) unpaired.delete(seen);
			return !seen;
		});
	};
	const moved = pairMovedRows({
		earlier: [...unpaired],
		current: fresh,
		earlierKey: copyOf.movedKey,
		currentKey: copyOf.movedKey,
		lineOf: copyOf.line,
		written: copyOf.written,
	});
	fresh = moved.fresh;
	for (const d of moved.pairedEarlier) unpaired.delete(d);
	const laneAt = (d: T) => JSON.stringify([copyOf.key(d), copyOf.lane(d)]);
	const lanesBefore = new Set(before.map(laneAt));

	pair((d) => JSON.stringify([copyOf.key(d), foldSpace(d.message)]));
	pair((d) => JSON.stringify([d.id, foldSpace(d.message)]));
	pair(
		copyOf.key,
		(d) => !lanesBefore.has(laneAt(d)),
		(d, seen) => {
			const after = copyOf.lineHash(d);
			const before = copyOf.lineHash(seen);
			return after === undefined || before === undefined || after === before;
		},
	);
	pair((d) => JSON.stringify([d.id, copyOf.lineHash(d)]));

	const restated = new Set<T>();
	const sameColumn = (a: T, b: T) => a.column === b.column;
	for (const anyColumn of [false, true]) {
		for (const d of fresh) {
			if (restated.has(d)) continue;
			const earlier = before.find(
				(b) =>
					unpaired.has(b) &&
					(anyColumn || sameColumn(d, b)) &&
					copyOf.restates(d, b),
			);
			if (earlier === undefined) continue;
			unpaired.delete(earlier);
			restated.add(d);
		}
	}

	const stillReported = before.filter((b) => !unpaired.has(b));
	return {
		new: fresh.filter((d) => !restated.has(d) || !copyOf.takesOver(d)),
		fixed: [...unpaired].filter(
			(b) =>
				!stillReported.some((s) => sameColumn(s, b) && copyOf.restates(s, b)),
		),
	};
}

function toolPriority(tool: string, defectClass: string): number {
	return getToolProfile(tool, defectClass).dedupPriority;
}

/** Which of two copies of one finding stands: severity, then tool priority. */
function copyScore(d: Diagnostic): number {
	const defectClass = d.defectClass ?? classifyDiagnostic(d);
	return semanticRank(d.semantic) * 100 + toolPriority(d.tool, defectClass);
}

/**
 * One copy per finding across lanes: `standingFindings`
 * (clients/finding-identity.ts, #6085), the rule `lens_diagnostics` applies to
 * its own merge too, ranked here by `copyScore`. The delta reads the same
 * `crossLaneKey`, so a lane that goes silent does not make the other lane's
 * copy a new finding.
 */
function dedupeOverlappingDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
	return standingFindings(diagnostics, (d) => d, copyScore).map((d) => ({
		...d,
		defectClass: d.defectClass ?? classifyDiagnostic(d),
	}));
}

/** #5416: a class member the class's blocking tier raises (`withClassSeverity`). */
function blocksAsClassMember(d: Diagnostic): boolean {
	return d.semantic !== "blocking" && withClassSeverity(d) !== d;
}

/**
 * #5416: one verdict and one copy per cross-tool finding class at a place.
 * It runs on what the per-copy filters, the delta and the pre-edit seed left,
 * so each of them read every tool's copy apart. A class the seed held a copy
 * of keeps its other copies as their tools rated them: the finding is listed
 * as pre-existing, and the seed's scope stays linters only. Every other
 * member is raised to the class tier, then the copy the overlap dedupe would
 * prefer stands. It only raises or collapses survivors, so it never lowers a
 * verdict.
 */
function mergeFindingClasses(
	visible: Diagnostic[],
	held: readonly Diagnostic[],
): Diagnostic[] {
	const heldKeys = new Set(held.map(findingClassKey));
	const slotByKey = new Map<string, number>();
	const merged: Diagnostic[] = [];
	for (const d of visible) {
		const key = findingClassKey(d);
		if (key === undefined || heldKeys.has(key)) {
			merged.push(d);
			continue;
		}
		const raised = withClassSeverity(d);
		const slot = slotByKey.get(key);
		if (slot === undefined) {
			slotByKey.set(key, merged.push(raised) - 1);
		} else if (copyScore(raised) > copyScore(merged[slot] as Diagnostic)) {
			merged[slot] = raised;
		}
	}
	return merged;
}

/** Lowest first. */
const SEVERITY_ORDER: readonly Diagnostic["severity"][] = [
	"hint",
	"info",
	"warning",
	"error",
];

/**
 * One row for one problem that two tools report on a line (#131, #6590):
 * `restatesFinding` says which pairs are one. Of a language server's finding
 * and a lint finding, the higher severity stands (a class member counts at its
 * class tier), the server's on a tie; a blocking or error finding is never
 * dropped for its equal. hadolint's copy stands for `trivy config`'s only at
 * the same tier or higher. It runs after the policy and disposition filters,
 * so a finding the user silenced stands for nothing. Exported for tests.
 */
export function suppressRestatedFindings(
	diagnostics: Diagnostic[],
): Diagnostic[] {
	const standing = diagnostics.filter(
		(d) => d.tool === "lsp" || d.tool === "hadolint",
	);
	if (standing.length === 0) return diagnostics;
	const dropped = new Set<Diagnostic>();
	for (const d of diagnostics) {
		const other = standing.find((s) => restatesFinding(s, d));
		if (other === undefined) continue;
		if (d.tool === "trivy-config") {
			if (semanticRank(other.semantic) >= semanticRank(d.semantic))
				dropped.add(d);
		} else if (
			SEVERITY_ORDER.indexOf(withClassSeverity(d).severity) >
			SEVERITY_ORDER.indexOf(other.severity)
		) {
			dropped.add(other);
		} else if (d.semantic !== "blocking" && d.severity !== "error") {
			dropped.add(d);
		}
	}
	return diagnostics.filter((d) => !dropped.has(d));
}

function isUnusedValueDiagnostic(d: Diagnostic): boolean {
	const raw = `${d.id ?? ""} ${d.rule ?? ""} ${d.message ?? ""}`.toLowerCase();
	if (raw.includes("no-unused")) return true;
	if (/\b(6133|6192|6196)\b/.test(raw)) return true;

	const rule = String(d.rule ?? "").toLowerCase();
	if (rule.includes("unused")) return true;

	const message = d.message.toLowerCase();
	return (
		message.includes("is declared but its value is never read") ||
		message.includes("is assigned a value but never used") ||
		message.includes("declared but never used") ||
		message.includes("unused")
	);
}

/**
 * Which warnings `--lens-warnings-as-errors` (`warningsAsErrors.enabled`)
 * raises: a `warning`-severity finding in the advisory tier. Info and hint
 * findings stay advisory, and a `silent` or `fixed` one is no advisory at all.
 * A runner fault is a warning too (`faultResult`), but the seam below never
 * raises a fault, so a broken tool never blocks. The pre-edit capture seeds
 * the same warnings (`capturePreEditLinterFindings`).
 */
export function isPromotableWarning(d: Diagnostic): boolean {
	return d.severity === "warning" && d.semantic === "warning";
}

/**
 * The lines on which this dispatch raises a new warning to a blocker under
 * `--lens-warnings-as-errors`, or undefined when the write named no lines. A
 * write that names no lines (an opaque bash write, an observed replay) leaves
 * which lines the agent wrote unknown, and an unknown range claims none
 * (AGENTS.md shape 65): spreading it to the whole file would block on
 * warnings the agent never wrote. A `write` names the whole file, so every
 * warning in a file it wrote is in scope.
 */
function editedLineWarningScope(
	ctx: DispatchContext,
): ((d: Diagnostic) => boolean) | undefined {
	const ranges = ctx.modifiedRanges;
	if (!ranges || ranges.length === 0) return undefined;
	const root = ctx.projectRoot ?? ctx.cwd;
	// A finding that cites another file numbers that file's lines, which this
	// write's ranges do not describe.
	return (d) =>
		d.line !== undefined &&
		!isCrossFileBlocker(d, ctx.filePath, root) &&
		spanOverlapsModifiedRanges(d.line, d.line, ranges);
}

/**
 * The one promotion seam: it raises a finding the agent's edit introduced to
 * `blocking` and stamps why (`promotionNote`), so the STOP block, the
 * inline-blocker record, the commit gate and the widget's `isBlocking` all
 * read one verdict. `unused` raises a new unused value (#3218), which only the
 * delta does; `warnings` raises a warning it admits, which only
 * `--lens-warnings-as-errors` supplies. It never lowers a verdict, and the
 * widget's disposition and staleness checks still outrank what it raised.
 */
function promoteDeltaFindingsToBlockers(
	diagnostics: Diagnostic[],
	scope: {
		unused: boolean;
		warnings?: ((d: Diagnostic) => boolean) | undefined;
	},
): Diagnostic[] {
	return diagnostics.map((d) => {
		// #4130: a runner fault is never a finding about the code, so it never
		// becomes a blocker, whatever its message says (`faultResult`).
		if (d.runnerFault === true) return d;
		if (d.semantic === "blocking" || d.severity === "error") return d;
		if (scope.unused && isUnusedValueDiagnostic(d)) {
			return {
				...d,
				severity: "error",
				semantic: "blocking",
				promotionNote: DELTA_UNUSED_PROMOTION_NOTE,
				fixSuggestion:
					d.fixSuggestion ??
					"Remove the unused declaration or rename with '_' prefix if intentionally unused.",
			};
		}
		if (scope.warnings && isPromotableWarning(d) && scope.warnings(d)) {
			return {
				...d,
				severity: "error",
				semantic: "blocking",
				promotionNote: WARNINGS_AS_ERRORS_PROMOTION_NOTE,
			};
		}
		return d;
	});
}

// --- Latency Logger ---

/**
 * Optional per-runner result sink. Fires once for each runner that actually
 * executes (immediately after its `run()` returns), with the exact
 * `RunnerResult` — including `failureKind`/`failureMessage` that the merged
 * `DispatchResult` discards. Runners that are filtered out, `when`-skipped,
 * skipped for being a test file, or not registered do not fire it. Lets the
 * live tool-smoke harness (#209) assert each tool spawned and exited cleanly
 * without duplicating dispatch's selection/gating logic.
 */
export type RunnerResultSink = (runnerId: string, result: RunnerResult) => void;

export interface RunnerLatency {
	runnerId: string;
	startTime: number;
	endTime: number;
	durationMs: number;
	status:
		| "succeeded"
		| "failed"
		| "deferred"
		| "skipped"
		| "when_skipped"
		| "test_file_skipped"
		| "pending";
	diagnosticCount: number;
	semantic: string;
	/** The runner's own `failureKind`, when it set one (#3781). */
	failureKind?: string;
	/** #5285 r3: the run read part of the file (`RunnerResult.inconclusive`). */
	inconclusive?: true;
	skipReason?: RunnerSkipReason;
	primaryNoDiagnostics?: true;
	inconclusiveReason?: import("../lsp/diagnostic-binding.js").TouchInconclusiveReason;
	/** WHO supplied the `covered-by-primary` claim (#3968 F2). */
	claimSource?: RunnerClaimSource;
	unconfirmedServerIds?: readonly string[];
	deferredServerIds?: readonly string[];
	/** #5812 r5: the runner's own `answeredServerIds`. */
	answeredServerIds?: readonly string[];
	/** #4403: the runner's own `primaryUnavailableCause`. */
	primaryUnavailableCause?: PrimaryUnavailableCause;
	/** #4403: the runner's own `disabledPrimaryServerIds`. */
	disabledPrimaryServerIds?: readonly string[];
	/** #4638 r3 (N2): the runner's own `withheldNotice`, rendered inline. */
	withheldNotice?: string;
	/** #6733: the runner's own `spawnTimedOut`. */
	spawnTimedOut?: true;
	/** #6735: the tool refused its config; the coverage notice names it. */
	rejectedConfig?: RejectedConfig;
}

export interface DispatchLatencyReport {
	filePath: string;
	fileKind: string | undefined;
	overallStartMs: number;
	overallEndMs: number;
	totalDurationMs: number;
	runners: RunnerLatency[];
	stoppedEarly: boolean;
	totalDiagnostics: number;
	blockers: number;
	warnings: number;
}

type CoverageNotice = Pick<DispatchResult, "verdict" | "coverage"> & {
	notice?: Diagnostic;
	/** Set when the answer is about scanners; it names no refused primary check. */
	scanners?: UnansweredScanners;
};

/** How a coverage message names a file: its kind, else its extension. */
function coverageLabel(ctx: DispatchContext): string {
	return (
		ctx.kind ??
		(path.extname(ctx.filePath).toLowerCase() || path.basename(ctx.filePath))
	);
}

/**
 * What a coverage once-only key identifies a file by (#6711 F2). The label
 * alone can equal a kind id: a kindless file named `json` (a user server
 * claims that basename) is labelled `json`, as `a.json`'s kind is. A kindless
 * file's identity therefore carries a `file:` prefix no kind id has. Every
 * once-only key of a coverage notice goes through this helper; the label stays
 * the display text.
 */
function coverageIdentity(ctx: DispatchContext): string {
	return ctx.kind ?? `file:${coverageLabel(ctx)}`;
}

/**
 * Build the synthetic coverage notice for this dispatch, or `undefined` when
 * the runners covered the file. #4403: with it, the verdict, `unchecked`
 * whenever the primary group gave no usable result for the file even when the
 * latch withholds the notice, so the caller never renders that write clean.
 * #5258: the verdict is REQUIRED on every return, built `checked` only from
 * the rows of runners that completed (`checkedVerdict`).
 *
 * `dedupe` is the push/pull axis, always supplied by the sole caller
 * (`dispatchForFile`). `true` is the pi push surface, where the session-scoped
 * `coverageNoticeSeen` latch keeps a per-edit notice from repeating on every
 * keystroke. A pull surface (`pilens_analyze`) passes `false`: each call is an
 * independent question, so the notice must come back every time, and the latch
 * is left untouched so a later push still gets its once-per-session notice
 * (refs #3791).
 */
function primaryCoverageNotice(
	ctx: DispatchContext,
	runnerLatencies: RunnerLatency[],
	dedupe: boolean,
	refusedKey: string,
): CoverageNotice {
	const lspEnabled = !ctx.pi.getFlag("no-lsp");
	const primary = primaryGroupFor(ctx.filePath, ctx.kind, lspEnabled);
	if (!ctx.kind && !primary)
		return { verdict: unchecked(NO_ANALYZER_REASON, { inapplicable: true }) };
	// #6368 round 2 (C1): coverage dedupe is per dispatch session. A stable
	// session id keeps a concurrent secondary's first explanation its own, while
	// a dispatch without one keeps the process bucket it always had.
	// A refused check is part of the cause, so a new set of them is told once.
	const sessionKey = `${ctx.sessionId ?? ""}\0${refusedKey}`;
	if (!primary || primary.runnerIds.length === 0)
		return {
			verdict: unchecked(noPrimaryCheckerReason(lspEnabled)),
			coverage: "unconfigured",
		};

	const relevant = runnerLatencies.filter((r) =>
		primary.runnerIds.includes(r.runnerId),
	);
	// #5258: the kind has a primary group and no row of it exists, so no
	// primary runner ran for these bytes. This used to return `{}`, which the
	// all-clear line read as clean.
	if (relevant.length === 0)
		return {
			verdict: unchecked("no primary runner ran for this file"),
		};

	// #1867 catalog shape 4: this is correlation, not classification. The LSP
	// touch already decided which scanner publications were absent for these
	// bytes; the runner and latency assembly only preserve that exact set.
	// #6175: the file's language server declares it reports no diagnostics. The
	// fact is about the primary only; an auxiliary that answered is named beside
	// it, and an unconfirmed/deferred auxiliary stays the ordinary partial gap.
	// The primary's own id rides in unconfirmedServerIds (master's timed-out
	// shape), so the wording filters it out of the scanner gap.
	const rawUnconfirmedServerIds = [
		...new Set(relevant.flatMap((r) => r.unconfirmedServerIds ?? [])),
	];
	const noDiag = relevant.every((r) => r.runnerId === "lsp")
		? noDiagnosticsStatus({
				primaryNoDiagnostics: relevant.some(
					(r) => r.primaryNoDiagnostics === true,
				),
				answeredServerIds: relevant.flatMap((r) => r.answeredServerIds ?? []),
				unconfirmedServerIds: rawUnconfirmedServerIds,
				deferredServerIds: relevant.flatMap((r) => r.deferredServerIds ?? []),
			})
		: undefined;
	const noDiagPrimaryId = noDiag ? primaryServerId(ctx.filePath) : undefined;
	const noDiagAnswered = noDiag ? [...new Set(noDiag.answeredServerIds)] : [];
	const noDiagAttribution = noDiag
		? `no server checks this file (the server reports no diagnostics)${
				noDiagAnswered.length > 0
					? `; ${noDiagAnswered.join(", ")} answered`
					: ""
			}`
		: "";
	const unconfirmedServerIds = noDiag
		? rawUnconfirmedServerIds.filter((id) => id !== noDiagPrimaryId)
		: rawUnconfirmedServerIds;
	const noDiagAuxUnconfirmed = unconfirmedServerIds;
	const noDiagAuxDeferred = noDiag
		? noDiag.deferredServerIds.filter((id) => id !== noDiagPrimaryId)
		: [];
	const inconclusiveDetails = noDiag
		? []
		: [
				...new Set(
					relevant.flatMap((r) => {
						if (
							r.inconclusiveReason === undefined ||
							r.inconclusiveReason === "primary-unavailable"
						)
							return [];
						const ids = r.unconfirmedServerIds ?? [];
						const subject = ids.length > 0 ? `${ids.join(", ")}: ` : "";
						const cause =
							TOUCH_INCONCLUSIVE_REASON_PHRASE[r.inconclusiveReason];
						return [`${subject}${cause}`];
					}),
				),
			];
	if (unconfirmedServerIds.length > 0) {
		const deferredIds = new Set(
			relevant
				.flatMap((r) => r.deferredServerIds ?? [])
				.filter((id) => id !== noDiagPrimaryId),
		);
		const markerFor = (ids: readonly string[]) => {
			const shown = ids.slice(0, 4);
			const remainder = ids.length - shown.length;
			return `${shown.join(", ")}${remainder > 0 ? ` +${remainder}` : ""}`;
		};
		const deferredServerIds = unconfirmedServerIds.filter((id) =>
			deferredIds.has(id),
		);
		const silentServerIds = unconfirmedServerIds.filter(
			(id) => !deferredIds.has(id),
		);
		// The marker describes this exact scanner set. A scanner can recover
		// while another goes dark on the same file, so the set belongs in the
		// session dedupe identity rather than only kind and path.
		// #2016: these are SCANNER IDS, not filesystem paths. `normalizeMapKey`
		// would realpath each one; on Windows that fails, falls through to
		// `resolveNonExisting`, and resolves the id against the CURRENT process
		// cwd, so the dedupe key differed by platform and by cwd (the #2219
		// non-path-sentinel class). The cheap syntactic fold is what this
		// session-scoped dedupe key actually needs. Code-unit comparator: the
		// sorted set is a KEY, so ordering must be deterministic across locales
		// — localeCompare is not.
		const dedupeSet = (ids: readonly string[]) =>
			[...new Set(ids)]
				.map(normalizeEphemeralMapKey)
				.sort((a, b) => Number(a > b) - Number(a < b))
				.join(",");
		// #2810 round 4: the PARTITION is part of the identity, not just the
		// scanner set. The same scanner can be silent on one edit and marked for
		// late delivery on the next; keying on the unconfirmed set alone showed
		// the session whichever message came first and suppressed the other, so a
		// scanner that recovered a delivery path (or lost one) kept the stale
		// wording for the rest of the session.
		// #6145: the long scanner-partial notice is keyed by kind and CAUSE (the
		// silent/deferred server sets and the touch's inconclusive reason), not
		// by file. Each cause is explained once per session; later files of the
		// same cause carry only the short per-edit verdict below.
		const inconclusiveKey = [...new Set(inconclusiveDetails)]
			.sort((a, b) => Number(a > b) - Number(a < b))
			.join("; ");
		const onceKey = `${sessionKey}${coverageIdentity(ctx)}:partial:${dedupeSet(silentServerIds)}|${dedupeSet(deferredServerIds)}|${inconclusiveKey}`;
		// #5008 review r2 (F1): the latch suppresses the NOTICE, never the CLAIM.
		// This block is one of the rule's "found no full coverage" answers, so it
		// carries the unchecked verdict on BOTH returns exactly as the no-coverage
		// paths below do. Without it, write 2..N on the same file with the same
		// silent scanner hit the dedupe key and `buildAllClearOutput` rendered
		// `\u2713 <lang> clean` — the reporter's 133-write session claimed a clean
		// security lane on every edit after the first. On the notice return the
		// verdict is redundant TODAY (the notice is output, so the all-clear line is
		// unreachable there) and it is spelled anyway, so the rule's answer never
		// depends on which write paid the latch.
		const statusParts: string[] = [];
		if (deferredServerIds.length > 0)
			statusParts.push(`${markerFor(deferredServerIds)} deferred`);
		if (silentServerIds.length > 0)
			statusParts.push(`${markerFor(silentServerIds)} silent`);
		const verdict = unchecked(
			`${statusParts.join(", ")} (diagnostics are incomplete)${
				noDiag ? `; ${noDiagAttribution}` : ""
			}`,
		);
		if (dedupe) {
			if (coverageNoticeSeen.has(onceKey))
				return { verdict, scanners: { silentServerIds } };
			coverageNoticeSeen.add(onceKey);
		}
		const coverageParts: string[] = [];
		if (deferredServerIds.length > 0) {
			coverageParts.push(
				`coverage: ${markerFor(deferredServerIds)} deferred — diagnostics are incomplete; findings arrive at turn end if the scan lands.`,
			);
		}
		if (silentServerIds.length > 0) {
			coverageParts.push(
				`coverage: ${markerFor(silentServerIds)} silent — diagnostics are incomplete (not a clean result).`,
			);
		}
		if (inconclusiveDetails.length > 0) {
			coverageParts.push(`cause: ${inconclusiveDetails.join("; ")}.`);
		}
		if (noDiag) {
			coverageParts.push(`primary: ${noDiagAttribution}.`);
		}
		return {
			notice: {
				id: `coverage-partial:${coverageLabel(ctx)}:${path.basename(ctx.filePath)}`,
				message: coverageParts.join("\n"),
				filePath: ctx.filePath,
				severity: "warning",
				semantic: "warning",
				tool: "pi-lens",
			},
			verdict,
			scanners: { silentServerIds },
		};
	}

	// A runner covers the file when it reached a verdict about these bytes:
	// `succeeded`, or `failed` whose own findings failed the check
	// (`failureKind: "blocking_diagnostics"`). A timed-out or spawn-failed
	// primary produced no usable result and must not suppress the notice
	// (#3867). `hasUsableResult` owns that rule in dispatch/types.ts.
	// #4734 r3: the one return where a language server checked these bytes, so
	// the only one whose verdict can hold `lsp`. A CLI primary (pyright under
	// --no-lsp) or a fallback linter is coverage, not an answer from a language
	// server.
	const primaryChecked = checkedVerdict("primary", relevant);
	if (primaryChecked) return { verdict: primaryChecked, coverage: "primary" };

	// A primary still in flight (collect-later) may deliver findings at turn
	// end, so it withholds the notice. A skipped or broken primary produced
	// nothing for these bytes, so it falls through to the fallback check.
	const primaryStillInFlight = relevant.some(
		(r) => r.status === "pending" || r.status === "deferred",
	);
	// #5258: nothing of the primary group has completed yet, so the line says
	// so; the commit gate still counts the file covered (`coverage`).
	if (primaryStillInFlight) {
		// #5258 r2: a slow primary reads the same on every write until its answer
		// lands, so the line prints once per file per session (push surface only).
		// The key is never deleted: a file that is slow again later stays quiet.
		const inFlightKey = `${sessionKey}in-flight:${coverageIdentity(ctx)}:${ctx.filePath}`;
		const repeat = dedupe && coverageNoticeSeen.has(inFlightKey);
		if (dedupe) coverageNoticeSeen.add(inFlightKey);
		return {
			verdict: unchecked(IN_FLIGHT_REASON, repeat ? { repeat: true } : {}),
			coverage: "in_flight",
		};
	}

	const plan = ctx.kind ? getToolPlan(ctx.kind) : undefined;
	const fallbackRunnerIds = new Set(
		(plan?.groups ?? [])
			.filter(
				(group) =>
					!group.runnerIds.every((runnerId) =>
						primary.runnerIds.includes(runnerId),
					),
			)
			.flatMap((group) => group.runnerIds)
			.filter((runnerId) => !primary.runnerIds.includes(runnerId)),
	);

	// Structural-only runners (tree-sitter, ast-grep) are not substitutes
	// for real linters — don't suppress the notice if only they ran.
	const STRUCTURAL_RUNNERS = new Set([
		"tree-sitter",
		"ast-grep-napi",
		"spellcheck",
		"fact-rules",
		"opengrep",
	]);

	// These fallback runners provide type coverage when the primary group is
	// unavailable. Keep this explicit until runner metadata owns this capability.
	const TYPE_CAPABLE_FALLBACK_RUNNERS = new Set(["mypy", "phpstan"]);
	const fallbackChecked = checkedVerdict(
		"fallback",
		runnerLatencies.filter(
			(r) =>
				fallbackRunnerIds.has(r.runnerId) &&
				!STRUCTURAL_RUNNERS.has(r.runnerId) &&
				(!plan?.capabilities.includes("types") ||
					TYPE_CAPABLE_FALLBACK_RUNNERS.has(r.runnerId)),
		),
	);
	if (fallbackChecked)
		return { verdict: fallbackChecked, coverage: "fallback" };

	// #5238 F1: the primary group is the language server alone, and it stated it
	// has nothing to check for this file (no server's matcher selects it, see
	// the lsp runner). No tool is missing and none failed, so the "unavailable"
	// notice does not apply. The file is still unchecked, so it carries an
	// unchecked verdict (#5238 N1): the all-clear line reads "not analyzed",
	// never "clean". Keyed on the lsp runner, not on the bare reason:
	// `no-files-matched` also states "a config ignored this file" (oxlint), which
	// IS an unchecked file. A denial (`disabled-by-config`) or any other skip
	// reason falls through to the notices below.
	if (
		relevant.every(
			(r) => r.runnerId === "lsp" && r.skipReason === "no-files-matched",
		)
	)
		return {
			verdict: unchecked(`not analyzed (${NO_SERVER_REASON})`),
		};
	if (
		noDiag &&
		noDiagAuxUnconfirmed.length === 0 &&
		noDiagAuxDeferred.length === 0
	) {
		return {
			verdict: unchecked(
				noDiagAnswered.length > 0
					? `not analyzed (no server checks this file); ${noDiagAnswered.join(", ")} answered`
					: "not analyzed (no server checks this file)",
			),
		};
	}

	// #6733: the user's own ignore settings excluded the file from every primary
	// that ran; the status line says so and there is no message to send.
	if (
		relevant.every(
			(r) => r.runnerId !== "lsp" && r.skipReason === "no-files-matched",
		)
	)
		return {
			verdict: unchecked(
				`not checked (${[...new Set(relevant.map((r) => `${r.runnerId}: ${SKIP_REASON_PHRASE["no-files-matched"]}`))].join("; ")})`,
			),
		};

	// #4403: no primary checked this file. When the runner knows why, the
	// status line says it; otherwise it says what the notice says.
	const cause = combinePrimaryUnavailableCauses(
		relevant.flatMap((r) => r.primaryUnavailableCause ?? []),
	);
	// `dispatch.disabledRunners` denials are skipped by the dispatch loop with
	// a stated reason; they name their own key, not the LSP's.
	const deniedRunnerIds = relevant
		.filter((r) => r.skipReason === DISABLED_BY_CONFIG_SKIP_REASON)
		.map((r) => r.runnerId);
	const deniedNote = `${deniedRunnerIds.join(", ")} disabled in config by dispatch.disabledRunners`;
	// A row that is not a tool failure: one the operator switched off (a runner
	// denial, or a primary LSP `lsp.disabledServers` turned off, with or without
	// its fallback), or one that skipped with a stated not-applicable reason
	// (nothing for it to check). The config-only wording holds only when every
	// row is one; any other row is a tool that is missing, timed out, or failed
	// (a skip that states no listed reason included), and the notice must still
	// say so rather than let the denial hide it.
	const onlySwitchedOff = relevant.every(
		(r) =>
			r.skipReason === DISABLED_BY_CONFIG_SKIP_REASON ||
			isNotApplicableSkipReason(r.skipReason) ||
			r.primaryUnavailableCause === "disabled" ||
			r.primaryUnavailableCause === "disabledFallback",
	);
	// #5258: the cause each primary runner stated when it skipped. A file whose
	// every primary row states one reads "not checked (<runner>: <cause>)"; a
	// mix with a bare skip, a timeout or a failure keeps the generic sentence
	// and adds the stated causes beside it.
	const statedRows = relevant.filter(
		(r) => r.status === "skipped" && r.skipReason !== undefined,
	);
	// One cause per runner and reason: a runner in two of the kind's groups
	// (rubocop is ruby's primary and its fallback) skips once per group.
	const causesOf = (rows: typeof relevant): string[] => [
		...new Set(
			rows.map(
				(r) =>
					`${r.runnerId}: ${SKIP_REASON_PHRASE[r.skipReason as RunnerSkipReason]}`,
			),
		),
	];
	const statedCauses = causesOf(statedRows);
	// The status line says the trust reason once, then the names.
	const lineCauses = (rows: typeof relevant): string[] => {
		const refused = rows.filter((r) => r.skipReason === "trust-refused");
		const names = [...new Set(refused.map((r) => r.runnerId))];
		if (names.length < 2) return causesOf(rows);
		return [
			...causesOf(rows.filter((r) => r.skipReason !== "trust-refused")),
			`not run for trust: ${names.join(", ")}`,
		];
	};
	const everyRowStated = statedRows.length === relevant.length;
	// Beside a bare skip the notice adds only the causes that explain the gap: a
	// runner that had nothing to check (an opt-in left off, no config) is not
	// why the file went unchecked, and listing it grew every edit's status line.
	const unexplainedCauses = causesOf(
		statedRows.filter((r) => !isNotApplicableSkipReason(r.skipReason)),
	);
	const carriedInconclusiveReason =
		inconclusiveDetails.length > 0 ? `; ${inconclusiveDetails.join("; ")}` : "";
	const unavailableReason = cause
		? `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE[cause]})${deniedRunnerIds.length > 0 ? `; ${deniedNote}` : ""}`
		: deniedRunnerIds.length > 0
			? onlySwitchedOff
				? `not checked (${deniedNote})`
				: `not fully checked (a language tool is missing, timed out, or failed to run; ${deniedNote})`
			: everyRowStated
				? `not checked (${lineCauses(statedRows).join("; ")})`
				: `not fully checked (a language tool is missing, timed out, or failed to run${unexplainedCauses.length > 0 ? `; ${lineCauses(statedRows.filter((r) => !isNotApplicableSkipReason(r.skipReason))).join("; ")}` : ""}${carriedInconclusiveReason})`;

	const verdict = unchecked(unavailableReason);
	// #5469: no checker answered this adopted edit; keep its unanswered status
	// visible on every edit instead of hiding it behind a deduplicated notice.
	if (ctx.analysisRootMode === "adopted") {
		return { verdict: unchecked(`not analyzed (${unavailableReason})`) };
	}

	if (
		onlySwitchedOff &&
		(cause === "disabled" ||
			cause === "disabledFallback" ||
			(cause === undefined && deniedRunnerIds.length > 0))
	) {
		// #4403: the operator turned the primary off on purpose. That is not a
		// tool that is missing or failed, and it holds for every file the
		// server serves, so it gets one note per server per session, then the
		// status line alone. Round 4 (N1): the same when the primary's
		// `fallbackFor` alternate stands in and does not answer either.
		const disabledIds = [
			...new Set(relevant.flatMap((r) => r.disabledPrimaryServerIds ?? [])),
		].sort((a, b) => Number(a > b) - Number(a < b));
		const onceKeys = [
			...disabledIds.map((id) => `${sessionKey}disabled-primary:${id}`),
			...deniedRunnerIds.map((id) => `${sessionKey}disabled-runner:${id}`),
		];
		if (dedupe) {
			if (onceKeys.every((key) => coverageNoticeSeen.has(key)))
				return { verdict };
			for (const key of onceKeys) coverageNoticeSeen.add(key);
		}
		return {
			notice: {
				id: `coverage-disabled:${coverageLabel(ctx)}:${[...disabledIds, ...deniedRunnerIds].join(",")}`,
				message:
					disabledIds.length === 0
						? `Pi-lens ${coverageLabel(ctx)} analysis unconfirmed — Runner (${deniedRunnerIds.join(", ")}) is disabled in config by dispatch.disabledRunners, so no runner checks these files this session (not a clean result).`
						: deniedRunnerIds.length > 0
							? `Pi-lens ${coverageLabel(ctx)} analysis unconfirmed — Primary LSP (${disabledIds.join(", ")}) is ${SERVER_TURNED_OFF_BY} and runner (${deniedRunnerIds.join(", ")}) by dispatch.disabledRunners, so nothing checks these files this session (not a clean result).`
							: cause === "disabled"
								? `Pi-lens ${coverageLabel(ctx)} analysis unconfirmed — Primary LSP (${disabledIds.join(", ")}) is ${SERVER_TURNED_OFF_BY}, so no language server checks these files this session (not a clean result).`
								: `Pi-lens ${coverageLabel(ctx)} analysis unconfirmed — Primary LSP (${disabledIds.join(", ")}) is ${SERVER_TURNED_OFF_BY}, and its fallback did not answer, so no language server checked these files (not a clean result).`,
				filePath: ctx.filePath,
				severity: "warning",
				semantic: "warning",
				tool: "pi-lens",
			},
			verdict,
		};
	}

	// #6145: the long unavailable notice is keyed by kind and CAUSE (each
	// primary runner's id, status and stated reason, the primary cause and the
	// denied runner ids), not by file. A missing tool explains itself once per
	// session; a changed cause (another runner, another reason) is a new row.
	const causeKey = [
		cause ?? "",
		...relevant
			.map((r) =>
				[
					r.runnerId,
					r.status,
					r.skipReason ?? "",
					r.failureKind ?? "",
					r.primaryUnavailableCause ?? "",
					r.inconclusiveReason ?? "",
				].join(":"),
			)
			.sort((a, b) => Number(a > b) - Number(a < b)),
		...[...new Set(deniedRunnerIds)].sort(
			(a, b) => Number(a > b) - Number(a < b),
		),
	].join("|");
	const onceKey = `${sessionKey}${coverageIdentity(ctx)}:unavailable:${causeKey}`;
	if (dedupe) {
		if (coverageNoticeSeen.has(onceKey)) return { verdict };
		coverageNoticeSeen.add(onceKey);
	}

	return {
		notice: {
			id: `coverage-unavailable:${coverageLabel(ctx)}:${path.basename(ctx.filePath)}`,
			message:
				everyRowStated && deniedRunnerIds.length === 0
					? `Pi-lens ${coverageLabel(ctx)} analysis unavailable — ${statedCauses.join("; ")}, so this file was not checked (not a clean result).`
					: `Pi-lens ${coverageLabel(ctx)} analysis unavailable — a language tool is missing, timed out, or failed to run, or the LSP server isn't ready yet, so this file was not fully checked (not a clean result).${unexplainedCauses.length > 0 ? ` Stated: ${unexplainedCauses.join("; ")}.` : ""}${inconclusiveDetails.length > 0 ? ` Stated: ${inconclusiveDetails.join("; ")}.` : ""}${deniedRunnerIds.length > 0 ? ` Runner (${deniedRunnerIds.join(", ")}) is also disabled in config by dispatch.disabledRunners.` : ""}`,
			filePath: ctx.filePath,
			severity: "warning",
			semantic: "warning",
			tool: "pi-lens",
		},
		verdict,
	};
}

/**
 * The one wording and once-per-session latch for a refused config (#6735),
 * for an inline run and for a collect-later answer at turn end.
 */
function rejectedConfigNotice(
	sessionId: string | undefined,
	runnerId: string,
	status: string,
	rejected: RejectedConfig,
): RejectedConfigNotice {
	const key = `${sessionId ?? ""}\0config:${runnerId}:${rejected.key}`;
	const effect =
		status === "skipped"
			? "It did not check this file (not a clean result)."
			: "It ran on its default settings.";
	return {
		key,
		line: `${runnerId} rejected ${rejected.file ?? "its config"}: "${rejected.detail}". ${effect}`,
		said: () => coverageNoticeSeen.has(key),
	};
}

/** #6735: a deferred answer carries its notice to turn end. */
function withRejectedNotice(
	ctx: DispatchContext,
	runnerId: string,
	answer: RunnerResult,
): RunnerResult {
	if (!answer.rejectedConfig) return answer;
	return {
		...answer,
		rejectedNotice: rejectedConfigNotice(
			ctx.sessionId,
			runnerId,
			answer.status,
			answer.rejectedConfig,
		),
	};
}

/** The skips said to the agent whichever other checker answered. */
const UNSAID_SKIP_REASONS = [
	"not-compiled",
	"not-tried",
	"runtime-missing",
] as const;

/**
 * #6733: a linter that did not check the file for a reason only the agent can
 * act on, whichever other checker answered. A timed-out or paused linter is
 * said once per session and linter; a file no target compiles, or a linter with
 * no time left, once per file, and a linter whose runtime is missing once per
 * session. Any of them leaves the file unconfirmed on every write.
 */
function buildCoverageNotice(
	ctx: DispatchContext,
	runnerLatencies: RunnerLatency[],
	dedupe: boolean,
): CoverageNotice {
	const result = buildRefusedCoverageNotice(ctx, runnerLatencies, dedupe);
	const unsaid: string[] = [];
	const unanswered: string[] = [];
	for (const row of runnerLatencies) {
		const timedOut =
			row.spawnTimedOut || row.skipReason === "paused-after-timeout";
		const reason = timedOut
			? "paused-after-timeout"
			: UNSAID_SKIP_REASONS.find((r) => r === row.skipReason);
		if (!reason) continue;
		const stated = `${row.runnerId}: ${SKIP_REASON_PHRASE[reason]}`;
		unanswered.push(stated);
		// Its own notice already says the retry is pending, not that it is paused.
		if (row.withheldNotice === `${row.runnerId}: ${RETRY_PENDING_NOTE}`)
			continue;
		const perRunner = timedOut || reason === "runtime-missing";
		const key = `${ctx.sessionId ?? ""}\0${reason}:${perRunner ? row.runnerId : ctx.filePath}`;
		if (dedupe && coverageNoticeSeen.has(key)) continue;
		if (dedupe) coverageNoticeSeen.add(key);
		// The primary notice may already state it for this runner.
		if (!result.notice?.message.includes(stated)) unsaid.push(stated);
	}
	const lines =
		unsaid.length > 0
			? [
					`${unsaid.join("; ")}. It did not check this file (not a clean result).`,
				]
			: [];
	for (const row of runnerLatencies) {
		const rejected = row.rejectedConfig;
		if (!rejected) continue;
		const notice = rejectedConfigNotice(
			ctx.sessionId,
			row.runnerId,
			row.status,
			rejected,
		);
		if (dedupe && notice.said()) continue;
		if (dedupe) coverageNoticeSeen.add(notice.key);
		lines.push(notice.line);
	}
	// Whoever else answered, the file is not clean while one of these has not
	// checked it, on the writes where the notice is no longer repeated too.
	const judged =
		unanswered.length > 0 && result.verdict.checked
			? {
					...result,
					verdict: unchecked(
						`not checked (${[...new Set(unanswered)].join("; ")})`,
					),
				}
			: result;
	if (lines.length === 0) return judged;
	const line = lines.join(" ");
	return {
		...judged,
		notice: result.notice
			? { ...result.notice, message: `${result.notice.message} ${line}` }
			: {
					id: `coverage-skipped:${coverageLabel(ctx)}:${path.basename(ctx.filePath)}`,
					message: `Pi-lens ${coverageLabel(ctx)} analysis — ${line}`,
					filePath: ctx.filePath,
					severity: "warning",
					semantic: "warning",
					tool: "pi-lens",
				},
	};
}

/**
 * A check pi-lens did not start because the project is not trusted leaves the
 * file unconfirmed, whichever other checker answered it, and the notice names
 * that check. A tool that is only missing is not one.
 */
function buildRefusedCoverageNotice(
	ctx: DispatchContext,
	runnerLatencies: RunnerLatency[],
	dedupe: boolean,
): CoverageNotice {
	const refused = runnerLatencies.filter(
		(r) => r.skipReason === "trust-refused",
	);
	const primaryIds =
		primaryGroupFor(ctx.filePath, ctx.kind, !ctx.pi.getFlag("no-lsp"))
			?.runnerIds ?? [];
	const namesOf = (rows: RunnerLatency[]) =>
		[...new Set(rows.map((r) => r.runnerId))]
			.map((id) => `${id}: ${SKIP_REASON_PHRASE["trust-refused"]}`)
			.join("; ");
	const lineFor = (rows: RunnerLatency[]) =>
		`not run for trust: ${[...new Set(rows.map((r) => r.runnerId))].join(", ")}`;
	const result = primaryCoverageNotice(
		ctx,
		runnerLatencies,
		dedupe,
		namesOf(refused),
	);
	if (refused.length === 0) return result;
	const { verdict } = result;
	// widget-state reads the in-flight reason whole, so it takes the notice.
	if (!verdict.checked && verdict.reason !== IN_FLIGHT_REASON) {
		// A refused primary runner is already among the primary group's causes,
		// unless the answer names only the scanners that were silent.
		const rest = refused.filter(
			(r) => result.scanners || !primaryIds.includes(r.runnerId),
		);
		const others = namesOf(rest);
		if (!others) return result;
		return {
			...result,
			verdict: { ...verdict, reason: `${verdict.reason}; ${lineFor(rest)}` },
			...(result.scanners && {
				scanners: { ...result.scanners, otherReason: lineFor(rest) },
			}),
			...(result.notice && {
				notice: {
					...result.notice,
					message: `${result.notice.message} Not run: ${others}.`,
				},
			}),
		};
	}
	const names = namesOf(refused);
	const partial = verdict.checked
		? { ...result, verdict: unchecked(lineFor(refused)) }
		: result;
	const onceKey = `${ctx.sessionId ?? ""}\0${coverageIdentity(ctx)}:refused:${names}`;
	if (dedupe) {
		if (coverageNoticeSeen.has(onceKey)) return partial;
		coverageNoticeSeen.add(onceKey);
	}
	return {
		...partial,
		notice: {
			id: `coverage-refused:${coverageLabel(ctx)}:${path.basename(ctx.filePath)}`,
			message: `Pi-lens ${coverageLabel(ctx)} analysis unconfirmed — ${names}, so this file was not fully checked (not a clean result).`,
			filePath: ctx.filePath,
			severity: "warning",
			semantic: "warning",
			tool: "pi-lens",
		},
	};
}

const latencyReports: DispatchLatencyReport[] = [];
const coverageNoticeSeen = new Set<string>();
// One `dispatch_skipped_generated` phase record per file per process (refs
// #2346): a generated file dispatched repeatedly must not spam latency.log,
// so only the first skip of each file emits the row; the degradation ledger
// below still tallies every repetition with a bounded per-subject count.
const generatedSkipRecorded = new Set<string>();

export function getLatencyReports(): DispatchLatencyReport[] {
	return [...latencyReports];
}

export function clearLatencyReports(): void {
	latencyReports.length = 0;
}

export function clearCoverageNoticeState(): void {
	coverageNoticeSeen.clear();
	generatedSkipRecorded.clear();
}

export function formatLatencyReport(report: DispatchLatencyReport): string {
	const lines: string[] = [];
	lines.push(
		`\n═══════════════════════════════════════════════════════════════`,
	);
	lines.push(`📊 DISPATCH LATENCY REPORT: ${report.filePath.split("/").pop()}`);
	lines.push(
		`   Kind: ${report.fileKind || "unknown"} | Total: ${report.totalDurationMs}ms`,
	);
	lines.push(`───────────────────────────────────────────────────────────────`);
	lines.push(
		`Runner                          Duration  Status    Issues  Semantic`,
	);
	lines.push(`───────────────────────────────────────────────────────────────`);

	for (const r of report.runners) {
		const name = r.runnerId.padEnd(30);
		const dur = `${r.durationMs}ms`.padStart(8);
		const status = r.status.padStart(9);
		const issues = String(r.diagnosticCount).padStart(6);
		const sem = r.semantic.padStart(8);
		const slowMarker =
			r.durationMs > 500 ? " 🔥" : r.durationMs > 100 ? " ⚡" : "";
		lines.push(`${name}${dur}${status}${issues}${sem}${slowMarker}`);
	}

	lines.push(`───────────────────────────────────────────────────────────────`);
	lines.push(
		`Total: ${report.runners.length} runners | Stopped early: ${report.stoppedEarly}`,
	);
	lines.push(
		`Diagnostics: ${report.totalDiagnostics} (${report.blockers} blockers, ${report.warnings} warnings)`,
	);

	// Show top 3 slowest
	const sorted = [...report.runners].sort(
		(a, b) => b.durationMs - a.durationMs,
	);
	if (sorted.length > 0 && sorted[0].durationMs > 100) {
		lines.push(`\n🐌 Slowest runners:`);
		for (const r of sorted.slice(0, 3)) {
			if (r.durationMs > 50) {
				lines.push(`   ${r.runnerId}: ${r.durationMs}ms (${r.status})`);
			}
		}
	}

	lines.push(`═══════════════════════════════════════════════════════════════`);
	return lines.join("\n");
}

// --- Group runner (used by dispatchForFile for parallel execution) ---

interface GroupResult {
	diagnostics: Diagnostic[];
	latencies: RunnerLatency[];
	hadBlocker: boolean;
	/** #4484 r2: findings the runners' edit-range gates withheld (`outOfEditScope`). */
	outOfEditScope: Diagnostic[];
	/** #4484 r2: runners and servers that reached no verdict in this group. */
	inconclusiveRunnerIds: string[];
	inconclusiveServerIds: string[];
	/** #5727: per runner, the servers that answered although it had no verdict. */
	answeredServerIds: [string, readonly string[]][];
	/** #4484 round 3: the inconclusive runners still in flight (collect-later). */
	collectLaterRunnerIds: string[];
	/** #4484 round 6: runners whose verdict covers only the edit's ranges. */
	editScopedRunnerIds: string[];
	/** #4484 round 7: runners that reached a verdict, and the lanes covered skips defer to. */
	answeredRunnerIds: string[];
	/**
	 * #6201 r8: the subset of {@link answeredRunnerIds} whose verdict is an
	 * answer: the runner read the file. A skip is never one, whatever its
	 * reason (`no-files-matched` read nothing), so a covered runner never
	 * defers to it.
	 */
	answerKindRunnerIds: string[];
	/** #4509: `ran` marks a covered run (it read the bytes), not a covered skip. */
	coveredRunners: {
		runnerId: string;
		lane: { runnerId: string; serverId?: string };
		ran: boolean;
	}[];
}

/**
 * #4484 round 7: did the lane a covered skip defers to answer? Its runner
 * returned an answer for the file (a verdict that is not a skip, #6201 r8),
 * and the server it names (when it names one) is not among the servers that
 * runner left unconfirmed or deferred. The one reading of a lane's answer:
 * `runGroup` asks it before a runner skips (#5410, #6201 decision B) and the
 * dispatcher asks it of every covered skip after.
 */
function coveringLaneAnswered(
	lane: RunnerLane,
	answerKindRunnerIds: ReadonlySet<string>,
	inconclusiveServerIds: ReadonlySet<string>,
): boolean {
	return (
		answerKindRunnerIds.has(lane.runnerId) &&
		(lane.serverId === undefined || !inconclusiveServerIds.has(lane.serverId))
	);
}

/**
 * #4484 round 3 (R4): `ctx` for one runner, its `modifiedRanges` widened by
 * the lines an earlier write owed it (`DispatchContext.owedRanges`). A
 * whole-file dispatch (no ranges) already covers them.
 */
export function runnerDispatchContext(
	ctx: DispatchContext,
	runnerId: string,
): DispatchContext {
	const owed = ctx.owedRanges?.get(runnerId);
	if (!owed?.length || !ctx.modifiedRanges) return ctx;
	return {
		...ctx,
		modifiedRanges: rangesOfLines([
			...linesOfRanges(ctx.modifiedRanges),
			...linesOfRanges(owed),
		]),
	};
}

/**
 * #6560: what an import re-check of the context's file answers. A blocker the
 * file held before its first edit this session is not news: the pre-edit seed
 * tells it, as it does at a write. It stays observed, which keeps a recorded
 * copy, and is not recorded anew. Every other blocker is, one of unknown age
 * with its reason, one that went away
 * and came back too. The delta baseline cannot tell those apart: it holds what
 * the last write saw, recorded or not. A finding that blocks nothing was told
 * at its write.
 *
 * The seed and the bytes are read here, when the run starts, because a write
 * may replace both before it answers. Only a write shrinks the seed, and with
 * `--no-delta` there is none.
 */
function importRecheckAnswer(
	ctx: DispatchContext,
	runnerId: string,
): (result: RunnerResult) => RunnerResult {
	const readOrigins = originReader(ctx.facts, ctx.filePath);
	const lines = ctx.facts.getFileFact<string>(ctx.filePath, "file.content");
	return (result) => {
		const found = result.diagnostics.map((d) => ({
			...d,
			runnerId: d.runnerId ?? runnerId,
		}));
		const rows = found.filter((d) => d.semantic === "blocking");
		const origins =
			lines === undefined
				? undefined
				: readOrigins({ rows, lines, answered: new Set([runnerId]) });
		const isNews = (d: Diagnostic) =>
			d.semantic === "blocking" && !origins?.old.has(d);
		return {
			...result,
			diagnostics: found.flatMap((d) =>
				isNews(d) ? [origins ? withUnknownOrigin(d, origins) : d] : [],
			),
			outOfEditScope: [
				...(result.outOfEditScope ?? []),
				...found.filter((d) => !isNews(d)),
			],
		};
	};
}

/**
 * #6560: run `runnerIds` again over the context's unchanged file and hand each
 * answer to the turn-end drain. It writes no delta baseline and renders
 * nothing. A runner outside `groups`, or one the root refuses (an adopted root
 * never runs a project's own tool), is not started.
 *
 * @returns the runners whose answer is on its way.
 */
export async function recheckRunners(
	ctx: DispatchContext & { readonly importRecheck: true },
	groups: readonly RunnerGroup[],
	runnerIds: ReadonlySet<string>,
	registry: RunnerRegistryContract,
): Promise<string[]> {
	const admitted =
		ctx.analysisRootMode === "adopted"
			? filterGroupsForAdoptedRoot(groups)
			: groups;
	const owned = admitted.flatMap((group): RunnerGroup[] => {
		const ids = group.runnerIds.filter((id) => runnerIds.has(id));
		return ids.length > 0 ? [{ ...group, mode: "all", runnerIds: ids }] : [];
	});
	const results = await Promise.all(
		owned.map((group) => runGroup(ctx, group, registry)),
	);
	return results.flatMap((result) => result.collectLaterRunnerIds);
}

/**
 * Execute all runners in a single group.
 *
 * - mode "fallback": run runners sequentially and stop at the first
 *   one that succeeds (returns status !== "skipped").
 * - mode "all" (default): run all runners in the group sequentially
 *   and collect every diagnostic.
 *
 * Groups themselves are run in parallel by dispatchForFile, so this
 * function must NOT mutate shared state.
 */
/**
 * Record a config-decided skip (`dispatch.disabledRunners`,
 * `selection.<key>.linters`): a zero-duration `skipped` latency row with its
 * stated reason, in the group's result and the latency log.
 */
function recordConfigSkip(
	latencies: RunnerLatency[],
	ctx: DispatchContext,
	runnerId: string,
	runnerStart: number,
	skipReason:
		| typeof DISABLED_BY_CONFIG_SKIP_REASON
		| typeof NOT_CONFIGURED_FOR_LANGUAGE_SKIP_REASON,
): void {
	latencies.push({
		runnerId,
		startTime: runnerStart,
		endTime: Date.now(),
		durationMs: 0,
		status: "skipped",
		diagnosticCount: 0,
		semantic: "none",
		skipReason,
	});
	logLatency({
		type: "runner",
		filePath: ctx.filePath,
		runnerId,
		durationMs: 0,
		status: "skipped",
		diagnosticCount: 0,
		semantic: "none",
		metadata: { skipReason },
	});
}

async function runGroup(
	ctx: DispatchContext,
	group: RunnerGroup,
	registry: RunnerRegistryContract,
	onRunnerResult?: RunnerResultSink,
): Promise<GroupResult> {
	const diagnostics: Diagnostic[] = [];
	const latencies: RunnerLatency[] = [];
	let hadBlocker = false;
	const outOfEditScope: Diagnostic[] = [];
	const inconclusiveRunnerIds: string[] = [];
	const inconclusiveServerIds: string[] = [];
	const answeredServerIds: GroupResult["answeredServerIds"] = [];
	const collectLaterRunnerIds: string[] = [];
	const editScopedRunnerIds: string[] = [];
	const answeredRunnerIds: string[] = [];
	const answerKindRunnerIds: string[] = [];
	const coveredRunners: GroupResult["coveredRunners"] = [];
	// #5410 (#6201 decision B): a runner that would defer to a lane reads what
	// that lane did earlier in this group, never a forecast of it. The planner
	// puts `lsp` first in the group of each runner it covers.
	const laneCtx: DispatchContext = {
		...ctx,
		coveringLaneAnswered: (lane) =>
			coveringLaneAnswered(
				lane,
				new Set(answerKindRunnerIds),
				new Set(inconclusiveServerIds),
			),
	};

	// Filter runners by kind if specified
	const runnerIds = group.filterKinds
		? group.runnerIds.filter((id) => {
				const runner = registry.get(id);
				return runner && ctx.kind && group.filterKinds?.includes(ctx.kind);
			})
		: group.runnerIds;

	const semantic = group.semantic ?? "warning";

	for (const runnerId of runnerIds) {
		const runnerStart = Date.now();
		const runner = registry.get(runnerId);

		if (!runner) {
			latencies.push({
				runnerId,
				startTime: runnerStart,
				endTime: Date.now(),
				durationMs: 0,
				status: "skipped",
				diagnosticCount: 0,
				semantic: "unknown",
			});
			logLatency({
				type: "runner",
				filePath: ctx.filePath,
				runnerId,
				durationMs: 0,
				status: "not_registered",
				diagnosticCount: 0,
				semantic: "unknown",
			});
			continue;
		}

		// Same skipTestFiles gate RunnerRegistry.getForKind applies for the
		// per-edit path (#2337): the plan/group path resolves runners by id via
		// registry.get() instead, which bypasses getForKind entirely, so a
		// runner declaring skipTestFiles never had it enforced here.
		if (runner.skipTestFiles && isTestFile(ctx.filePath)) {
			latencies.push({
				runnerId,
				startTime: runnerStart,
				endTime: Date.now(),
				durationMs: Date.now() - runnerStart,
				status: "test_file_skipped",
				diagnosticCount: 0,
				semantic: "none",
			});
			logLatency({
				type: "runner",
				filePath: ctx.filePath,
				runnerId,
				durationMs: 0,
				status: "test_file_skipped",
				diagnosticCount: 0,
				semantic: "none",
			});
			continue;
		}

		// Keep explicit groups aligned with RunnerRegistry.getForKind(): an empty
		// appliesTo list means every kind, while a populated list must contain the
		// current kind. A filtered runner remains visible as skipped telemetry so
		// language mismatches cannot be mistaken for runner failures.
		const appliesToCurrentKind = runnerAppliesToKind(runner, ctx.kind);
		if (!appliesToCurrentKind) {
			const runnerEnd = Date.now();
			latencies.push({
				runnerId,
				startTime: runnerStart,
				endTime: runnerEnd,
				durationMs: 0,
				status: "skipped",
				diagnosticCount: 0,
				semantic: "unknown",
			});
			logLatency({
				type: "runner",
				filePath: ctx.filePath,
				runnerId,
				durationMs: 0,
				status: "skipped",
				diagnosticCount: 0,
				semantic: "unknown",
				metadata: { reason: "applies_to", kind: ctx.kind },
			});
			continue;
		}

		// `dispatch.disabledRunners`: the operator turned this runner off. It is
		// skipped before `when`/`run`, so its tool never spawns (not even an
		// availability probe), and the skip carries a stated reason, so it is
		// neither a failure nor a runner that reached no verdict: a fallback
		// group moves on to its next member as for any other skip.
		if (ctx.disabledRunnerIds?.has(runnerId)) {
			recordConfigSkip(
				latencies,
				ctx,
				runnerId,
				runnerStart,
				DISABLED_BY_CONFIG_SKIP_REASON,
			);
			continue;
		}

		// `languages.<id>.lint` (#195): the operator chose other linters for this
		// language. Same shape as the denial above (before `when`/`run`, a stated
		// reason, a fallback group moves on); only selectable linters are
		// governed, so non-lint runners never reach this skip.
		if (isUnconfiguredLinter(ctx.configuredLint, runnerId)) {
			recordConfigSkip(
				latencies,
				ctx,
				runnerId,
				runnerStart,
				NOT_CONFIGURED_FOR_LANGUAGE_SKIP_REASON,
			);
			continue;
		}

		// Check preconditions
		let shouldRun = true;
		if (runner.when) {
			try {
				shouldRun = await runner.when(ctx);
			} catch (error) {
				ctx.log(`Runner ${runner.id} precondition failed: ${error}`);
				shouldRun = false;
				// #4484 round 3: a precondition that threw never decided the runner
				// does not apply, so the skip reaches no verdict (R1).
				inconclusiveRunnerIds.push(runner.id);
			}
		}
		if (!shouldRun) {
			latencies.push({
				runnerId,
				startTime: runnerStart,
				endTime: Date.now(),
				durationMs: Date.now() - runnerStart,
				status: "when_skipped",
				diagnosticCount: 0,
				semantic: runner.id,
			});
			logLatency({
				type: "runner",
				filePath: ctx.filePath,
				runnerId,
				durationMs: 0,
				status: "when_skipped",
				diagnosticCount: 0,
				semantic: "when_condition",
			});
			continue;
		}

		const projectRoot = ctx.projectRoot ?? ctx.cwd;
		// #4484 round 3: this runner's range, with the lines owed to it.
		const runnerCtx = runnerDispatchContext(laneCtx, runner.id);
		// Only post-write dispatches participate. Project scans and direct API
		// callers must retain their existing synchronous semantics. An import
		// re-check (#6560) has no write to answer: it always settles later.
		const observedTier = ctx.importRecheck
			? "collect-later"
			: ctx.writeIndex === undefined
				? "inline"
				: classifyObservedRunner(projectRoot, runner.id, ctx);
		if (observedTier === "collect-later") {
			const markedAtMs = Date.now();
			// #5413: at most one run of this runner in flight per project; a
			// write meanwhile owes one rerun for its file. The run's latency is
			// measured from its own start, never from a queued write's mark.
			const latePlace = ctx.importRecheck
				? undefined
				: lateDeltaAnswer(
						runnerCtx,
						runner.id,
						deltaBaselineFactKey(ctx.filePath),
					);
			// #6523 F8: pin a skipped dispatch's pre-rewrite baseline when the
			// dispatch is queued, before runCollectLater can coalesce the slot.
			if (latePlace)
				retargetSpawnTimeoutRetry(
					ctx.sessionId ?? "",
					runner.id,
					(previous: unknown) =>
						pinRetryTarget(
							runner.id,
							{
								ctx: runnerCtx,
								semantic,
								markedAtMs,
								place: latePlace,
							},
							previous as LateRunTarget,
						),
				);
			const run = async (): Promise<RunnerResult> => {
				const startedAtMs = Date.now();
				const result = attributeGeneratedResult(
					ctx,
					await runRunner(runnerCtx, runner, semantic, {
						holdFlightUntilSettled: true,
						...(latePlace && { place: latePlace }),
					}),
				);
				const durationMs = Date.now() - startedAtMs;
				observeRunnerTier({
					filePath: ctx.filePath,
					projectRoot,
					runnerId: runner.id,
					observedTier,
					durationMs,
					result,
				});
				logLatency({
					type: "runner",
					filePath: ctx.filePath,
					runnerId: runner.id,
					startedAt: new Date(startedAtMs).toISOString(),
					durationMs,
					status: result.status,
					diagnosticCount: result.diagnostics.length,
					semantic: result.semantic ?? semantic,
					metadata: {
						tier: "collect-later",
						delivered: "turn_end",
						...(ctx.importRecheck && { importRecheck: true }),
						...failureRowMetadata(result),
					},
				});
				return result;
			};
			const { promise: deferred, coalesced } = runCollectLater({
				projectRoot,
				runnerId: runner.id,
				filePath: ctx.filePath,
				start: run,
			});
			deferRunnerFindings({
				filePath: ctx.filePath,
				cwd: ctx.cwd,
				projectRoot,
				runnerId: runner.id,
				markedAtMs,
				writeIndex: ctx.writeIndex,
				// On this entry alone: a write's own run of the file may share the
				// answer, and it delivers all of it.
				promise: deferred.then((answer) =>
					withRejectedNotice(
						ctx,
						runner.id,
						ctx.importRecheck
							? importRecheckAnswer(ctx, runner.id)(answer)
							: (latePlace ?? ((result: RunnerResult) => result))(answer),
					),
				),
				session: ctx.sessionGeneration,
				sessionId: ctx.sessionId,
			});
			// A deferred runner is still an observed runner. Keep it visible in
			// both the edit latency report and the widget until its turn-end result
			// replaces this pending state (#2122 F1).
			latencies.push({
				runnerId: runner.id,
				startTime: runnerStart,
				endTime: runnerStart,
				durationMs: 0,
				status: "pending",
				diagnosticCount: 0,
				semantic: semantic,
			});
			recordRunner(ctx.filePath, runner.id, "pending", 0, 0, ctx.writeIndex);
			// #4484 r2: a run still in flight has observed nothing yet.
			inconclusiveRunnerIds.push(runner.id);
			collectLaterRunnerIds.push(runner.id);
			logLatency({
				type: "runner",
				filePath: ctx.filePath,
				runnerId: runner.id,
				durationMs: 0,
				status: "pending",
				diagnosticCount: 0,
				semantic,
				metadata: {
					tier: "collect-later",
					delivered: "turn_end",
					...(ctx.importRecheck && { importRecheck: true }),
					...(coalesced && { coalesced: true }),
				},
			});
			if (
				group.mode === "fallback" &&
				endsLintFallbackWhenDeferred(ctx.configuredLint, runner.id)
			)
				break;
			continue;
		}

		const result = attributeGeneratedResult(
			ctx,
			await runRunner(runnerCtx, runner, semantic, {
				dispatch: ctx,
			}),
		);
		onRunnerResult?.(runnerId, result);
		const runnerEnd = Date.now();
		const duration = runnerEnd - runnerStart;
		// Only post-write dispatches observe: a project scan or direct API call
		// has no tier to flip (`observedTier` is "inline" for it).
		if (ctx.writeIndex !== undefined) {
			observeRunnerTier({
				filePath: ctx.filePath,
				projectRoot,
				runnerId: runner.id,
				observedTier,
				durationMs: duration,
				result,
			});
		}
		// Runner definitions are a typed API, but embedders/plugins can still
		// return untyped objects at runtime. Admit only the closed taxonomy and
		// only on actual skips so free text cannot enter durable latency metadata.
		const skipReason =
			result.status === "skipped" && isRunnerSkipReason(result.skipReason)
				? result.skipReason
				: undefined;
		// WHO claimed, for `covered-by-primary` (#3968 F2). Admitted only on
		// actual skips and only through the closed-taxonomy guard, like
		// skipReason, so free text cannot enter durable latency metadata.
		const claimSource =
			result.status === "skipped" && isRunnerClaimSource(result.claimSource)
				? result.claimSource
				: undefined;

		// #5258: a tool that could not be found is a degradation the session
		// states once per (runner, cause), not once per edit. A missing config or a
		// project policy is the project's own choice and rides the per-run latency
		// row's `skipReason` instead.
		if (
			skipReason !== undefined &&
			TOOL_UNUSABLE_SKIP_REASONS.some((reason) => reason === skipReason)
		)
			recordDegradationOnce({
				kind: "runner-skip-cause",
				subject: `${runnerId}:${skipReason}`,
				reason: `${runnerId} did not run: ${SKIP_REASON_PHRASE[skipReason]}`,
			});

		latencies.push({
			runnerId,
			startTime: runnerStart,
			endTime: runnerEnd,
			durationMs: duration,
			status: result.status,
			diagnosticCount: result.diagnostics.length,
			semantic: result.semantic ?? semantic,
			...(result.failureKind !== undefined && {
				failureKind: result.failureKind,
			}),
			...(result.inconclusive === true && { inconclusive: true as const }),
			...(result.inconclusiveReason !== undefined && {
				inconclusiveReason: result.inconclusiveReason,
			}),
			...(skipReason !== undefined && {
				skipReason,
			}),
			...(result.primaryNoDiagnostics === true && {
				primaryNoDiagnostics: true as const,
			}),
			...(claimSource !== undefined && {
				claimSource,
			}),
			...(result.unconfirmedServerIds !== undefined && {
				unconfirmedServerIds: result.unconfirmedServerIds,
			}),
			...(result.deferredServerIds !== undefined && {
				deferredServerIds: result.deferredServerIds,
			}),
			...(result.answeredServerIds !== undefined && {
				answeredServerIds: result.answeredServerIds,
			}),
			...(result.primaryUnavailableCause !== undefined && {
				primaryUnavailableCause: result.primaryUnavailableCause,
			}),
			...(result.disabledPrimaryServerIds !== undefined && {
				disabledPrimaryServerIds: result.disabledPrimaryServerIds,
			}),
			...(result.spawnTimedOut && { spawnTimedOut: true as const }),
			...(result.rejectedConfig && {
				rejectedConfig: result.rejectedConfig,
			}),
			...(result.withheldNotice !== undefined && {
				withheldNotice: result.withheldNotice,
			}),
		});
		logLatency({
			type: "runner",
			filePath: ctx.filePath,
			runnerId,
			startedAt: new Date(runnerStart).toISOString(),
			durationMs: duration,
			status: result.status,
			diagnosticCount: result.diagnostics.length,
			semantic: result.semantic ?? semantic,
			diagnostics:
				result.diagnostics.length > 0
					? result.diagnostics.map((d) => ({
							rule: d.rule,
							message: d.message.slice(0, 120),
							line: d.line,
							semantic: d.semantic,
						}))
					: undefined,
			metadata:
				failureRowMetadata(result) ??
				(skipReason !== undefined || result.inconclusiveReason !== undefined
					? {
							...(skipReason !== undefined && { skipReason }),
							...(result.inconclusiveReason !== undefined && {
								inconclusiveReason: result.inconclusiveReason,
							}),
							...(claimSource !== undefined && { claimSource }),
						}
					: undefined),
		});
		// #4483: a pre-edit capture reads bytes the host is about to replace,
		// so its counts never reach the widget's runner state.
		if (!ctx.preEditCapture)
			recordRunner(
				ctx.filePath,
				runnerId,
				result.status,
				result.diagnostics.length,
				duration,
				ctx.writeIndex,
			);

		// #4484 r2: every finding names the runner that observed it, so a
		// recorded blocker is retired only by a conclusive run of its own source.
		for (const d of result.diagnostics) d.runnerId ??= runnerId;
		for (const d of result.outOfEditScope ?? []) {
			d.runnerId ??= runnerId;
			outOfEditScope.push(d);
		}
		if (reachedNoVerdict(result)) {
			inconclusiveRunnerIds.push(runnerId);
			if (result.answeredServerIds?.length)
				answeredServerIds.push([runnerId, result.answeredServerIds]);
		} else {
			answeredRunnerIds.push(runnerId);
			if (result.status !== "skipped") answerKindRunnerIds.push(runnerId);
			if (result.coveredBy)
				coveredRunners.push({
					runnerId,
					lane: result.coveredBy,
					ran: result.skipReason !== "covered-by-primary",
				});
			if (result.editScopedVerdict === true) editScopedRunnerIds.push(runnerId);
		}
		inconclusiveServerIds.push(
			...(result.unconfirmedServerIds ?? []),
			...(result.deferredServerIds ?? []),
		);
		diagnostics.push(...result.diagnostics);

		const resultSemantic = result.semantic ?? semantic;
		if (
			(resultSemantic === "blocking" && result.diagnostics.length > 0) ||
			result.diagnostics.some((d) => d.semantic === "blocking")
		) {
			hadBlocker = true;
		}

		// mode:"fallback" — stop at first successful runner. Not for a listed
		// linter under `lint.mode: "all"`: the operator listed every linter that
		// should run, and the unlisted ones already skipped above. Under
		// `lint.mode: "fallback"` a listed linter that answered with findings
		// also ends the group: it was available (#195).
		if (
			group.mode === "fallback" &&
			((result.status === "succeeded" &&
				!continuesPastSuccess(ctx.configuredLint, runnerId)) ||
				endsLintFallback(ctx.configuredLint, runnerId, result))
		) {
			break;
		}
	}

	return {
		diagnostics,
		latencies,
		hadBlocker,
		outOfEditScope,
		inconclusiveRunnerIds,
		inconclusiveServerIds,
		answeredServerIds,
		collectLaterRunnerIds,
		editScopedRunnerIds,
		answeredRunnerIds,
		answerKindRunnerIds,
		coveredRunners,
	};
}

/**
 * A file generated only by the repository's `linguist-generated` attribute
 * still gets the secret scanners (#6647). Other generated evidence (a lockfile,
 * a generated name/header/line shape) keeps its existing full skip.
 */
export function isAttributeGeneratedFile(ctx: DispatchContext): boolean {
	return ctx.fileRole === "generated" && ctx.generatedEvidence === "attribute";
}

// The primary language server is deliberately absent: editing an
// attribute-generated file must not open/touch it in the primary or auxiliary
// servers (F2). The opengrep auxiliary LSP scanner therefore does not run here;
// the CLI/in-process secret lanes below still do.
const SECRET_SCAN_RUNNER_IDS: ReadonlySet<string> = new Set([
	"tree-sitter",
	"ast-grep-napi",
	"fact-rules",
]);

/** Whether this runner can produce a secret finding for a generated file. */
export function isSecretScanRunner(runnerId: string): boolean {
	return SECRET_SCAN_RUNNER_IDS.has(runnerId);
}

/**
 * On an attribute-generated file only secret findings survive, including for a
 * collect-later answer: the same filter runs before the result is deferred so
 * turn end cannot deliver a non-secret finding the edit path dropped (CR2).
 */
function attributeGeneratedResult(
	ctx: DispatchContext,
	result: RunnerResult,
): RunnerResult {
	if (!isAttributeGeneratedFile(ctx)) return result;
	return {
		...result,
		diagnostics: result.diagnostics.filter(isSecretDiagnostic),
	};
}

function logGeneratedSkip(ctx: DispatchContext): void {
	// The generated short-circuit (refs #2346): never ran before this fix
	// for name-less machine-emitted files (a scraped/minified page has no
	// `.min.js` pattern to catch it), so the classification now also has a
	// content-shape tier. The skip is observable — one `dispatch_skipped_generated`
	// phase record per file per process carrying the deciding evidence tier
	// and the measured line-shape statistic. Deliberately NOT a degradation
	// ledger entry: skipping a generated file is healthy behavior working
	// as designed, and the ledger's bounded kind slots are reserved for
	// genuine degradations (#2348 review F3 — the ledger precedent at the
	// collect-later tier flip below records an actual capability loss).
	const evidence: GeneratedArtifactEvidence | undefined = ctx.generatedEvidence;
	const lineShapeMean = ctx.generatedLineShapeMean;
	if (!generatedSkipRecorded.has(ctx.filePath)) {
		generatedSkipRecorded.add(ctx.filePath);
		logLatency({
			type: "phase",
			filePath: ctx.filePath,
			phase: "dispatch_skipped_generated",
			durationMs: 0,
			metadata: {
				evidence: evidence ?? "unknown",
				...(lineShapeMean !== undefined && { lineShapeMean }),
			},
		});
	}
}

function generatedSkipResult(): DispatchResult {
	// #5258: the file is skipped by design, which is not a clean result.
	return emptyDispatchResult(
		unchecked("generated file (not analyzed)", { inapplicable: true }),
	);
}

/**
 * The generated-file policy, or `undefined` for any other file. It runs before
 * every dispatch return that runs nothing (#5285 r3: the `--no-lsp` and
 * adopted-root returns came first, so a generated file there lacked
 * `inapplicable` and the footer counted it).
 */
export function skipGeneratedFile(
	ctx: DispatchContext,
): DispatchResult | undefined {
	if (ctx.fileRole !== "generated") return undefined;
	logGeneratedSkip(ctx);
	return generatedSkipResult();
}

// --- Main Dispatch Function ---

export async function dispatchForFile(
	ctx: DispatchContext,
	groups: RunnerGroup[],
	registry: RunnerRegistryContract,
	onRunnerResult?: RunnerResultSink,
	/**
	 * Push/pull coverage-notice dedupe (refs #3791). Defaults to `true` (the pi
	 * push surface's once-per-session latch). A pull surface passes `false` so
	 * every call carries the notice — see {@link buildCoverageNotice}.
	 */
	options?: { dedupeCoverageNotice?: boolean },
): Promise<DispatchResult> {
	// #6734: released when the dispatch ends, returned or thrown.
	const held: Array<() => void> = [];
	try {
		return await dispatchHeld(
			held,
			ctx,
			groups,
			registry,
			onRunnerResult,
			options,
		);
	} finally {
		for (const release of held) release();
	}
}

async function dispatchHeld(
	held: Array<() => void>,
	ctx: DispatchContext,
	groups: RunnerGroup[],
	registry: RunnerRegistryContract,
	onRunnerResult?: RunnerResultSink,
	options?: { dedupeCoverageNotice?: boolean },
): Promise<DispatchResult> {
	const _overallStart = Date.now();
	const attributeGenerated = isAttributeGeneratedFile(ctx);
	if (attributeGenerated) {
		logGeneratedSkip(ctx);
		groups = groups
			.map((group) => ({
				...group,
				runnerIds: group.runnerIds.filter(isSecretScanRunner),
			}))
			.filter((group) => group.runnerIds.length > 0);
		if (groups.length === 0) return generatedSkipResult();
	} else {
		const generated = skipGeneratedFile(ctx);
		if (generated) return generated;
	}
	// #6625: a post-write dispatch. Before any run, so the baseline read is the
	// one the write found.
	const place = lateDeltaAnswer(ctx, "lsp", deltaBaselineFactKey(ctx.filePath));
	if (ctx.writeIndex !== undefined)
		held.push(
			rememberLateDelta(
				ctx,
				place,
				hasPendingAuxiliaryCoverage(ctx.filePath, "ast-grep"),
			),
		);
	// `languages.<id>.lint.mode: "fallback"` (#195): the listed linters run
	// in one sequential group, in the listed order. A no-op otherwise.
	groups = orderLintFallback(groups, ctx.configuredLint);
	if (ctx.analysisRootMode === "adopted") {
		// #4242 phase A (per-file linters): an adopted root runs ONLY the explicit
		// admission list. LSP delegates execution trust to the client registry;
		// CLI runners are config-free and code-free, and only use global or
		// pi-lens-managed binaries. The default is refused, so a newly registered
		// runner stays off an adopted root until `ADOPTED_ROOT_RUNNER_ALLOWLIST`
		// admits it. Whole-project scanners and test runners are not in the plan
		// for a per-file dispatch, and turn-end tests stay off via the foreign
		// checkout gate.
		const planned = groups.flatMap((g) => g.runnerIds);
		groups = filterGroupsForAdoptedRoot(groups);
		const admitted = new Set(groups.flatMap((g) => g.runnerIds));
		logLatency({
			type: "phase",
			filePath: ctx.filePath,
			phase: "dispatch_adopted_root_allowlist",
			durationMs: 0,
			metadata: {
				admissionList: ADOPTED_ROOT_RUNNER_ALLOWLIST.join(","),
				admitted: groups.flatMap((g) => g.runnerIds).join(","),
				refused: planned
					.flatMap((id) => (admitted.has(id) ? [] : [id]))
					.join(","),
				noAdmittedRunner: groups.length === 0,
			},
		});
		if (groups.length === 0) {
			// #5238 r3: runners were planned and every one is refused here, so the
			// file was not checked. #5258: a plan of nothing is unchecked too.
			return emptyDispatchResult(
				unchecked(
					planned.length > 0
						? "not analyzed (adopted analysis root: no runner is admitted for it)"
						: "no runner is planned for this file",
				),
			);
		}
	}
	const allDiagnostics: Diagnostic[] = [];
	let stopped = false;
	const runnerLatencies: RunnerLatency[] = [];

	// Debug logging goes to latency log only (not console - avoid noise)
	const allRunnerIds = groups.flatMap((g) => g.runnerIds);
	logLatency({
		type: "phase",
		filePath: ctx.filePath,
		phase: "dispatch_start",
		durationMs: 0,
		metadata: {
			groupCount: groups.length,
			kind: ctx.kind,
			runners: allRunnerIds.join(","),
			...(ctx.preEditCapture && { preEditCapture: true }),
		},
	});

	// Run all groups in parallel — they are independent and don't depend on
	// each other's results. Within each group, mode:"fallback" semantics are
	// preserved (sequential first-success). Results are merged in original
	// group order so output is deterministic.
	const groupResults = await Promise.all(
		groups.map((group) => runGroup(ctx, group, registry, onRunnerResult)),
	);

	// Count baseline warnings before filtering (for delta count display)
	//
	// #2489: `ctx.filePath` is `createDispatchContext`'s `normalizedFilePath`
	// (`resolveRunnerPath` -> `path.resolve` -> `normalizeMapKey`), which is
	// ALWAYS absolute — the #2016 invariant this seam already relies on. A
	// prior relative-path fallback key (`session.baseline.<path relative to
	// ctx.cwd>`) existed here for self-consistency across the abs/rel read
	// and write, but on `ctx.facts` singletons that outlive one project root
	// (`dispatch/integration.ts`'s module-scope `sessionFacts`, reached by
	// the warm `pilens_analyze` MCP route across any number of cwds) two
	// different projects dispatching files that share a relative path (e.g.
	// both have `src/index.ts`) collided on that fallback key, so project
	// B's first-ever delta baseline read could silently return project A's
	// stored diagnostics. Since the absolute key can never collide across
	// projects (an absolute path is unique on the filesystem) and both
	// writes always land together, the relative fallback is both unneeded
	// and the sole source of the collision — removed rather than cwd-scoped
	// (`cwd` is not a stable identity across this seam's callers, #2494).
	//
	// #2489 round 2: the #2016 invariant above is enforced by
	// `createDispatchContext`, the sole real constructor, but nothing enforced
	// it AT THIS SEAM — a hand-built `DispatchContext` (test scaffolding, a
	// future caller) carrying a relative `filePath` would silently key the
	// baseline under a value the constructor could never produce, and every
	// subsequent same-session dispatch of the real (absolute-keyed) file would
	// read back `undefined`, never the collision itself. Mirrors the sibling
	// guard `recordEntitySnapshotDiff` already enforces for the entity-snapshot
	// seam (`clients/review-graph/service.ts`, #2477): reject visibly and skip
	// the baseline read/write for this dispatch rather than compute one under
	// an unreachable key.
	const baselinePathSafe = isAbsoluteFilePath(ctx.filePath);
	if (ctx.deltaMode && !baselinePathSafe) {
		recordDegradationOnce({
			kind: "dispatch-non-absolute-baseline-path",
			subject: ctx.filePath,
			reason:
				"dispatchForFile requires an absolute ctx.filePath to key the delta baseline (refs #2489)",
		});
	}
	const baselineAbsKey = deltaBaselineFactKey(ctx.filePath);
	const previousBaseline =
		ctx.deltaMode && baselinePathSafe
			? ctx.facts.getBoundedSessionFact<Diagnostic[]>(baselineAbsKey)
			: undefined;
	const look =
		ctx.deltaMode && baselinePathSafe
			? ctx.facts.getBoundedSessionFact<EarlierLook>(
					earlierLookFactKey(ctx.filePath),
				)
			: undefined;
	const baselineWarnings = previousBaseline?.filter(
		(d) => d.semantic === "warning" || d.semantic === "none",
	);
	const baselineWarningCount = baselineWarnings?.length ?? 0;

	const outOfEditScope: Diagnostic[] = [];
	const inconclusiveRunnerIds = new Set<string>();
	const inconclusiveServerIds = new Set<string>();
	const answeredServerIds = new Map<string, readonly string[]>();
	const collectLaterRunnerIds = new Set<string>();
	const editScopedRunnerIds: string[] = [];
	const answeredRunnerIds = new Set<string>();
	const answerKindRunnerIds = new Set<string>();
	const coveredRunners: GroupResult["coveredRunners"] = [];
	for (const {
		diagnostics: groupDiags,
		latencies,
		hadBlocker,
		outOfEditScope: groupOutOfScope,
		inconclusiveRunnerIds: groupRunnerIds,
		inconclusiveServerIds: groupServerIds,
		answeredServerIds: groupAnsweredServers,
		collectLaterRunnerIds: groupCollectLater,
		editScopedRunnerIds: groupEditScoped,
		answeredRunnerIds: groupAnswered,
		answerKindRunnerIds: groupAnswerKind,
		coveredRunners: groupCovered,
	} of groupResults) {
		runnerLatencies.push(...latencies);
		outOfEditScope.push(...groupOutOfScope);
		for (const id of groupRunnerIds) inconclusiveRunnerIds.add(id);
		for (const id of groupServerIds) inconclusiveServerIds.add(id);
		for (const [runnerId, ids] of groupAnsweredServers)
			answeredServerIds.set(runnerId, [
				...new Set([...(answeredServerIds.get(runnerId) ?? []), ...ids]),
			]);
		for (const id of groupCollectLater) collectLaterRunnerIds.add(id);
		editScopedRunnerIds.push(...groupEditScoped);
		for (const id of groupAnswered) answeredRunnerIds.add(id);
		for (const id of groupAnswerKind) answerKindRunnerIds.add(id);
		coveredRunners.push(...groupCovered);

		const diagnosticsForFile = attributeGenerated
			? groupDiags.filter(isSecretDiagnostic)
			: groupDiags;
		allDiagnostics.push(...diagnosticsForFile);
		if (
			attributeGenerated
				? diagnosticsForFile.some((d) => d.semantic === "blocking")
				: hadBlocker
		)
			stopped = true;
	}
	if (
		attributeGenerated &&
		allDiagnostics.length === 0 &&
		inconclusiveRunnerIds.size === 0 &&
		inconclusiveServerIds.size === 0 &&
		answeredRunnerIds.size > 0
	) {
		// Only a secret pass that actually answered clean keeps the generated
		// skip reading. A failed, timed-out, missing or inconclusive secret check
		// keeps its own runner/coverage state instead of being masked as skipped
		// (F1: a skipped check must not read as a clean check).
		return generatedSkipResult();
	}
	// #4484 round 7: a covered skip is a verdict only when the lane it defers
	// to answered: its runner answered (a verdict that is not a skip, #6201
	// r8), and its server confirmed.
	// #4509: a covered run read the bytes, so its verdict stands either way.
	// Where its answering lane delivers one of its findings (same line and
	// rule, at least as severe: `laneCopyStandsFor`), the lane's copy stands
	// for it, so the one finding is listed once.
	const voidedCovers = new Set<string>();
	const laneCopyByRunner = new Map<string, (d: Diagnostic) => boolean>();
	for (const { runnerId, lane, ran } of coveredRunners) {
		const silent = !coveringLaneAnswered(
			lane,
			answerKindRunnerIds,
			inconclusiveServerIds,
		);
		if (ran) {
			if (silent) continue;
			laneCopyByRunner.set(
				runnerId,
				laneCopyStandsFor(
					allDiagnostics.flatMap((d) =>
						d.runnerId === lane.runnerId &&
						(lane.serverId === undefined || d.serverId === lane.serverId)
							? [d]
							: [],
					),
				),
			);
			continue;
		}
		if (!silent) continue;
		voidedCovers.add(runnerId);
		inconclusiveRunnerIds.add(runnerId);
	}
	const deliveredDiagnostics =
		laneCopyByRunner.size === 0
			? allDiagnostics
			: allDiagnostics.flatMap((d) =>
					laneCopyByRunner.get(d.runnerId ?? "")?.(d) ? [] : [d],
				);

	// Apply delta mode ONCE across the full diagnostic set.
	// This avoids partial-baseline corruption when processing multiple groups.
	const dedupedDiagnostics = dedupeOverlappingDiagnostics(deliveredDiagnostics);
	const fileContent =
		ctx.facts.getFileFact<string>(ctx.filePath, "file.content") ?? "";
	// Project rule policy (`.pi-lens.json` `rules.<id>.disable`/`select`).
	//
	// Each finding is filtered by its OWN file's config owner under
	// `ctx.projectRoot` (falling back to `ctx.cwd`), NOT `ctx.projectConfig` —
	// `ctx.projectConfig` is loaded from the nested LANGUAGE root
	// (`resolveLanguageRootForFile`), and `discoverPiLensProjectConfig`'s upward
	// walk stops at the first config, so it never sees a repo-root policy. The
	// owner's resolution layers the global tier, the repo root's file, and each
	// nested file between. A runner may report on files other than the edited
	// one (helm-lint puts chart-level findings on `Chart.yaml`), so one owner's
	// map must not filter another owner's finding (#5011 r8, F24).
	// `lens_diagnostics` reads the same owner per file (`loadProjectRulePolicy`),
	// which keeps the two surfaces in agreement. `ctx.projectConfig` itself is
	// untouched — thresholds and mutation flags keep their existing
	// language-root resolution. A context `createDispatchContext` built carries
	// the edited file's map (possibly empty), which that owner reuses.
	const rulePolicyRoot = ctx.projectRoot ?? ctx.cwd;
	const rulePolicy = projectRulePolicy(
		rulePolicyRoot,
		"rulePolicy" in ctx
			? { filePath: ctx.filePath, map: ctx.rulePolicy }
			: undefined,
	);
	// The output-only filter pipeline: restated-finding suppression + inline
	// `pi-lens-ignore` + agent/user dispositions + project rule policy. Applied
	// AFTER dedupe so the pi renderer, widget, and delta all see one filtered
	// set. #690: dispositions drop false-positive/suppress marks and anything
	// deferred this session (flagged marks stay; lens_diagnostics tags them at
	// render time). #1030: the disposition anchor + store MUST key off the
	// PROJECT ROOT, not ctx.cwd — the mark tool writes dispositions under
	// runtime.projectRoot, so reading from ctx.cwd (the nested language root in
	// a monorepo) opened a different diagnostic-dispositions.json and silently
	// no-op'd every mark under a nested marker.
	//
	// #1087: "silencing is not fixing" applies to the WHOLE class, not just the
	// policy member. This single pipeline is applied identically to the live set
	// AND (below) to the delta baseline, so a finding persistently dropped by
	// ANY layer — overlap, inline suppression, disposition, or policy — is
	// absent from both sides of the delta and never oscillates into `fixed`
	// (which `trackAgentFixed` would otherwise inflate forever). The stored
	// baseline remains the unfiltered `dedupedDiagnostics`, so editing a
	// project's policy/suppressions never resets or corrupts the user-authored
	// delta baseline — the filtering is re-derived on read for both sides.
	// `--lens-warnings-as-errors` (`warningsAsErrors.enabled`, user level).
	const warningsAsErrorsOn = ctx.pi.getFlag("lens-warnings-as-errors") === true;
	const warningsAsErrors = warningsAsErrorsOn
		? editedLineWarningScope(ctx)
		: undefined;
	// #5910 review (AU5ww): the warnings this dispatch may promote below, so
	// the output filter reads a mark made from their STOP row. One the delta
	// calls new is promoted on the edited lines, and one it holds back on any
	// line (`heldBackPromoted`).
	const seenBefore = warningsAsErrorsOn
		? new Set(previousBaseline?.map(crossLaneKey))
		: undefined;
	const mayPromote = (d: Diagnostic): boolean =>
		seenBefore !== undefined &&
		isPromotableWarning(d) &&
		(seenBefore.has(crossLaneKey(d)) || warningsAsErrors?.(d) === true);
	const applyOutputFilters = (diags: Diagnostic[]): Diagnostic[] => {
		// #5044: inline comments and dispositions belong to the file a finding
		// NAMES, not the edited one (see `applyFindingPolicyByOwner`).
		// The STOP block renders `L<n>: <message>` with no tool (and often the
		// rule folded into the message), so a mark made from it carries no tool
		// and may carry no rule: accept the same spellings the turn-end re-serve
		// of that block accepts (#3246), or the live block re-reports a finding
		// the agent already marked. The block shows blockers only, so only a
		// blocker takes those spellings; any other finding keeps its own
		// identity, or a tool-less weak mark would hide it at any line (#5711
		// review r1 F1). A warning this dispatch may promote takes them too,
		// matched as a blocker is: only by the strict anchor of its own line.
		const { disposed: disposition } = applyFindingPolicyByOwner(diags, {
			cwd: rulePolicyRoot,
			filePath: ctx.filePath,
			content: fileContent,
			policyMap: undefined,
			identities: (d) => {
				if (d.semantic === "blocking") return inlineBlockerIdentities(d);
				const own = {
					tool: d.tool,
					...(d.rule !== undefined && { rule: d.rule }),
				};
				if (!mayPromote(d)) return [own];
				return [
					own,
					...inlineBlockerIdentities(d).map((identity) => ({
						...identity,
						asBlocker: true as const,
					})),
				];
			},
		});
		return suppressRestatedFindings(
			applyRulePolicy(disposition, rulePolicy, {
				root: rulePolicyRoot,
				filePath: ctx.filePath,
			}),
		);
	};
	const reportable = applyOutputFilters(dedupedDiagnostics);
	let visibleDiagnostics = reportable;
	// #6636: the rows the delta decides on. Errors, tool faults and what a
	// promotion below may raise to a blocker go on as they are.
	const isNote = (d: Diagnostic): boolean =>
		(d.semantic === "warning" || d.semantic === "none") &&
		d.runnerFault !== true &&
		!isReportedError(d) &&
		!blocksAsClassMember(d) &&
		!(isPromotableWarning(d) && warningsAsErrors?.(d) === true);
	const stamped = new Map(
		(ctx.deltaMode ? stampRows(reportable, ctx) : []).map((d, i) => [
			reportable[i] as Diagnostic,
			d,
		]),
	);
	const noteKey = (d: Diagnostic): string | undefined =>
		isNote(d) ? movedKey(stamped.get(d) ?? d) : undefined;
	let heldBackNotes: Diagnostic[] = [];
	/** #6636: the held notes nobody can call new or old, unlike the old ones. */
	let unknownNotes: Diagnostic[] = [];
	let resolvedCount = 0;
	// #4484 r2: what this observation still holds that neither delivers nor
	// enters the record alone. An edit-range gate decides delivery only, so the
	// blocking findings it withheld (through the same output filters) keep a
	// recorded blocker of the same identity pending. They stay out of the
	// baseline and the delta.
	const stillObserved: Diagnostic[] =
		outOfEditScope.length > 0
			? applyOutputFilters(outOfEditScope).flatMap((d) =>
					d.semantic === "blocking" ? [d] : [],
				)
			: [];
	// #4484: the delta decides only what the agent is told is NEW, never
	// whether a blocker is still pending. The blocking findings it holds back
	// as already seen are still in this observation, so they go back beside
	// the delta: the inline-blocker record, the store and the commit gate read
	// them, and the record clears only when they and the delta's blockers are
	// both gone.
	let heldBackBlockers: Diagnostic[] = [];
	let heldBackPromoted: Diagnostic[] = [];
	if (ctx.deltaMode && previousBaseline) {
		// Silencing a rule is not fixing it. The stored baseline is deliberately
		// unfiltered (below), so compare against a fully-filtered view of it
		// through the SAME pipeline — otherwise every persistently-suppressed
		// finding sits in `fixed` on every dispatch and inflates the agent's
		// resolved tally (trackAgentFixed) forever. Only `fixed` changes:
		// filtered-out ids are absent from `after` either way.
		//
		// #4629: the id alone is one lane's name for a finding. The baseline keeps
		// the language server's copy of a finding both lanes reported, so when that
		// lane goes silent, the CLI's copy of the unchanged finding carries another
		// id. `crossLaneKey` is the identity the dedupe merged the two copies on, so
		// a copy that another tool reports under it is the same finding, and the
		// delta calls it neither new nor fixed. Two ids of one tool stay apart.
		const filtered = filterDelta(
			visibleDiagnostics,
			applyOutputFilters(previousBaseline),
			{
				key: crossLaneKey,
				lane: (d) => d.tool,
				restates: reportsSameProblem,
				// #6590: a server finding a lint copy stood for last time is not
				// new when the linter says nothing this time. A blocking one is,
				// and so is a lint copy: the pending record names a blocker by
				// tool and rule, so holding it back would drop the blocker.
				takesOver: (d) => d.tool === "lsp" && d.semantic !== "blocking",
				movedKey: (d) =>
					!stamped.has(d) || d.semantic === "blocking"
						? movedKey(stamped.get(d) ?? d)
						: noteKey(d),
				lineHash: (d) => (stamped.get(d) ?? d).lineHash,
				line: (d) => d.line,
				written: (d) => writtenLine(d, ctx),
			},
		);
		const split = withoutUnknownNotes(filtered.new, isNote, place, look);
		const fresh = split.kept;
		unknownNotes = split.unknown;
		const isNew = new Set(fresh);
		heldBackNotes = visibleDiagnostics.filter(
			(d) => d.semantic !== "blocking" && !isNew.has(d),
		);
		heldBackBlockers = visibleDiagnostics.filter(
			(d) => d.semantic === "blocking" && !isNew.has(d),
		);
		// #4484 r2: an unused value is a blocker only while the delta calls it
		// new. Held back as already seen, it is still observed, promoted as it
		// was when it was recorded, so the record keeps it pending. #5416: so is
		// a class member the merge below raised. #5812 r7: apart from
		// `stillObserved`, whose source withheld a blocker it still reports.
		// Under `--lens-warnings-as-errors` a warning held back as already seen
		// is promoted on any line, whatever lines this write named: it keeps a
		// blocker pending only where the write that introduced it recorded one
		// (`carryRecordedBlockers`).
		const heldBackWarnings = warningsAsErrorsOn;
		heldBackPromoted = promoteDeltaFindingsToBlockers(
			visibleDiagnostics.flatMap((d) =>
				!isNew.has(d) &&
				d.semantic !== "blocking" &&
				(isUnusedValueDiagnostic(d) ||
					blocksAsClassMember(d) ||
					(heldBackWarnings && isPromotableWarning(d)))
					? [d]
					: [],
			),
			{ unused: true, ...(heldBackWarnings && { warnings: () => true }) },
		).map(withClassSeverity);
		visibleDiagnostics = promoteDeltaFindingsToBlockers(fresh, {
			unused: true,
			warnings: warningsAsErrors,
		});
		resolvedCount = filtered.fixed.length;
	} else {
		if (ctx.deltaMode) {
			// #6636: the file's first dispatch. The linters' run before the edit
			// stands for the snapshot, by line text only: a note at an old one's
			// place on other text is on a line the edit wrote.
			const split = withoutUnknownNotes(
				notInLook(visibleDiagnostics, look, noteKey, (d) =>
					writtenLine(d, ctx),
				),
				isNote,
				place,
				look,
			);
			unknownNotes = split.unknown;
			const isNew = new Set(split.kept);
			heldBackNotes = visibleDiagnostics.filter((d) => !isNew.has(d));
			visibleDiagnostics = visibleDiagnostics.filter((d) => isNew.has(d));
		}
		// No snapshot this dispatch (the file's first this session, or
		// `--no-delta`): the edited lines alone decide what is raised. A new
		// unused value is raised only by the delta, as before.
		if (warningsAsErrors)
			visibleDiagnostics = promoteDeltaFindingsToBlockers(visibleDiagnostics, {
				unused: false,
				warnings: warningsAsErrors,
			});
	}

	let warningsPromoted = 0;
	for (const d of visibleDiagnostics)
		if (d.promotionNote === WARNINGS_AS_ERRORS_PROMOTION_NOTE)
			warningsPromoted++;

	// #4483: a blocking linter finding the file held before its first edit
	// this session (the seed `tool_call` captured) is pre-existing: not a
	// blocker, not held back, reported on its own. Matched by identity and
	// line text, so it stays pre-existing when lines move; the seed shrinks to
	// what this run still observes, or keeps entries of runners with no verdict.
	// One whose origin nobody knows stays a blocker, and says so.
	const originText = ctx.facts.getFileFact<string>(
		ctx.filePath,
		"file.content",
	);
	let preEditSeed = false;
	let preExisting: Diagnostic[] = [];
	if (ctx.deltaMode && baselinePathSafe && originText !== undefined) {
		// #5416: and a class member the merge below would raise, so the seed
		// holds it before the raise can block on it.
		const rows = [
			...visibleDiagnostics.filter(
				(d) => d.semantic === "blocking" || blocksAsClassMember(d),
			),
			...heldBackBlockers,
		];
		const origins = takeOrigins(ctx.facts, ctx.filePath, {
			rows,
			lines: originText,
			answered: new Set(
				[...answeredRunnerIds].filter((id) => !inconclusiveRunnerIds.has(id)),
			),
			ranges: ctx.modifiedRanges,
			// G3 (PR #5909 verify): a seeded warning this dispatch left advisory,
			// or held back, is still reported, so its entry stays.
			reported: [
				...[
					...visibleDiagnostics,
					// With a snapshot, `heldBackPromoted` has them.
					...(previousBaseline ? [] : heldBackNotes),
				].flatMap((d) => (isPromotableWarning(d) ? [d] : [])),
				...heldBackPromoted,
			],
		});
		preEditSeed = origins.asked;
		preExisting = rows.filter((d) => origins.old.has(d));
		const notOld = (from: Diagnostic[]) =>
			from.flatMap((d) =>
				origins.old.has(d) ? [] : [withUnknownOrigin(d, origins)],
			);
		visibleDiagnostics = notOld(visibleDiagnostics);
		heldBackBlockers = notOld(heldBackBlockers);
	}
	visibleDiagnostics = mergeFindingClasses(visibleDiagnostics, preExisting);

	// #6625: the delta decides whether a warning is told, never whether an
	// error is. #6776: neither does an edit-range gate. A blocker it withheld is
	// told as an error that does not block; the pipeline drops one a record
	// holds. Nobody saw the old bytes for it, so it is not called old.
	const openErrors = [
		...place({
			status: "succeeded",
			semantic: "warning",
			diagnostics: reportable.filter(
				(d) => isReportedError(d) && d.semantic !== "blocking",
			),
		}).diagnostics,
		...dedupeOverlappingDiagnostics(stillObserved),
	];

	// Persist full current snapshot for next run (not delta-filtered subset).
	// Gated on `baselinePathSafe` too: a non-absolute `ctx.filePath` already
	// skipped the read above (the degradation record fired there), and writing
	// under that same unreachable key here would just seed a baseline no real
	// reader (always absolute) could ever read back.
	if (ctx.deltaMode && baselinePathSafe && !ctx.readOnlyDelta)
		ctx.facts.setBoundedSessionFact(
			baselineAbsKey,
			stampRows(dedupedDiagnostics, ctx),
		);
	if (
		!ctx.readOnlyDelta &&
		(ctx.deltaMode || ctx.preEditCapture) &&
		baselinePathSafe
	) {
		const thisLook: EarlierLook = {
			runnerIds: answerKindRunnerIds,
			serverIds: new Set([...answeredServerIds.values()].flat()),
			silentServerIds: inconclusiveServerIds,
			...(ctx.preEditCapture && {
				rows: stampRows(dedupedDiagnostics, ctx),
			}),
		};
		ctx.facts.setBoundedSessionFact(earlierLookFactKey(ctx.filePath), thisLook);
	}

	// Categorize results
	const blockers = visibleDiagnostics.filter((d) => d.semantic === "blocking");
	const warnings = visibleDiagnostics.filter(
		(d) => d.semantic === "warning" || d.semantic === "none",
	);
	const fixedItems = visibleDiagnostics.filter((d) => d.semantic === "fixed");

	// Append fixed and fixable diagnostics to the persistent worklog, attributed
	// to the runtime's active model/provider when known (#1448).
	const worklogIdentity = {
		model: ctx.telemetryModel,
		provider: ctx.telemetryProvider,
	};
	if (fixedItems.length > 0) {
		import("../fix-worklog.js")
			.then(({ appendToWorklog }) => {
				appendToWorklog(ctx.cwd, fixedItems, true, worklogIdentity);
			})
			.catch(() => {});
	}
	const fixableWarnings = warnings.filter((d) => d.fixable);
	if (fixableWarnings.length > 0) {
		import("../fix-worklog.js")
			.then(({ appendToWorklog }) => {
				appendToWorklog(ctx.cwd, fixableWarnings, false, worklogIdentity);
			})
			.catch(() => {});
	}

	const inlineBlockers = blockers;
	const inlineFixed = fixedItems;
	const {
		notice: coverageNotice,
		verdict,
		coverage,
		scanners,
	} = buildCoverageNotice(
		ctx,
		runnerLatencies,
		options?.dedupeCoverageNotice ?? true,
	);

	// The write pipeline can summarize warnings when the dispatcher has no
	// inline output. The full warnings remain available through lens_diagnostics.
	const blockerOutput = formatDiagnostics(
		inlineBlockers,
		"blocking",
		undefined,
		{ editedFile: ctx.filePath, root: ctx.projectRoot ?? ctx.cwd },
	);
	let output = blockerOutput;
	output += formatDiagnostics(inlineFixed, "fixed");
	// #4638 r3 (N2): findings a runner withheld on purpose are named on the same
	// inline channel as the coverage notice, never left to the ledger alone.
	const withheldMessages = [
		...new Set(runnerLatencies.flatMap((r) => r.withheldNotice ?? [])),
	];
	const withheldNotice: Diagnostic | undefined =
		withheldMessages.length > 0
			? {
					id: `withheld-compile:${ctx.kind}:${path.basename(ctx.filePath)}`,
					message: withheldMessages.join("\n"),
					filePath: ctx.filePath,
					severity: "warning",
					semantic: "warning",
					tool: "pi-lens",
				}
			: undefined;
	const inlineNotices = [
		...(coverageNotice
			? [{ ...coverageNotice, coverageNotice: true as const }]
			: []),
		...(withheldNotice
			? [{ ...withheldNotice, coverageNotice: true as const }]
			: []),
	];
	if (inlineNotices.length > 0) {
		output += formatDiagnostics(inlineNotices, "warning", inlineNotices.length);
		warnings.push(...inlineNotices);
	}
	const pendingRunners = runnerLatencies
		.filter((runner) => runner.status === "pending")
		.map((runner) => runner.runnerId);
	if (pendingRunners.length > 0) {
		output += `\n⏳ Pending runners (reported at turn end): ${pendingRunners.join(", ")}\n`;
	}

	// Generate and store latency report
	const overallEnd = Date.now();
	const latencyReport: DispatchLatencyReport = {
		filePath: ctx.filePath,
		fileKind: ctx.kind,
		overallStartMs: _overallStart,
		overallEndMs: overallEnd,
		totalDurationMs: overallEnd - _overallStart,
		runners: runnerLatencies,
		stoppedEarly: stopped,
		totalDiagnostics: visibleDiagnostics.length,
		blockers: blockers.length,
		warnings: warnings.length,
	};

	// Store for later analysis
	latencyReports.push(latencyReport);

	// Keep only last 100 reports to prevent memory bloat
	if (latencyReports.length > 100) {
		latencyReports.shift();
	}

	// Runner latencies already logged immediately after execution (line ~329)
	// The runnerLatencies array is stored in latencyReport for aggregate analysis
	// No need to log again here - would create duplicates in the log

	// Log summary to latency log only (not console - avoid noise)
	const sumMs = runnerLatencies.reduce((s, r) => s + r.durationMs, 0);
	const wallClockMs = latencyReport.totalDurationMs;
	const runnerMetadata = runnerLatencies.map((r) => {
		const row: {
			id: string;
			startedAt: string;
			duration: number;
			status: RunnerLatency["status"];
			skipReason?: RunnerSkipReason;
			inconclusiveReason?: RunnerLatency["inconclusiveReason"];
		} = {
			id: r.runnerId,
			startedAt: new Date(r.startTime).toISOString(),
			duration: r.durationMs,
			status: r.status,
		};
		if (r.skipReason !== undefined) row.skipReason = r.skipReason;
		if (r.inconclusiveReason !== undefined)
			row.inconclusiveReason = r.inconclusiveReason;
		return row;
	});
	logLatency({
		type: "tool_result",
		filePath: ctx.filePath,
		durationMs: wallClockMs,
		wallClockMs,
		sumMs,
		parallelGainMs: Math.max(0, sumMs - wallClockMs),
		result: "dispatch_complete",
		metadata: {
			runners: runnerMetadata,
			totalDiagnostics: visibleDiagnostics.length,
			blockers: blockers.length,
			// #2489 round 2: distinguishes a delta baseline HIT (a prior snapshot
			// was read for this file this session) from a MISS (first dispatch, or
			// the non-absolute-path guard above skipped the read) — `dispatch_start`
			// (above, `metadata: { groupCount, kind, runners }`) fires before the
			// baseline read ever runs and cannot carry either value.
			baselineHit: previousBaseline !== undefined,
			baselineWarningCount,
			// #4484: blockers still observed that the delta did not call new.
			heldBackBlockers: heldBackBlockers.length,
			// #6636: warnings the file holds that the delta does not call new.
			heldBackNotes: heldBackNotes.length,
			// #4483: whether a pre-edit seed was read, and the blocking linter
			// findings it reported as pre-existing.
			preEditSeed,
			preExisting: preExisting.length,
			...(ctx.preEditCapture && { preEditCapture: true }),
			// #4484 r2: findings that only keep a recorded blocker pending, and
			// the sources whose silence is no evidence.
			stillObserved: stillObserved.length,
			heldBackPromoted: heldBackPromoted.length,
			// The warnings `--lens-warnings-as-errors` raised to blockers here.
			warningsPromoted,
			inconclusiveRunners: inconclusiveRunnerIds.size,
			inconclusiveServers: inconclusiveServerIds.size,
		},
	});

	return {
		latencyReport,
		diagnostics: visibleDiagnostics,
		blockers,
		warnings,
		baselineWarningCount,
		fixed: fixedItems,
		resolvedCount,
		output,
		blockerOutput,
		hasBlockers: blockers.length > 0,
		...(heldBackBlockers.length > 0 && { heldBackBlockers }),
		...(heldBackNotes.length > 0 && { heldBackNotes }),
		// Hints and info rows are never sent inline, so only a warning counts.
		unknownWarnings: unknownNotes.filter(isPromotableWarning).length,
		...(preExisting.length > 0 && { preExisting }),
		...(openErrors.length > 0 && { openErrors }),
		...(stillObserved.length > 0 && { stillObserved }),
		...(heldBackPromoted.length > 0 && { heldBackPromoted }),
		...(editScopedRunnerIds.some((id) => !voidedCovers.has(id)) && {
			editScopedRunnerIds: editScopedRunnerIds.flatMap((id) =>
				voidedCovers.has(id) ? [] : [id],
			),
		}),
		...((inconclusiveRunnerIds.size > 0 || inconclusiveServerIds.size > 0) && {
			inconclusiveSources: {
				runnerIds: [...inconclusiveRunnerIds],
				serverIds: [...inconclusiveServerIds],
				collectLaterRunnerIds: [...collectLaterRunnerIds],
				...(answeredServerIds.size > 0 && { answeredServerIds }),
				...(scanners && { scanners }),
			},
		}),
		verdict,
		...(coverage !== undefined && { coverage }),
	};
}

// --- Run Single Runner ---

/** Maximum wall-clock time a single runner may take before we abort it. */
const RUNNER_TIMEOUT_MS = RUNTIME_CONFIG.dispatch.runnerTimeoutMs;

function looksLikeDiagnosticCodePath(value: string): boolean {
	if (!value) return false;
	const text = value.trim();
	if (!text) return false;
	const base = path.basename(toPosix(text));
	if (/^lsp:\d+(?::\d+)?$/i.test(text) || /^lsp:\d+(?::\d+)?$/i.test(base)) {
		return true;
	}
	if (/^similarity[-:]/i.test(text) || /^similarity[-:]/i.test(base)) {
		return true;
	}
	if (
		/^[a-z-]+:\d+(?::\d+)?$/i.test(text) ||
		/^[a-z-]+:\d+(?::\d+)?$/i.test(base)
	) {
		return true;
	}
	return false;
}

function normalizeDiagnosticFilePath(
	ctx: DispatchContext,
	rawPath?: string,
): string {
	if (typeof rawPath === "string" && looksLikeDiagnosticCodePath(rawPath)) {
		ctx.log(
			`runner path normalization: ignored diagnostic code-like path '${rawPath}', using current file`,
		);
		return resolveRunnerPath(ctx.cwd, ctx.filePath);
	}

	return resolveRunnerPath(ctx.cwd, rawPath || ctx.filePath);
}

/**
 * The `failureKind` of a failed run, for the latency.log runner row (#3796).
 * Inline and collect-later rows share it, so the log analyzer reads one place.
 */
function failureRowMetadata(result: RunnerResult):
	| Partial<{
			failureKind: string;
			failureMessage: string | undefined;
			inconclusive: true;
	  }>
	| undefined {
	// #4522 T3: an inconclusive run says so on its row even when it succeeded
	// (detekt exit 1 with warning findings), so latency.log shows a partial read.
	const inconclusive =
		result.inconclusive === true ? { inconclusive: true as const } : {};
	if (result.status === "failed" && result.failureKind) {
		return {
			failureKind: result.failureKind,
			failureMessage: result.failureMessage,
			...inconclusive,
		};
	}
	return result.inconclusive === true ? inconclusive : undefined;
}

/**
 * Record one finished runner run against the observed tier: the latency
 * observation itself, one `runner_collect_later_tier_flip` row when it moved
 * the runner's tier, and one `runner-collect-later` count while it is (still)
 * slow. Shared by the collect-later run and the inline run.
 */
function observeRunnerTier(options: {
	filePath: string;
	projectRoot: string;
	runnerId: string;
	observedTier: CollectLaterTier;
	durationMs: number;
	result: RunnerResult;
}): void {
	const { filePath, projectRoot, runnerId, observedTier, durationMs } = options;
	const tier = observeRunnerLatency({
		projectRoot,
		runnerId,
		durationMs,
		timedOut: options.result.failureKind === "timeout",
	});
	if (tier !== observedTier) {
		logLatency({
			type: "phase",
			filePath,
			phase: "runner_collect_later_tier_flip",
			durationMs: 0,
			metadata: { runnerId, from: observedTier, to: tier, projectRoot },
		});
	}
	if (tier === "collect-later") {
		incrementDegradationCount({
			kind: "runner-collect-later",
			subject: `${projectRoot}:${runnerId}`,
			reason: `observed ${durationMs}ms, threshold ${COLLECT_LATER_THRESHOLD_MS}ms`,
		});
	}
}

/** What a run that outlived its dispatch is about: the evidence at its start. */
interface LateRunTarget {
	ctx: DispatchContext;
	semantic: OutputSemantic;
	markedAtMs: number;
	/** The delta answer from the evidence the run started with. */
	place: (result: RunnerResult) => RunnerResult;
	/**
	 * #6523 F8: the first pre-skip delta answer pinned per file while the one
	 * retry is pending. Carried by the retry target; released with it.
	 */
	pins?: Map<string, (result: RunnerResult) => RunnerResult>;
}

/** Keep a file's first pre-skip pin across retargets of one pending retry. */
function pinRetryTarget(
	runnerId: string,
	target: LateRunTarget,
	previous?: LateRunTarget,
): LateRunTarget {
	if (previous) {
		const previousRoot = normalizeMapKey(
			previous.ctx.projectRoot ?? previous.ctx.cwd,
		);
		const nextRoot = normalizeMapKey(target.ctx.projectRoot ?? target.ctx.cwd);
		// #6523 r12: a reservation keeps the root it was announced for. Taking
		// another root's target would run the retry on that root's file while it
		// still waits on this root's queue, so two of the runner's children could
		// run at once there; the other root's edit keeps its own dispatch.
		if (previousRoot !== nextRoot) {
			recordDegradationOnce({
				kind: "runner-timeout-retry",
				subject: `${runnerId}:kept-root`,
				reason:
					"a write in another project root did not take the reserved retry",
			});
			return previous;
		}
	}
	const pins =
		previous?.pins ?? new Map<string, (result: RunnerResult) => RunnerResult>();
	const place = extendLateDeltaAnswer(
		pins.get(target.ctx.filePath),
		target.place,
	);
	pins.set(target.ctx.filePath, place);
	return { ...target, place, pins };
}

const RETRY_PENDING_NOTE =
	"Timed out; one background retry is pending. This file is not checked.";
const RETRY_EXHAUSTED_NOTE =
	"Timed out again; skipping this runner for this session. This file is not checked.";

/**
 * #6520: hand a result no dispatch is waiting for to the turn-end store, with
 * the stamp of the run that produced it, so a newer edit drops it as stale.
 */
function publishLateResult(
	target: LateRunTarget,
	runnerId: string,
	result: RunnerResult,
): void {
	const { ctx, markedAtMs } = target;
	deferRunnerFindings({
		filePath: ctx.filePath,
		cwd: ctx.cwd,
		projectRoot: ctx.projectRoot ?? ctx.cwd,
		runnerId,
		markedAtMs,
		...(ctx.writeIndex !== undefined && { writeIndex: ctx.writeIndex }),
		promise: Promise.resolve(
			target.place(attributeGeneratedResult(ctx, result)),
		),
		...(ctx.sessionGeneration && { session: ctx.sessionGeneration }),
		...(ctx.sessionId !== undefined && { sessionId: ctx.sessionId }),
	});
}

function normalizeRunnerResult(
	ctx: DispatchContext,
	result: RunnerResult,
	defaultSemantic: OutputSemantic,
): RunnerResult {
	return {
		...result,
		diagnostics: result.diagnostics.map((d) => ({
			...d,
			filePath: normalizeDiagnosticFilePath(ctx, d.filePath),
		})),
		semantic: result.semantic ?? defaultSemantic,
	};
}

function recordTimeoutRetry(runnerId: string, stage: string): void {
	recordDegradationOnce({
		kind: "runner-timeout-retry",
		subject: `${runnerId}:${stage}`,
		reason: `background retry ${stage} after a spawn timeout`,
	});
}

/** A retry that checked nothing, in the words the agent reads. */
function retryGap(ctx: DispatchContext, why: string): RunnerResult {
	return {
		status: "failed",
		diagnostics: [],
		semantic: "warning",
		failureKind: "timeout",
		failureMessage: `${toRunnerDisplayPath(ctx.cwd, ctx.filePath)}: ${why} This file is not checked.`,
		timeoutRetry: "gap",
	};
}

/** Run the reserved retry; every answer but a verdict is a gap with a reason. */
async function attemptTimeoutRetry(
	runner: RunnerDefinition,
	target: LateRunTarget,
	retry: SpawnTimeoutRetry<LateRunTarget>,
	retryOf: SpawnCooldownIdentity,
): Promise<RunnerResult> {
	const { ctx, markedAtMs } = target;
	const gap = (why: string) => retryGap(ctx, why);
	const signal = getAmbientAbortSignal();
	try {
		const stat = fs.statSync(ctx.filePath, { throwIfNoEntry: false });
		if (!stat) return gap("Timed out; the file was deleted before the retry.");
		const facts = { mtimeMs: stat.mtimeMs, referenceMs: markedAtMs };
		if (freshnessFromMtime(facts).verdict !== "fresh")
			return gap(
				"Timed out; the file changed before the retry, so it did not run.",
			);
		// A first run's admission checks, read now (#6520).
		const root = ctx.projectRoot ?? ctx.cwd;
		const policy = resolveDispatchPolicyConfigForFile(ctx.filePath, root);
		if (disabledRunnerIdsFor(policy)?.has(runner.id))
			return gap(
				"Timed out; no retry ran: the runner is disabled by configuration.",
			);
		if (
			isUnconfiguredLinter(configuredLintFor(policy, ctx.filePath), runner.id)
		)
			return gap(
				"Timed out; no retry ran: another linter is configured for this language.",
			);
		recordTimeoutRetry(runner.id, "started");
		const result = await runRunner(ctx, runner, target.semantic, {
			holdFlightUntilSettled: true,
			retry,
			retryOf,
		});
		if (hasUsableResult(result) && result.inconclusive !== true)
			return { ...result, timeoutRetry: true };
		const notFinished = (why: string): RunnerResult => {
			const unanswered = gap(why);
			return result.diagnostics.length > 0
				? { ...unanswered, diagnostics: result.diagnostics }
				: unanswered;
		};
		if (result.failureMessage === RETRY_EXHAUSTED_NOTE)
			return notFinished(
				"Timed out again; skipping this runner for this session.",
			);
		const skip = result.skipReason && SKIP_REASON_PHRASE[result.skipReason];
		const why = signal?.aborted
			? "it was aborted"
			: (result.failureMessage ?? skip ?? "it reached no verdict");
		return notFinished(`The retry did not finish: ${why}.`);
	} catch (error) {
		const why = String(error).slice(0, 120);
		recordDegradationOnce({
			kind: "runner-timeout-retry",
			subject: `${runner.id}:errored`,
			reason: why,
		});
		return gap(`The retry could not start: ${why}.`);
	}
}

/**
 * #6520: queue the one retry behind every run of this runner, so it starts
 * only after the timed-out child is torn down. `run` is the one place a retry
 * ends: a live session gets one outcome for the announced file (and one for
 * the newer file it moved to), a gone session gets nothing.
 */
function queueTimeoutRetry(
	runner: RunnerDefinition,
	retry: SpawnTimeoutRetry<LateRunTarget>,
	announced: LateRunTarget,
	firstRun: SpawnCooldownIdentity,
): void {
	const { ctx } = announced;
	recordTimeoutRetry(runner.id, "reserved");
	const run = async (): Promise<RunnerResult> => {
		const target = startSpawnTimeoutRetry(retry);
		if (!target) return DROPPED_BY_RESET;
		if (target.ctx.filePath !== ctx.filePath) {
			const to = toRunnerDisplayPath(ctx.cwd, target.ctx.filePath);
			const gap = retryGap(ctx, `Timed out; the retry moved to ${to}.`);
			publishLateResult(announced, runner.id, gap);
		}
		const result = await attemptTimeoutRetry(runner, target, retry, firstRun);
		const recovered = result.timeoutRetry === true;
		settleSpawnTimeoutRetry(retry, recovered, firstRun);
		recordTimeoutRetry(runner.id, recovered ? "recovered" : "exhausted");
		publishLateResult(target, runner.id, result);
		return result;
	};
	void runCollectLater({
		projectRoot: ctx.projectRoot ?? ctx.cwd,
		runnerId: runner.id,
		// Its own queue slot: a queued write's rerun of this file keeps its own.
		filePath: `${ctx.filePath}\0retry`,
		start: run,
	}).promise;
}

async function runRunner(
	ctx: DispatchContext,
	runner: RunnerDefinition,
	defaultSemantic: OutputSemantic,
	options: {
		holdFlightUntilSettled?: boolean;
		/** The dispatch an inline claim belongs to (#5547 F7). */
		dispatch?: DispatchContext;
		/** #6520: this run is the reserved retry; it passes the cooldown. */
		retry?: SpawnTimeoutRetry<LateRunTarget>;
		/** #6520: the identity of the run `retry` follows. */
		retryOf?: SpawnCooldownIdentity;
		/** #6625: the delta answer pinned by the collect-later dispatch. */
		place?: (result: RunnerResult) => RunnerResult;
	} = {},
): Promise<RunnerResult> {
	const startedAtMs = Date.now();
	// Only a post-write dispatch has a turn end to deliver a later answer to.
	const postWrite = ctx.writeIndex !== undefined;
	const target: LateRunTarget = {
		ctx,
		semantic: defaultSemantic,
		markedAtMs: startedAtMs,
		// Pinned to the evidence this run started with, never a later edit's.
		place:
			options.place ??
			(postWrite
				? lateDeltaAnswer(ctx, runner.id, deltaBaselineFactKey(ctx.filePath))
				: (result) => result),
	};
	// #5413: a runner whose own spawn timed out this session is not run again,
	// not even for its availability probe: a wedged binary does not heal between
	// edits. "Not checked", never clean; the skip is recorded once per session.
	if (!options.retry && isInSpawnTimeoutCooldown(runner.id)) {
		if (postWrite)
			retargetSpawnTimeoutRetry(
				ctx.sessionId ?? "",
				runner.id,
				(previous: unknown) =>
					pinRetryTarget(runner.id, target, previous as LateRunTarget),
			);
		recordDegradationOnce({
			kind: "runner-spawn-timeout-cooldown",
			subject: runner.id,
			reason: "skipped: its spawn timed out earlier this session",
		});
		return skipped("paused-after-timeout");
	}
	const timeoutMs = Math.max(
		runner.timeoutMs ?? RUNNER_TIMEOUT_MS,
		getRunnerTimeoutFloorMs(),
	);
	// #1723: mark this runner as the in-flight phase for the WHOLE race below,
	// not just the runner's own promise — a synchronous CPU hog inside
	// `runner.run` (ast-grep-napi, tree-sitter, …) blocks the event loop before
	// it ever gets to log its own completion, so `recentPhases` (which only
	// records FINISHED phases) can't name it. `phaseFinished` clears on every
	// exit from this race (success, runner error, or timeout) via try/finally,
	// so a `loop_block` sampled after this call returns never sees a stale
	// pointer. See `phaseStarted`'s doc comment for the identity-token
	// reasoning and the cost note (negligible next to a runner invocation).
	const phaseToken = phaseStarted(runner.id);
	let childTimedOut = false;
	let reserved: SpawnTimeoutRetry<LateRunTarget> | undefined;
	// Reserves before any await, the moment the child's own budget expires.
	const onTimeout = (): boolean => {
		// #6520: a gone session reserves nothing and cools down nothing.
		if (ctx.sessionGeneration?.isCurrent() === false) return false;
		childTimedOut = true;
		if (postWrite)
			reserved ??= reserveSpawnTimeoutRetry(
				ctx.sessionId ?? "",
				runner.id,
				pinRetryTarget(runner.id, target),
			);
		return true;
	};
	let announced = false;
	// A child timeout that left no usable result says what happens next, on the
	// inline notice channel and in the turn-end failure note.
	const noteTimeout = (run: RunnerResult): RunnerResult => {
		const result: RunnerResult =
			childTimedOut && !hasUsableResult(run)
				? { ...run, spawnTimedOut: true }
				: run;
		const note = options.retry
			? RETRY_EXHAUSTED_NOTE
			: reserved && RETRY_PENDING_NOTE;
		if (!childTimedOut || !note || hasUsableResult(result)) return result;
		announced = true;
		return {
			status: "failed",
			diagnostics: result.diagnostics,
			semantic: result.semantic,
			failureKind: "timeout",
			spawnTimedOut: true,
			failureMessage: note,
			withheldNotice: `${runner.id}: ${note}`,
		};
	};
	try {
		// `withBudget` settles `undefined` when the budget lapses; boxing the
		// runner's value tells that apart from a runner that resolved nothing.
		// The message keeps the words `failureKind` is classified from below.
		// #5413: every spawn the runner reaches arms ITS cooldown on a timeout.
		const identity: SpawnCooldownIdentity = {
			tool: runner.id,
			subject: runner.id,
			phase: "lint",
			onTimeout,
			...(options.retryOf && { retryOf: options.retryOf }),
		};
		const runnerPromise = spawnCooldownScope
			.run(identity, () => runner.run(ctx))
			.then((value) => ({ value }));
		void Promise.allSettled([runnerPromise]).then(([run]) => {
			if (!reserved) return;
			if (
				!announced &&
				run.status === "fulfilled" &&
				hasUsableResult(run.value.value)
			)
				settleSpawnTimeoutRetry(reserved, false);
			else queueTimeoutRetry(runner, reserved, target, identity);
		});
		// Claim before the first await: concurrent first writes must see this run,
		// even before its budget observation promotes it to collect-later (#5547).
		if (ctx.writeIndex !== undefined && !options.holdFlightUntilSettled) {
			holdFlight(
				runnerFlightKey(ctx.projectRoot ?? ctx.cwd, runner.id),
				runnerPromise,
				options.dispatch,
			);
		}
		let outcome = await withBudget(runnerPromise, timeoutMs);
		if (outcome === undefined) {
			// A collect-later flight must remain occupied while its child is still
			// alive. The budget still determines the timeout result, but releasing
			// the flight at that point starts a second child on the next write
			// (#5547). Runner-owned spawn timeouts bound this wait and settle the
			// same cooldown transition as a successful runner.
			// #6520: a result that arrives after the budget is still an answer.
			if (options.holdFlightUntilSettled) {
				const [late] = await Promise.allSettled([runnerPromise]);
				// Any settled answer is handled as it would have been before the
				// deadline: a retry still turns a failed, non-usable result into a
				// gap that keeps its partial findings, never a verdict.
				if (late.status === "fulfilled") outcome = late.value;
			} else if (postWrite) {
				// A late rejection reached no result, so there is nothing to tell.
				void Promise.allSettled([runnerPromise]).then(([late]) => {
					if (late.status !== "fulfilled" || !hasUsableResult(late.value.value))
						return;
					const lateResult = normalizeRunnerResult(
						ctx,
						late.value.value,
						defaultSemantic,
					);
					publishLateResult(
						target,
						runner.id,
						identity.startRefused && lateResult.diagnostics.length === 0
							? skipped("trust-refused")
							: lateResult,
					);
				});
			}
			if (outcome === undefined)
				throw new Error(`Runner ${runner.id} timed out after ${timeoutMs}ms`);
		}
		const result = outcome.value;
		// The spawn seam refused this runner's tool. Each runner reads a failed
		// start its own way (a fault, a "could not run" finding, an empty list),
		// so the reason is stated here once. Findings it reached without the tool
		// are kept.
		if (identity.startRefused && result.diagnostics.length === 0)
			return skipped("trust-refused");

		return noteTimeout(
			normalizeRunnerResult(ctx, outcome.value, defaultSemantic),
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const failureKind = message.includes("timed out") ? "timeout" : "exception";
		// #5097: a caller's abort (Esc) releases the runner from a shared probe by
		// rejecting. The runner was cancelled, not broken: a skip that reached no
		// verdict. Any other error, a timeout included, stays a failure.
		if (isCallerRelease(error)) {
			return noteTimeout({
				status: "skipped",
				diagnostics: [],
				semantic: "none",
				inconclusive: true,
			});
		}
		ctx.log(`Runner ${runner.id} failed: ${error}`);
		return noteTimeout({
			status: "failed",
			diagnostics: [],
			semantic: defaultSemantic,
			failureKind,
			failureMessage: message.slice(0, 200),
		});
	} finally {
		phaseFinished(phaseToken);
	}
}

// --- Simple Integration Helper ---
