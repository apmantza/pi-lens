/**
 * The turn-end DEAD-CODE lane (#6165): the per-turn scan of the non-JS/TS
 * languages (#127), what a scan that missed the budget still delivers, and the
 * 💀 section of the delta (surface `runtime-turn:dead-code-advisory`).
 *
 * Knip's contract: scan again only when this turn touched a file the client
 * owns, then tell the symbols in those files that became unused because of the
 * edit. The project-wide list stays with `lens_diagnostics`.
 */

import { type PathKey, pathKeyText } from "../../path-types.js";
import {
	DEAD_CODE_DELTA_MAX_SHOWN,
	type DeadCodeClient,
	type DeadCodeIssue,
	deadCodeIssueKey,
	deadCodeIssues,
	type DeadCodeResult,
	formatDeadCodeDelta,
} from "../../dead-code-client.js";
import { fromTurnStateKey } from "../../cache-manager.js";
import { logDeadCodeScan } from "../../dead-code-logger.js";
import { incrementDegradationCount } from "../../degradation-ledger.js";
import { deadCodeIssueToProjectDiagnostic } from "../../project-diagnostics/runner-adapters/dead-code.js";
import { type SessionScope, scopeCell } from "../../session-scope.js";
import {
	awaitScan,
	issueFiles,
	joinedEarlierScan,
	logScanRow,
	newIssuesInFiles,
	offerScanDelta,
	type ProjectScanTurn,
	remainingTurnEndMs,
	type ScanCacheKey,
	readScanBaseline,
	type ScanTurnMeta,
	storeScanUnlessWorse,
	withRowForFailureWrite,
	sessionDisplayPath,
} from "../project-scan.js";

/** `excludedWorktrees`: linked worktrees the scan was told to leave out (#4117). */
type DeadCodeTurnMeta = ScanTurnMeta & { excludedWorktrees?: number };

/** What the clients of one turn share and add up to, for the lane's one row. */
interface DeadCodeRun {
	turn: ProjectScanTurn;
	meta: DeadCodeTurnMeta;
	reasons: string[];
	newIssues: number;
	suppressed: number;
	/** Resolved paths of the turn's files. */
	modifiedFiles: () => ReadonlySet<PathKey>;
}

/** One finished scan and what it is compared with, for the dead-code delta. */
interface DeadCodeDeltaSource {
	result: DeadCodeResult;
	/** The baseline row the scan was started against; absent when there was none. */
	previousScan: DeadCodeResult | undefined;
	/** Resolved paths of the files whose new findings are attributable to the agent. */
	files: ReadonlySet<PathKey>;
}

/**
 * A dead-code scan that missed the turn_end budget and is still running, or
 * has finished since (#4117). `bounded()` abandons the await, not the process,
 * and vulture keeps no disk cache, so the scan lands its baseline row where it
 * settles and the next turn_end that reaches the lane delivers its delta. One
 * entry per (client, root) on the cell of the session scope whose turn parked
 * it (#4154): park, take, carry and the settle's liveness check all ask that
 * scope, so a session never sees another's entry. While an entry exists no
 * second scan starts, so the settle handler is the session's only writer of
 * the baseline row.
 */
interface LateDeadCodeScan extends Omit<DeadCodeDeltaSource, "result"> {
	/** Resolved paths edited while the scan ran: the next scan covers them. */
	carry: Set<PathKey>;
	/** The scan's result once it succeeded; null while it runs. */
	settled: DeadCodeResult | null;
	/** When the lane asked for the scan (`joinedEarlierScan`). */
	askedAt: number;
}

const lateDeadCodeScansOf = (scope: SessionScope) =>
	scopeCell(
		scope,
		"dead-code-late-scans",
		() => new Map<string, LateDeadCodeScan>(),
	) as Map<string, LateDeadCodeScan>;

const lateScanKey = (client: DeadCodeClient, cwd: string): string =>
	`${client.id}\0${cwd}`;

const cacheKeyOf = (client: DeadCodeClient): ScanCacheKey =>
	`dead-code-${client.id}`;

/** The one `dead-code.log` event a cross-file scan produces, inline or late. */
function logScan(
	client: DeadCodeClient,
	cwd: string,
	result: DeadCodeResult,
	durationMs: number,
	cacheKept = false,
): void {
	logDeadCodeScan({
		language: client.language,
		root: cwd,
		success: result.success,
		cached: false,
		unusedExports: result.unusedExports.length,
		unusedFiles: result.unusedFiles.length,
		unusedDeps: result.unusedDeps.length,
		unlistedDeps: result.unlistedDeps.length,
		durationMs: result.durationMs ?? durationMs,
		...(result.excludedWorktrees !== undefined && {
			excludedWorktrees: result.excludedWorktrees,
		}),
		...(!result.success && { reason: result.summary }),
		...(cacheKept && { cacheKept }),
	});
}

/**
 * Park a scan that missed the budget (#4117 F1), or joined one older than this
 * turn's edits (#4154 J1). Where it settles it writes the baseline row (a
 * failure never replaces the good row on disk then, #925, #4154 V1) and its
 * `dead-code.log` event. A scan that settles for an ended session, fails or
 * throws is dropped and counted.
 */
function parkLateDeadCodeScan(
	turn: ProjectScanTurn,
	client: DeadCodeClient,
	scan: ReturnType<typeof withRowForFailureWrite<DeadCodeResult>>,
	parked: Pick<LateDeadCodeScan, "files" | "previousScan" | "askedAt">,
): void {
	const { cwd, scope } = turn;
	const scans = lateDeadCodeScansOf(scope);
	const key = lateScanKey(client, cwd);
	const carry: Set<PathKey> = new Set();
	const fresh = { carry, settled: null };
	const entry: LateDeadCodeScan = { ...parked, ...fresh };
	scans.set(key, entry);
	// Only `entry` goes: two turns of one session that reach the lane before
	// either parks both park under the one key, and the older entry's drop must
	// not take the newer one (the client's own `inFlight` release is guarded the
	// same way, #1968).
	const drop = (reason: string): void => {
		if (scans.get(key) === entry) scans.delete(key);
		incrementDegradationCount({
			kind: "dead-code-late-scan-dropped",
			subject: client.id,
			reason,
		});
	};
	const watch = scan.then(
		(settled) => {
			if (!scope.isLive()) return drop("session-ended");
			const { result } = settled;
			const scanDurationMs = Date.now() - entry.askedAt;
			let cacheKept = false;
			try {
				const cacheKey = cacheKeyOf(client);
				const timing = { scanDurationMs };
				cacheKept = storeScanUnlessWorse(turn, cacheKey, cwd, settled, timing);
			} catch (err) {
				// The write can fail partway; the computed result is still good, so
				// only the on-disk baseline is lost (review of #4663, F1).
				incrementDegradationCount({
					kind: "dead-code-baseline-write-failed",
					subject: client.id,
					reason: String(err),
				});
			}
			logScan(client, cwd, result, scanDurationMs, cacheKept);
			if (!result.success) return drop(`scan-failed: ${result.summary}`);
			entry.settled = result;
		},
		(err: unknown) => drop(`scan-threw: ${err}`),
	);
	// No caller awaits `watch`, so a throw from its settle branch would be an
	// unhandled rejection, which ends the host under Node's default, and would
	// leave the entry parked so no later turn starts a scan.
	void watch.catch((err: unknown) => {
		// none: `drop` counts it as dead-code-late-scan-dropped
		drop(`scan-settle-threw: ${err}`);
	});
}

/** Scan with every client that owns an edited file, and write the lane's row. */
export async function runTurnEndDeadCode(
	turn: ProjectScanTurn,
	deadCodeClients: DeadCodeClient[],
): Promise<void> {
	const { cwd } = turn;
	const startedAt = Date.now();
	const meta: DeadCodeTurnMeta = {};
	if (turn.runtime.isStartupScanInFlight("dead-code")) {
		turn.dbg("turn_end: skipping dead-code (startup scan still in flight)");
		meta.skipped = true;
		meta.reason = "startup_scan_in_flight";
	} else if (deadCodeClients.length === 0) {
		meta.reason = "no_clients";
	} else if (await turn.admission.refusal("dead-code", cwd)) {
		meta.skipped = true;
		meta.reason = "project_not_trusted";
	} else {
		// Built only once a client has claimed this project, so an all-JS repo
		// pays nothing per turn.
		let modified: Set<PathKey> | null = null;
		const modifiedFiles = () =>
			(modified ??= new Set(
				turn.files.map((f) => fromTurnStateKey(cwd, f).key),
			));
		const reasons: string[] = [];
		const run = {
			turn,
			meta,
			reasons,
			modifiedFiles,
			newIssues: 0,
			suppressed: 0,
		};
		// A malformed client or deps object must never abort turn_end: the loop
		// iterates and awaits, so it needs the guard, not just `client.analyze`.
		try {
			const lateScans = lateDeadCodeScansOf(turn.scope);
			for (const client of turn.storedLateOnly ? [] : deadCodeClients) {
				if ((await runClient(run, client, lateScans)) === "budget-spent") break;
			}
		} catch (err) {
			turn.dbg(`turn_end: dead-code block failed: ${err}`);
			reasons.push("block_threw");
		}
		meta.newIssues = run.newIssues;
		meta.dispositionSuppressed = run.suppressed;
		if (reasons.length > 0) meta.reason = reasons.join(",");
	}
	logScanRow("dead-code", cwd, startedAt, meta);
}

/** One client's turn: what an earlier scan still owes, then this turn's scan. */
async function runClient(
	run: DeadCodeRun,
	client: DeadCodeClient,
	lateScans: Map<string, LateDeadCodeScan>,
): Promise<"budget-spent" | undefined> {
	const { cwd } = run.turn;
	const note = (reason: string) => run.reasons.push(`${client.id}:${reason}`);
	if (!client.detect(cwd)) {
		note("not_detected");
		return;
	}
	const sources: DeadCodeDeltaSource[] = [];
	// A scan an earlier turn parked (#4117 F1): if it finished, its delta is
	// delivered now and the files edited meanwhile join this turn's scan; if it
	// still runs, nothing else starts and this turn's files wait for it.
	const lateKey = lateScanKey(client, cwd);
	const late = lateScans.get(lateKey);
	let carried: ReadonlySet<PathKey> = new Set();
	if (late?.settled) {
		lateScans.delete(lateKey);
		sources.push({ ...late, result: late.settled });
		carried = late.carry;
		note("late_scan");
		// #4154 J1: a scan that was already running when the lane asked read
		// the tree before the files it was parked for were edited. Its delta
		// still shows what it saw; the next scan covers those files too.
		if (joinedEarlierScan(late.settled, late.askedAt)) {
			carried = new Set([...late.carry, ...late.files]);
			note("joined");
		}
	}
	try {
		if (late && !late.settled) {
			for (const file of run.modifiedFiles()) late.carry.add(file);
			note("in_flight");
			return;
		}
		const files = new Set([...run.modifiedFiles(), ...carried]);
		if (![...files].some((file) => client.owns(pathKeyText(file)))) {
			note("no_owned_files");
			return;
		}
		const scanned = await scanClient(run, client, files, note);
		if (scanned === "budget-spent") return scanned;
		if (scanned) sources.push(scanned);
	} catch (err) {
		run.turn.dbg(`turn_end: dead-code(${client.id}) failed: ${err}`);
		note("threw");
	} finally {
		try {
			deliverDelta(run, client, sources, note);
		} catch (err) {
			run.turn.dbg(`turn_end: dead-code(${client.id}) delivery failed: ${err}`);
			note("threw");
		}
	}
}

/**
 * Start this turn's scan and await it under the budget left. One that misses
 * it is parked, and no further client starts (#4117).
 */
async function scanClient(
	run: DeadCodeRun,
	client: DeadCodeClient,
	files: ReadonlySet<PathKey>,
	note: (reason: string) => void,
): Promise<DeadCodeDeltaSource | "budget-spent" | undefined> {
	const { turn, meta } = run;
	const { cwd, dbg } = turn;
	const cacheKey = cacheKeyOf(client);
	const last = readScanBaseline<DeadCodeResult>(turn, cacheKey, cwd, client);
	const previousScan = last.previous?.data;
	if (last.backoff !== null) {
		dbg(`turn_end: skipping dead-code after failure: ${last.backoff}`);
		meta.skipped = true;
		note(`backoff:${last.backoff}`);
		return;
	}
	const askedAt = Date.now();
	const analysis = client.analyze(cwd);
	const scan = withRowForFailureWrite(
		turn,
		cacheKey,
		cwd,
		last.previous,
		analysis,
	);
	const remainingMs = remainingTurnEndMs(turn);
	const settled = await awaitScan(turn, "dead-code", scan, remainingMs);
	// #4154 J1: a joined scan that predates this turn's edits is not their
	// answer even when it finishes in time: parked like a late one, its delta
	// lands next turn and its files join the next scan.
	if (settled === undefined || joinedEarlierScan(settled.result, askedAt)) {
		if (settled) note("joined");
		else {
			dbg(`turn_end: dead-code(${client.id}) outlived the budget`);
			meta.execution = "deferred";
			meta.aborted = turn.signal?.aborted === true;
			note("deferred");
		}
		parkLateDeadCodeScan(turn, client, scan, { files, previousScan, askedAt });
		return settled ? undefined : "budget-spent";
	}
	const { result } = settled;
	const scanDurationMs = Date.now() - askedAt;
	const timing = { scanDurationMs };
	if (storeScanUnlessWorse(turn, cacheKey, cwd, settled, timing)) {
		dbg(
			`turn_end: keeping last good dead-code(${client.id}) cache; this run failed: ${result.summary}`,
		);
		meta.cacheKept = true;
	}
	logScan(client, cwd, result, scanDurationMs);
	meta.success = result.success;
	if (result.excludedWorktrees !== undefined) {
		meta.excludedWorktrees =
			(meta.excludedWorktrees ?? 0) + result.excludedWorktrees;
	}
	if (result.success) return { result, previousScan, files };
	note(`scan_failed:${result.summary}`);
}

/**
 * The attributable delta of finished scans: what became unused in each
 * source's `files`, against its own `previousScan`. The last source is the
 * newest and gives the totals and the re-offered cut items.
 */
function deliverDelta(
	run: DeadCodeRun,
	client: DeadCodeClient,
	sources: readonly DeadCodeDeltaSource[],
	note: (reason: string) => void,
): void {
	const { turn, meta } = run;
	const { cwd } = turn;
	const result = sources.at(-1)?.result;
	// A failed scan leaves the items the cap cut parked for the next one.
	if (result === undefined) return;
	const lane = `dead-code:${client.id}`;
	const parked = turn.takeParked<DeadCodeIssue>(lane);
	const all = deadCodeIssues(result);
	meta.totalIssues = (meta.totalIssues ?? 0) + all.length;
	// No baseline means every finding looks new. Report nothing rather than
	// blame the edit for the whole project's pre-existing debt.
	if (!sources.some((source) => source.previousScan?.success)) {
		note("no_previous_scan");
		return;
	}
	// vulture's paths start at the folder it ran in, not at the session's.
	const scanRoot = result.scanRoot ?? cwd;
	const fresh = sources.flatMap(({ previousScan, ...source }) =>
		previousScan?.success
			? newIssuesInFiles(
					source.result.scanRoot ?? cwd,
					deadCodeIssues(source.result),
					deadCodeIssues(previousScan),
					deadCodeIssueKey,
					source.files,
				)
			: [],
	);
	run.newIssues += fresh.length;
	const { kept, suppressed, reOffered, isReOffer } = offerScanDelta(
		turn,
		"dead-code",
		{ all, fresh, parked },
		deadCodeIssueKey,
		(issue) =>
			deadCodeIssueToProjectDiagnostic(scanRoot, issue, result.language),
	);
	run.suppressed += suppressed;
	// Every finding on this scan was marked: a PUSH surface stays silent rather
	// than re-announcing that the mark is working; the count rides the row.
	if (kept.length === 0) {
		note(fresh.length + reOffered === 0 ? "clean" : "all_disposed");
		return;
	}
	turn.deliver({
		tier: "advisory",
		family: "dead-code",
		part: formatDeadCodeDelta(
			kept.map((issue) =>
				issue.file
					? { ...issue, file: sessionDisplayPath(cwd, scanRoot, issue.file) }
					: issue,
			),
			result.language,
		),
		cites: issueFiles(scanRoot, kept),
		lane,
		shown: kept.slice(0, DEAD_CODE_DELTA_MAX_SHOWN),
		isReOffer,
	});
}
