/**
 * The steps the two turn-end scans of the whole project share (#6165).
 *
 * Knip (`lanes/knip.ts`) and dead code (`lanes/dead-code.ts`) read no session
 * store: each STARTS a run, awaits it under the budget the turn has left,
 * stores it and reports only what this turn's edits caused. So they are one
 * call each, not the three stages of `lane.ts`.
 */

import * as path from "node:path";
import type { CacheEntry, CacheManager } from "../cache-manager.js";
import { bounded } from "../deadline-utils.js";
import { filterFindingsByDisposition } from "../dispatch/finding-policy.js";
import {
	resolveRunnerPath,
	toRunnerDisplayPath,
} from "../dispatch/runner-context.js";
import { isHardFailureSummary } from "../hard-failure-summary.js";
import { HOOK_WALL_BUDGET_MS } from "../hook-budgets.js";
import { logLatency } from "../latency-logger.js";
import { toDisplayPath } from "../path-utils.js";
import type { ProjectCodeAdmission } from "../project-code-admission.js";
import type { ANALYZER_IDS } from "../project-diagnostics/fresh-fetch.js";
import type { ProjectDiagnostic } from "../project-diagnostics/types.js";
import type { RuntimeCoordinator } from "../runtime-coordinator.js";
import type { SessionScope } from "../session-scope.js";
import { stillReportedParked } from "./delivery-holds.js";

type AnalyzerId = (typeof ANALYZER_IDS)[number];
/**
 * The cache keys a project scan reads and writes. Each is an analyzer
 * `lens_diagnostics mode=full` reads back: a renamed id stops compiling here.
 */
export type ScanCacheKey =
	| Extract<AnalyzerId, "knip">
	| `${Extract<AnalyzerId, "dead-code">}-${string}`;

/** One rendered section, with the items a cut of it parks (#3901). */
export interface ScanSection<T> {
	tier: "blocker" | "advisory";
	family: "knip" | "dead-code";
	part: string;
	/** The files the text reports, its "and N more" rows included (#4617). */
	cites: readonly string[];
	/** Where the shown items are parked when the cap cuts the part. */
	lane: string;
	shown: readonly T[];
	isReOffer: (item: T) => boolean;
}

/** One turn end, as the composer hands it to a scan of the whole project. */
export interface ProjectScanTurn {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	dbg: (msg: string) => void;
	/** The turn_end hook's abort signal. */
	signal: AbortSignal | undefined;
	cwd: string;
	/** The files this turn edited. */
	files: readonly string[];
	/** When the turn end began to spend its budget. */
	startedAt: number;
	/** #6162: the turn only reads stored late answers and starts no scan. */
	storedLateOnly: boolean;
	/** The turn's own session scope, taken at entry (#4166, #4168 F1). */
	scope: SessionScope;
	admission: ProjectCodeAdmission;
	/** #3901: a lane's items the cap cut last turn, taken once. */
	takeParked<T>(lane: string): T[];
	/** Called per section, not returned at the end: a scan that throws later leaves the earlier sections and their holds in the turn. */
	deliver<T>(section: ScanSection<T>): void;
	recordDelta(source: string, diagnostics: ProjectDiagnostic[]): void;
}

/** What a scan's `turn_end` latency row says. */
export type ScanTurnMeta = {
	skipped?: boolean;
	/** `deferred`: the scan outlived the turn_end budget and runs on, off-hook (#3872, #4117). */
	execution?: "executed" | "cache" | "deferred";
	success?: boolean;
	totalIssues?: number;
	newIssues?: number;
	/** #3248: findings dropped by a stored disposition before rendering. */
	dispositionSuppressed?: number;
	/** Why this turn produced no delta: the states are otherwise identical. */
	reason?: string;
	/** True when a failed run left the previous good cache in place (#1467). */
	cacheKept?: boolean;
	/** The hook's own signal fired while the scan was awaited (Escape). */
	aborted?: boolean;
};

export function logScanRow(
	phase: "knip" | "dead-code" | "madge",
	root: string,
	startedAt: number,
	metadata: Record<string, unknown>,
): void {
	logLatency({
		type: "phase",
		toolName: "turn_end",
		filePath: root,
		phase,
		durationMs: Date.now() - startedAt,
		metadata,
	});
}

/** A cached scan, as far as a failed one is judged against it. */
type ScanRow = { data: { success: boolean } } | null;
type SettledScan<R> = { result: R; row: ScanRow };

/** The turn_end budget the phases before this one left. */
export function remainingTurnEndMs(turn: ProjectScanTurn): number {
	const spentMs = Date.now() - turn.startedAt;
	return Math.max(0, HOOK_WALL_BUDGET_MS.turn_end - spentMs);
}

/**
 * The last scan's row and, when it is too early to start another, why. After
 * a timeout or a kill every later turn would spend its budget on the next
 * heavy process, so that failure backs off. An availability failure
 * (`failureKind`) does not: the tool never ran, and backing off would make an
 * expiring probe verdict permanent (#1467). A scan abandoned at the budget that
 * timed out later wrote no row, so the client that saw it settle is asked as
 * well (#3872, #4117; optional: doubles).
 */
export function readScanBaseline<
	R extends { success: boolean; summary: string; failureKind?: string },
>(
	turn: ProjectScanTurn,
	cacheKey: ScanCacheKey,
	root: string,
	client: { recentHardFailure?(root: string): string | null | undefined },
): { previous: CacheEntry<R> | null; backoff: string | null } {
	const previous = turn.cacheManager.readCache<R>(cacheKey, root);
	const last = previous?.data;
	const failedHard =
		last &&
		!last.success &&
		!last.failureKind &&
		isHardFailureSummary(last.summary);
	const backoff = failedHard ? last.summary : client.recentHardFailure?.(root);
	return { previous, backoff: backoff ?? null };
}

/**
 * #4154 J1: did `analyze()` hand back a scan that was already running when the
 * lane asked at `askedAt`? The client's single flight is process-wide, so the
 * scan may be another session's, a subagent's, or a fresh fetch's: it read the
 * tree before this turn's edits and cannot cover them. `scannedAt` is the
 * initiator's read stamp, which a joiner inherits (#3600); a result without one
 * never reached a scan.
 */
export function joinedEarlierScan(
	result: { scannedAt?: string },
	askedAt: number,
): boolean {
	const { scannedAt } = result;
	return scannedAt !== undefined && Date.parse(scannedAt) < askedAt;
}

/**
 * #4154 V1: a scan's result, with the row a FAILED one is judged against: the
 * row on disk once the scan settled, not `startRow`, the one read before it
 * started. Another pi-lens process may have stored a good row meanwhile, and
 * the failure must not replace it. Only the cold path reads, through
 * `readCacheAsync`, so an inline caller's `bounded()` still covers the read.
 */
export function withRowForFailureWrite<R extends { success: boolean }>(
	turn: ProjectScanTurn,
	cacheKey: ScanCacheKey,
	root: string,
	startRow: ScanRow,
	scan: Promise<R>,
): Promise<SettledScan<R>> {
	return scan.then((result) =>
		result.success || startRow?.data.success === true
			? { result, row: startRow }
			: turn.cacheManager
					.readCacheAsync<{ success: boolean }>(cacheKey, root)
					.then((row) => ({ result, row })),
	);
}

/**
 * Await a scan for `ms`; undefined when it outlived them or the hook's signal
 * fired. The await is abandoned, never the process: the tool keeps its own
 * 30 s timeout and single-flight slot (#3872, #4117).
 */
export const awaitScan = <R>(
	turn: ProjectScanTurn,
	label: string,
	scan: Promise<SettledScan<R>>,
	ms: number,
): Promise<SettledScan<R> | undefined> =>
	bounded(scan, { ms, signal: turn.signal, hook: "turn_end", label });

/**
 * Store a finished scan. True when the good row on disk was kept instead: a
 * failed run carries no findings, and writing it evicts the last good result,
 * so every later reader serves the failure as the answer. A 194-byte "not
 * available" record replaced 149 KB of findings in every dogfood project
 * (#925, #1467).
 */
export function storeScanUnlessWorse(
	turn: ProjectScanTurn,
	cacheKey: ScanCacheKey,
	root: string,
	scan: SettledScan<{ success: boolean }>,
	...meta: [{ scanDurationMs: number }?]
): boolean {
	if (!scan.result.success && scan.row?.data.success === true) return true;
	turn.cacheManager.writeCache(cacheKey, scan.result, root, ...meta);
	return false;
}

/**
 * The file a tool or the turn's worklist named under `scanRoot`. Joined first: the runner
 * lookup alone drops a leading folder named like the root (`app/app/mod.py`).
 */
export function scannedPath(scanRoot: string, file: string): string {
	return resolveRunnerPath(scanRoot, path.resolve(scanRoot, file));
}

/**
 * A path a tool printed from `scanRoot`, as the session reads it: a scan can run
 * above the session folder, and the agent opens what the advisory says.
 */
export function sessionDisplayPath(
	cwd: string,
	scanRoot: string,
	file: string,
): string {
	return toDisplayPath(toRunnerDisplayPath(cwd, scannedPath(scanRoot, file)));
}

/** The issues `previous` did not have, in the `modified` files (resolved paths). */
export function newIssuesInFiles<T extends { file?: string }>(
	root: string,
	issues: readonly T[],
	previous: readonly T[],
	keyOf: (issue: T) => string,
	modified: ReadonlySet<string>,
): T[] {
	const previousKeys = new Set(previous.map(keyOf));
	return issues.filter(
		(issue) =>
			!previousKeys.has(keyOf(issue)) &&
			!!issue.file &&
			modified.has(scannedPath(root, issue.file)),
	);
}

/**
 * What a scan's delta tells the agent: the new issues and the ones the cap cut
 * last turn (`parked`), minus those the user marked.
 *
 * #3901: a parked item is offered again only while this scan still reports it,
 * as this scan's own record of it. It bypasses the baseline and the edited-file
 * gate: the cut turn overwrote the one and may have retired the other.
 *
 * #3248: what the agent reads passes the stored-disposition filter, keyed off
 * the lane's own `ProjectDiagnostic` adapter. The recorded delta keeps the
 * unfiltered set: its reader (`lens_diagnostics`) applies dispositions on read.
 */
export function offerScanDelta<T>(
	turn: ProjectScanTurn,
	source: "knip" | "dead-code",
	issues: { all: readonly T[]; fresh: readonly T[]; parked: readonly T[] },
	keyOf: (issue: T) => string,
	toDiagnostic: (issue: T) => ProjectDiagnostic,
) {
	const { all, fresh, parked } = issues;
	const freshKeys = new Set(fresh.map(keyOf));
	const reOffered = stillReportedParked(parked, all, keyOf, freshKeys);
	const reOfferedKeys = new Set(reOffered.map(keyOf));
	if (fresh.length > 0) turn.recordDelta(source, fresh.map(toDiagnostic));
	return {
		...filterFindingsByDisposition(
			[...fresh, ...reOffered],
			turn.cwd,
			toDiagnostic,
		),
		reOffered: reOffered.length,
		isReOffer: (issue: T) => reOfferedKeys.has(keyOf(issue)),
	};
}

/** #4617: the files the issues live in, which a no-write turn did not edit. */
export function issueFiles(
	root: string,
	issues: readonly { file?: string }[],
): string[] {
	return issues.flatMap(({ file }) => (file ? [scannedPath(root, file)] : []));
}
