/**
 * The turn-end KNIP lane (#6165): which checkouts this turn's edits scan, what
 * a slow or joined scan means, and the 🔴 and ⚠️ sections of the delta
 * (surfaces `runtime-turn:knip-blocker` and `runtime-turn:knip-advisory`).
 *
 * It tells only this turn's delta: issues in files the agent just edited that
 * the previous scan did not have. The project-wide picture is not injected per
 * turn (hundreds of old findings would drown the blockers and burn context
 * every turn); `lens_diagnostics` has it.
 */

import type { CacheEntry } from "../../cache-manager.js";
import { stableFindingKey } from "../../dead-code-client.js";
import { incrementDegradationCount } from "../../degradation-ledger.js";
import {
	resolveRunnerPath,
	toRunnerDisplayPath,
} from "../../dispatch/runner-context.js";
import { getKnipIgnorePatterns } from "../../file-utils.js";
import type { KnipClient, KnipIssue, KnipResult } from "../../knip-client.js";
import {
	MAX_KNIP_ROOTS_PER_TURN,
	resolveKnipScanRoots,
} from "../../knip-scan-roots.js";
import { toDisplayPath } from "../../path-utils.js";
import { knipIssueToProjectDiagnostic } from "../../project-diagnostics/runner-adapters/knip.js";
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
	readScanBaseline,
	type ScanTurnMeta,
	storeScanUnlessWorse,
	withRowForFailureWrite,
} from "../project-scan.js";

type KnipTurnMeta = ScanTurnMeta & {
	/** #3901: items re-offered because the cap cut them on the previous turn. */
	reOffered?: number;
	blockerIssues?: number;
	/** Set when the failure was an availability verdict, not a knip run. */
	failureKind?: string;
	/** #3872: this root's last two scans both outlasted the budget left (this is the shorter), so it was not awaited. */
	scanFloorMs?: number;
	/** #3872: linked worktrees nested under the root, which knip walks as project files. */
	nestedWorktrees?: number;
	/** #3872: files with issues dropped from the result for living in one. */
	nestedFilesDropped?: number;
	/** #4166: the scan joined was already running when the lane asked; its delta was delivered and the turn's files carried. */
	joined?: boolean;
	/** #4166: files now carried for the root's next scan. */
	carried?: number;
};

/**
 * #4166: per scan root, the files of the last turn that joined a knip scan
 * already running when the lane asked. That scan may have read the tree before
 * those edits, so the root's next scan attributes them with its own turn's
 * files; a scan the lane started itself clears the entry once it succeeds.
 */
const knipCarriedFilesOf = (scope: SessionScope) =>
	scopeCell<Map<string, Set<string>>>(
		scope,
		"knip-carried-files",
		() => new Map(),
	) as Map<string, Set<string>>;

/**
 * What a root whose last scan outlasted the budget is still given to answer:
 * one timer tick, which a memo hit (microtasks) beats and a real scan loses to.
 */
const KNOWN_SLOW_KNIP_GRACE_MS = 1;
/** Issues each knip section names; a cut section parks exactly these (#3901). */
const KNIP_MAX_SHOWN = 5;

/** Excludes the line number: see `stableFindingKey` (#1483). */
const issueKey = (issue: KnipIssue): string =>
	stableFindingKey(issue.type, issue.file, issue.name, issue.package);

/**
 * Scan every checkout this turn edited, within the budget left, one row each.
 *
 * #3872: knip runs in the checkout that owns each edit. A linked worktree is
 * its own project; the session root would walk it as a nested copy of the
 * whole tree (live: +300 issues per worktree, a 7 s scan past a 3 s budget).
 */
export async function runTurnEndKnip(
	turn: ProjectScanTurn,
	knip: KnipClient,
): Promise<void> {
	const { cwd } = turn;
	const carried = knipCarriedFilesOf(turn.scope);
	const { roots, overCap } = resolveKnipScanRoots(cwd, turn.files);
	const recordSkipped = (subject: string, root: string, why: string) => {
		incrementDegradationCount({
			kind: "turn-end-knip-root-skipped",
			subject,
			reason: `${toRunnerDisplayPath(cwd, root)} not scanned: ${why}`,
		});
	};
	const why = `more than ${MAX_KNIP_ROOTS_PER_TURN} checkouts edited this turn`;
	for (const root of overCap) recordSkipped("root-cap", root, why);
	if (turn.storedLateOnly) {
		turn.dbg("turn_end: skipping knip (stored late answers only)");
		return;
	}
	if (turn.runtime.isStartupScanInFlight("knip")) {
		turn.dbg("turn_end: skipping knip (startup scan still in flight)");
		logScanRow("knip", cwd, Date.now(), { skipped: true });
		return;
	}
	let budgetSpent = false;
	for (const root of roots) {
		if (budgetSpent) {
			const spent = "an earlier knip scan spent the turn_end budget";
			recordSkipped("budget", root, spent);
			continue;
		}
		const startedAt = Date.now();
		const meta = await scanCheckout(turn, knip, root, carried, startedAt);
		// A root that was not awaited spent none of the budget: the next
		// checkout still gets its scan (an Escape ends the loop either way).
		budgetSpent =
			meta.execution === "deferred" &&
			(meta.scanFloorMs === undefined || meta.aborted === true);
		logScanRow("knip", root, startedAt, meta);
	}
}

async function scanCheckout(
	turn: ProjectScanTurn,
	knip: KnipClient,
	root: string,
	carried: Map<string, Set<string>>,
	startedAt: number,
): Promise<KnipTurnMeta> {
	const last = readScanBaseline<KnipResult>(turn, "knip", root, knip);
	const refusal = await turn.admission.refusal("knip", root);
	if (refusal) return { skipped: true, reason: refusal };
	if (last.backoff !== null) {
		turn.dbg(`turn_end: skipping knip after recent failure: ${last.backoff}`);
		return { skipped: true, reason: last.backoff };
	}
	// #3872: a late result is never written or delivered here: the scan warms
	// knip's own cache, and the turn it was computed for has already ended.
	//
	// A root whose last TWO scans both took longer than the budget left is not
	// awaited again (one cold scan is not a measurement): each turn would wait
	// three seconds for the same deferral. The scan is still started, so a root
	// that became fast is noticed, and the grace still answers a memo hit.
	const remainingMs = remainingTurnEndMs(turn);
	const scanFloorMs = knip.scanFloorMs?.(root);
	const knownSlow = scanFloorMs !== undefined && scanFloorMs > remainingMs;
	const scan = knip.analyze(root, getKnipIgnorePatterns(), {
		projectSeq: turn.runtime.projectSeq,
	});
	const scanned = await awaitScan(
		turn,
		"knip",
		withRowForFailureWrite(turn, "knip", root, last.previous, scan),
		knownSlow ? KNOWN_SLOW_KNIP_GRACE_MS : remainingMs,
	);
	if (scanned !== undefined) {
		// #4166: the scan joined may be the previous turn's deferred one or a
		// fresh fetch. A memo hit is no join: its project sequence says nothing
		// changed. A failure carries `scannedAt` too, but attributes nothing.
		const joined =
			scanned.result.success &&
			scanned.result.execution !== "cache" &&
			joinedEarlierScan(scanned.result, startedAt);
		return applyScan(turn, root, carried, last.previous, scanned, joined);
	}
	turn.dbg(`turn_end: knip for ${root} outlived the turn_end budget`);
	const aborted = turn.signal?.aborted === true;
	const nestedWorktrees = knip.nestedWorktrees?.(root) ?? 0;
	// The cause, once per root and counted: knip walks these worktrees because
	// the project never ignored them, and only the project can stop that. A turn
	// the user cancelled is not a degradation.
	if (nestedWorktrees > 0 && !aborted) {
		incrementDegradationCount({
			kind: "turn-end-knip-nested-worktrees",
			subject: toRunnerDisplayPath(turn.cwd, root),
			reason: `${nestedWorktrees} linked worktree(s) nested under the scan root: knip walks them as project files and the scan did not fit the turn_end budget; add their directory (for example /.worktrees/) to .gitignore to drop the cost`,
		});
	}
	return {
		execution: "deferred",
		aborted,
		...(knownSlow && { reason: "scan-exceeds-budget", scanFloorMs }),
		...(nestedWorktrees > 0 && { nestedWorktrees }),
	};
}

/** One checkout's finished scan: cache write, delta against `previous`, delivery. */
function applyScan(
	turn: ProjectScanTurn,
	root: string,
	carried: Map<string, Set<string>>,
	previous: CacheEntry<KnipResult> | null,
	scan: Awaited<ReturnType<typeof withRowForFailureWrite<KnipResult>>>,
	joined: boolean,
): KnipTurnMeta {
	const { result } = scan;
	const cacheKept = storeScanUnlessWorse(turn, "knip", root, scan);
	if (cacheKept) {
		turn.dbg(
			`turn_end: keeping last good knip cache; this run failed: ${result.summary}`,
		);
	}
	const meta: KnipTurnMeta = {
		execution: result.execution ?? "executed",
		success: result.success,
		totalIssues: result.issues.length,
		newIssues: 0,
		blockerIssues: 0,
		dispositionSuppressed: 0,
		...(!result.success && { reason: result.summary }),
		...(result.failureKind && { failureKind: result.failureKind }),
		...(result.nestedWorktrees !== undefined && {
			nestedWorktrees: result.nestedWorktrees,
			nestedFilesDropped: result.nestedFilesDropped,
		}),
		...(cacheKept && { cacheKept: true }),
	};
	// A failed scan leaves the items the cap cut parked for the next one.
	if (!result.success) return meta;
	const parked = (["blocker", "advisory"] as const).flatMap((tier) =>
		turn.takeParked<KnipIssue>(parkingLane(root, tier)),
	);
	// knip's paths start at the folder it ran in, which can be above `root`.
	const scanRoot = result.scanRoot ?? root;
	if (result.issues.length > 0) {
		const edited = [...turn.files, ...(carried.get(root) ?? [])];
		const fresh = newIssuesInFiles(
			scanRoot,
			result.issues,
			previous?.data?.issues ?? [],
			issueKey,
			new Set(edited.map((file) => resolveRunnerPath(turn.cwd, file))),
		);
		const issues = { all: result.issues, fresh, parked };
		deliverDelta(turn, { root, scanRoot }, issues, meta);
	}
	// #4166 J1: a joined scan's delta is delivered like any other, but this
	// turn's edits are carried to the root's next scan; the row written above
	// keeps that scan from re-delivering this delta. A carry this replaces needs
	// no keeping: its files were edited before an earlier join settled, and the
	// single flight started this scan after that, so it read them.
	if (joined) {
		const carry = new Set(turn.files);
		carried.set(root, carry);
		meta.joined = true;
		meta.carried = carry.size;
	} else carried.delete(root);
	return meta;
}

/**
 * One lane per part kind: both parts of one scan are cut together (the cap
 * that cuts a blocker always cuts the advisory behind it), and a park REPLACES
 * its lane's entry (#3901 review r1 F1).
 */
const parkingLane = (root: string, tier: "blocker" | "advisory"): string =>
	`knip:${root}:${tier}`;

function deliverDelta(
	turn: ProjectScanTurn,
	{ root, scanRoot }: { root: string; scanRoot: string },
	issues: { all: KnipIssue[]; fresh: KnipIssue[]; parked: KnipIssue[] },
	meta: KnipTurnMeta,
): void {
	const { kept, suppressed, reOffered, isReOffer } = offerScanDelta(
		turn,
		"knip",
		issues,
		issueKey,
		(issue) => knipIssueToProjectDiagnostic(scanRoot, issue),
	);
	meta.newIssues = issues.fresh.length;
	if (reOffered > 0) meta.reOffered = reOffered;
	meta.dispositionSuppressed = suppressed;
	// Issue files are relative to the scan root; the agent reads paths relative
	// to the session.
	const displayPath = (file: string): string =>
		toDisplayPath(
			toRunnerDisplayPath(turn.cwd, resolveRunnerPath(scanRoot, file)),
		);
	const deliver = (
		tier: "blocker" | "advisory",
		header: string,
		listed: readonly KnipIssue[],
		describe: (issue: KnipIssue) => string,
	): void => {
		if (listed.length === 0) return;
		const shown = listed.slice(0, KNIP_MAX_SHOWN);
		let part = `${header}\n`;
		for (const issue of shown) {
			const where = issue.file ? displayPath(issue.file) : "(unknown)";
			part += `  ${where}${issue.line ? `:${issue.line}` : ""} — ${describe(issue)}\n`;
		}
		const first = shown.find((issue) => issue.file)?.file;
		if (tier === "blocker" && first) {
			part += `  First location: ${displayPath(first)}\n`;
		}
		const cites = issueFiles(scanRoot, listed);
		const lane = parkingLane(root, tier);
		turn.deliver({ tier, family: "knip", part, cites, lane, shown, isReOffer });
	};
	const ofType = (...types: KnipIssue["type"][]) =>
		kept.filter((issue) => types.includes(issue.type));
	const unresolved = ofType("unlisted", "bin");
	meta.blockerIssues = unresolved.length;
	deliver(
		"blocker",
		"🔴 New unresolved imports/deps in modified code (Knip):",
		unresolved,
		(issue) => `${issue.type}: ${issue.name}`,
	);
	deliver(
		"advisory",
		"⚠️ Newly unused exports in files you edited — check if callers need updating (Knip):",
		ofType("export", "enumMember"),
		(issue) => issue.name,
	);
}
