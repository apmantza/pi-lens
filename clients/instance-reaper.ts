/**
 * Orphaned LSP process reaper (#472), built on the instance registry (#449
 * slice 1).
 *
 * Split into a PURE decision function (`decideOrphanReaping`) and an IMPURE
 * sweep (`sweepOrphans`) so the decision logic is unit-testable with fake
 * pid tables — no real process spawns/kills in tests.
 *
 * Why the registry reaper, not EOF/processId alone (see issue #472): both are
 * best-effort hints a well-behaved server may honor (typescript-language-server
 * does; ast-grep's native exe does not — an upstream LSP-spec violation). The
 * registry reaper works regardless of why a stdin pipe write-end stayed open
 * after the parent died (Windows handle-inheritance capture) — it identifies
 * dead-parent instances directly and kills the full recorded child tree, with
 * a command-line marker fallback for the case where the pid itself was
 * recycled or the mid-tree pid link is broken (e.g. a dead node-wrapper whose
 * native-exe grandchild is still alive under a different, unrecorded pid).
 *
 * #525 root cause: a parent instance was ONLY ever considered dead via
 * `isPidAlive(instance.pid)` — a raw `process.kill(pid, 0)` check. Unlike
 * child pids (which get a command-line/marker identity check via
 * `matchProcess` to guard against a recycled pid), the PARENT pid had no
 * identity verification at all, because `InstanceEntry` never recorded the
 * parent's own command line. Windows recycles pids far more aggressively than
 * POSIX (no zombie/wait-reaping semantics holding a dead pid "reserved"), so
 * over a long enough window (observed: ~13h) a dead parent's pid is very
 * plausibly reassigned to a live, unrelated process — `isPidAlive` then
 * (correctly, per its own conservative contract) reports "alive", and the
 * stale instance is never reaped, no matter how old its heartbeat is.
 *
 * The #525 fix is deliberately ASYMMETRIC by consequence:
 *
 * - **Heartbeat staleness (`STALE_HEARTBEAT_MS`) cleans REGISTRY ENTRIES,
 *   never kills.** A stale-heartbeat-but-pid-alive instance goes into
 *   `staleInstances` (entry dropped from instances.json) with ZERO process
 *   kills and its children still marker-protected. Why: the heartbeat call
 *   sites are runtime-turn.ts (per turn end) and quiet-window.ts (per run
 *   settle) ONLY — no timer exists. A pi session left OPEN but UNUSED
 *   overnight fires neither, so its heartbeat legitimately goes >6h stale
 *   while the session and its warm LSP fleet are genuinely alive. Killing on
 *   staleness would take that fleet down under the idle session — and
 *   `matchProcess` would NOT save it (its children really ARE that
 *   instance's LSP servers; identity verification guards against pid reuse,
 *   not against misclassifying a live parent). Removing just the entry is
 *   safe: the idle session's next turn re-registers via `registerInstance`.
 * - **Process kills require a pid-confirmed-DEAD parent** (`deadInstances`),
 *   exactly as before #525. Only then are its children classified for
 *   kill/marker-search.
 *
 * This still fixes both observed #525 cases: the 13h-stale test-fixture
 * entry AND the recycled-parent-pid case (a dead parent whose pid now
 * belongs to an unrelated live process — `isPidAlive` lies, but the stale
 * heartbeat gets the ENTRY dropped, which is all the pollution fix needs).
 */

/**
 * A pid-ALIVE instance whose heartbeat is older than this gets its registry
 * ENTRY removed — it is NEVER kill-eligible on staleness alone (see the
 * module docstring's asymmetry note: an overnight-idle-but-alive session
 * legitimately exceeds this threshold because heartbeats only fire at turn
 * end / run settle, so staleness must clean records, not kill processes).
 * 6 hours comfortably catches the observed 13h-stale pollution case.
 */
export const STALE_HEARTBEAT_MS = 6 * 60 * 60 * 1000;

import type { ChildProcess } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicAsync } from "./atomic-write.js";
import {
	type AtomicStageSweepResult,
	sweepOwnStagingFiles,
} from "./atomic-write-staging.js";
import { acquireQuarantinePidFileLock } from "./bounded-pid-file-lock.js";
import {
	type SpawnCollectStatus,
	type SpawnTimeoutKill,
	unrefChildAndPipes,
} from "./child-unref.js";
import {
	type DegradationKind,
	incrementDegradationCount,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import { getGlobalPiLensDir } from "./file-utils.js";
import { resolveBackstopStateDir } from "./instance-reaper-state.js";
import {
	type InstanceEntry,
	type InstanceIdentity,
	isInstanceRegistryEnabled,
	pruneDeadInstances as pruneDeadRegistryInstances,
	readInstanceRegistry,
} from "./instance-registry.js";
import type { LspOrphanProcess } from "./lsp/server-traits.js";
import { logLatency } from "./latency-logger.js";
import { realIsPidAlive, realIsProcessGroupGone } from "./pid-liveness.js";
import {
	isInPidNamespace,
	judgeGroupOwner,
	type OwnerTag,
	ownPidNamespace,
	type ProcessIdentity,
	queryProcessIdentities,
	queryProcessTable,
	readOwnerTags,
	windowsExe,
} from "./process-snapshot.js";

import { escapeRegExp } from "./string-utils.js";

const isWindows = process.platform === "win32";

export interface ChildToKill {
	pid: number;
	serverId: string;
	command: string;
	marker?: string | undefined;
	/** The OS start time recorded at spawn (#3538). */
	processStart?: string | undefined;
}

/** What a recorded child must still be for a kill by pid to land on it. */
interface ExpectedIdentity {
	command: string;
	marker?: string | undefined;
	processStart?: string | undefined;
}

interface MarkerSearch {
	marker: string;
	serverId: string;
}

export interface OrphanReapDecision {
	/** Registry entries whose owning pid is confirmed DEAD — kill-eligible:
	 *  their children are classified into `childrenToKill`/`markerSearches`,
	 *  and the entry is dropped from the registry. */
	deadInstances: InstanceEntry[];
	/** Registry entries whose pid is ALIVE but whose heartbeat is stale
	 *  beyond `STALE_HEARTBEAT_MS` (#525) — RECORD cleanup ONLY: the entry is
	 *  dropped from instances.json, but NOTHING is ever killed on staleness
	 *  (the parent may be an overnight-idle-but-alive session; see the module
	 *  docstring). Their children stay marker-protected. */
	staleInstances: InstanceEntry[];
	/** Live-pid LSP children belonging to a dead-parent instance — kill these. */
	childrenToKill: ChildToKill[];
	/** Children whose pid is ALSO dead (or already gone) but that carried a
	 *  marker — surfaced so the caller can command-line-search for a live
	 *  process still holding that marker (broken pid chain: e.g. a dead
	 *  node-wrapper whose exec'd native child kept a different, unrecorded pid). */
	markerSearches: MarkerSearch[];
}

/**
 * KILL eligibility: pid-confirmed-dead ONLY. Heartbeat staleness must never
 * make an instance kill-eligible — an overnight-idle-but-alive session
 * legitimately goes >STALE_HEARTBEAT_MS stale (heartbeats fire only at turn
 * end / run settle; no timer exists), and killing its genuine live LSP
 * children would pass `matchProcess` identity verification (they really are
 * that instance's servers — the matcher guards against pid reuse, not
 * against misclassifying a live parent). See the module docstring (#525).
 */
function isInstanceKillEligible(
	instance: InstanceEntry,
	isPidAlive: (pid: number) => boolean,
	startOf: (pid: number) => string | undefined,
): boolean {
	if (!isPidAlive(instance.pid)) return true;
	// #3538: a live pid that started at a different time is another process
	// on a reused pid, and the instance that registered this entry is dead.
	// Both starts must be known; an unknown one falls back to the pid alone.
	return isAnotherProcess(instance.processStart, startOf(instance.pid));
}

/**
 * Whether a live pid's `current` start names another process than the
 * `recorded` one. Both must be known, and both must come from one boot
 * (`<ticks>@<boot_id>` on Linux; no boot elsewhere): a live pid cannot carry
 * an earlier boot's start, so a boot that disagrees is this reader's own view
 * (an empty or bound-over boot_id) and cannot be judged (#3538 review R3-F1).
 */
function isAnotherProcess(
	recorded: string | undefined,
	current: string | undefined,
): boolean {
	const bootOf = (start: string) =>
		start.includes("@") ? start.slice(start.indexOf("@") + 1) : "";
	return (
		recorded !== undefined &&
		current !== undefined &&
		current !== recorded &&
		bootOf(current) === bootOf(recorded)
	);
}

/**
 * REGISTRY-ENTRY staleness: heartbeat older than `STALE_HEARTBEAT_MS` (or
 * unparseable — missing data must never keep a polluted entry alive
 * forever). Drives entry removal ONLY, never kills (#525). This is what
 * cleans the recycled-parent-pid case: `isPidAlive` lies for a long-dead
 * parent whose pid the OS reassigned to an unrelated live process, but the
 * stale heartbeat still gets the ENTRY dropped.
 */
function isInstanceEntryStale(instance: InstanceEntry, now: number): boolean {
	const heartbeatMs = Date.parse(instance.heartbeatAt);
	if (Number.isNaN(heartbeatMs)) return true;
	return now - heartbeatMs > STALE_HEARTBEAT_MS;
}

/**
 * Markers claimed by any pid-ALIVE instance's children. A marker search
 * kills by command-line match, so a marker that a live session also uses
 * must never be searched — killing it would take down the live session's
 * server. Protection is deliberately keyed on pid-liveness ALONE, regardless
 * of heartbeat staleness (#525): a stale-heartbeat-but-alive instance (e.g.
 * overnight-idle) must keep its children protected — protection stays
 * conservative even where entry cleanup does not.
 * Markers are per-process-unique by construction (sgconfig.ts embeds the
 * pid), so this is defense in depth against non-unique markers ever
 * reappearing (#472: the original shared baseline.sgconfig.yml would have
 * made the fallback kill every live ast-grep on the machine).
 */
function collectLiveMarkers(
	registry: InstanceEntry[],
	isPidAlive: (pid: number) => boolean,
): Set<string> {
	const liveMarkers = new Set<string>();
	for (const instance of registry) {
		if (!isPidAlive(instance.pid)) continue;
		for (const child of instance.lspChildren) {
			if (child.marker) liveMarkers.add(child.marker);
		}
	}
	return liveMarkers;
}

/**
 * Classify one dead-parent instance's children into kills / marker-searches,
 * appending onto the shared `out` accumulator. Extracted from
 * `decideOrphanReaping` to keep cognitive complexity in check — no behavior
 * change, just the per-instance inner loop pulled out.
 */
function classifyDeadInstanceChildren(
	instance: InstanceEntry,
	isPidAlive: (pid: number) => boolean,
	matchProcess:
		| ((pid: number, expected: ExpectedIdentity) => boolean)
		| undefined,
	liveMarkers: Set<string>,
	out: { childrenToKill: ChildToKill[]; markerSearches: MarkerSearch[] },
): void {
	for (const child of instance.lspChildren) {
		const childAlive = isPidAlive(child.pid);
		if (childAlive) {
			const expected: ExpectedIdentity = {
				command: child.command,
				marker: child.marker,
				processStart: child.processStart,
			};
			const identityOk = matchProcess
				? matchProcess(child.pid, expected)
				: true;
			if (identityOk) {
				out.childrenToKill.push({
					pid: child.pid,
					serverId: child.serverId,
					...expected,
				});
				continue;
			}
		}
		// Child pid is dead, or alive-but-identity-mismatched (recycled pid) —
		// if we have a marker, surface it so the caller can find a live
		// process (e.g. the native exe grandchild) by command-line match.
		// Never surface a marker a live instance also claims (see above).
		if (child.marker && !liveMarkers.has(child.marker)) {
			out.markerSearches.push({
				marker: child.marker,
				serverId: child.serverId,
			});
		}
	}
}

/**
 * Pure decision function: given the registry state and injectable liveness /
 * identity predicates, decide what to kill. Performs zero I/O.
 *
 * @param isPidAlive - `process.kill(pid, 0)`-style liveness check. Must be
 *   CONSERVATIVE: only pid-confirmed-dead (ESRCH) counts as dead. Any
 *   ambiguous result (EPERM, or the caller's fake table saying "unknown")
 *   must be treated as alive — never kill on an ambiguous signal-check.
 * @param matchProcess - optional identity verification (e.g. confirm the
 *   live pid's command line still matches what we recorded) to guard against
 *   a recycled pid coincidentally matching. If omitted, liveness alone is used.
 * @param now - epoch ms "now", for heartbeat-staleness comparison (#525).
 *   Injectable for deterministic tests; defaults to `Date.now()`. The two
 *   signals are ASYMMETRIC by consequence: pid-confirmed-dead ⇒
 *   `deadInstances` (kill-eligible + entry removal); pid-alive but heartbeat
 *   older than `STALE_HEARTBEAT_MS` ⇒ `staleInstances` (entry removal ONLY —
 *   never kills, never loses marker protection; the parent may be an
 *   overnight-idle-but-alive session). See the module docstring.
 * @param startOf - the current OS start time of a live pid, or undefined
 *   when unknown (#3538). A live host pid whose start differs from the one
 *   its entry recorded is another process, so the entry's instance is dead.
 * @param judgeable - whether this reaper can judge the entry's pid at all
 *   (#3539 review F1: an entry from another pid namespace names a pid that
 *   means nothing here). An entry it cannot judge is never dead and never
 *   killed for, but its heartbeat can still go stale, and the record-only
 *   removal (#525) still applies to it: a dead container's entry would
 *   otherwise stay forever and keep counting against the LSP budget.
 */
export function decideOrphanReaping(
	registry: InstanceEntry[],
	isPidAlive: (pid: number) => boolean,
	matchProcess?: (pid: number, expected: ExpectedIdentity) => boolean,
	now: number = Date.now(),
	startOf: (pid: number) => string | undefined = () => undefined,
	judgeable: (instance: InstanceEntry) => boolean = () => true,
): OrphanReapDecision {
	const deadInstances: InstanceEntry[] = [];
	const staleInstances: InstanceEntry[] = [];
	const childrenToKill: ChildToKill[] = [];
	const markerSearches: MarkerSearch[] = [];

	// Marker protection is pid-liveness ONLY — a stale-heartbeat-but-alive
	// instance keeps its children protected (conservative on the kill side).
	const liveMarkers = collectLiveMarkers(registry, isPidAlive);

	for (const instance of registry) {
		if (
			judgeable(instance) &&
			isInstanceKillEligible(instance, isPidAlive, startOf)
		) {
			// pid-confirmed-dead: entry removal + children classified for kills.
			deadInstances.push(instance);
			classifyDeadInstanceChildren(
				instance,
				isPidAlive,
				matchProcess,
				liveMarkers,
				{
					childrenToKill,
					markerSearches,
				},
			);
		} else if (isInstanceEntryStale(instance, now)) {
			// pid-alive but stale heartbeat: record cleanup only — NO kills.
			staleInstances.push(instance);
		}
		// else: alive + fresh heartbeat — leave it alone entirely.
	}

	return { deadInstances, staleInstances, childrenToKill, markerSearches };
}

// --- Impure liveness / identity / kill helpers ---

// The liveness check lives in the `pid-liveness.ts` leaf (importing it from
// here would make `bounded-pid-file-lock.ts`, which this module imports, cycle
// back); re-exported so the registry consumers keep their one import path.
export { realIsPidAlive };

const STAGE_PID_PATTERN = /\.stage-(\d+)-/;

/**
 * True only for a `<artifactPrefix>…stage-<pid>-<gen>` persist artifact (or
 * its worker tmp) whose embedded pid is dead. A live pid, ours included, is
 * a healthy owner's in-flight write: the review graph (#1206) and the
 * project snapshot (#3510) both sweep their shared cache dir with this, so
 * a sibling process's first save never deletes a live stage before its
 * owner promotes it. A recycled pid leaves one stale file behind, which is
 * the safe direction.
 */
export function isStaleStageFile(
	entry: string,
	artifactPrefix: string,
): boolean {
	if (!entry.startsWith(artifactPrefix)) return false;
	const match = STAGE_PID_PATTERN.exec(entry);
	if (!match) return false;
	return !realIsPidAlive(Number(match[1]));
}

/** Maximum number of directory entries inspected by one staging sweep. */
export const ATOMIC_STAGE_SWEEP_MAX_ENTRIES = 512;

export type { AtomicStageSweepResult } from "./atomic-write-staging.js";

export interface AtomicStageSweepOptions {
	/** Test-only cap override; production callers use the default cap. */
	maxEntries?: number;
	/** Injectable only for deterministic tests; defaults to the shared probe. */
	isPidAlive?: (pid: number) => boolean;
}

/**
 * Remove orphaned generic atomic-write staging files from pi-lens-owned
 * directories. This is deliberately a directory-entry sweep, not a watcher:
 * it runs from session_start, reads at most `maxEntries` entries per directory,
 * and never creates a process-lifetime handle.
 *
 * Safety invariants:
 * - only the three atomic-write `.tmp-<pid>[-<thread>[-<seq>]]` shapes match;
 * - directories and symlinks are never removed;
 * - this process's pid is always protected, and every foreign pid is checked
 *   through the reaper's conservative ESRCH-only liveness seam;
 * - every I/O failure is best-effort and cannot fail session_start.
 */
export async function sweepAtomicWriteStages(
	directories: readonly string[],
	options: AtomicStageSweepOptions = {},
): Promise<AtomicStageSweepResult> {
	const requestedMax = options.maxEntries ?? ATOMIC_STAGE_SWEEP_MAX_ENTRIES;
	const maxEntries = Number.isFinite(requestedMax)
		? Math.max(1, Math.floor(requestedMax))
		: ATOMIC_STAGE_SWEEP_MAX_ENTRIES;
	const isPidAlive = options.isPidAlive ?? realIsPidAlive;
	return sweepOwnStagingFiles(directories, { maxEntries, isPidAlive });
}

/**
 * Interpreter resolution, WQL escaping and the platform listing itself all
 * live in the ONE process-table seam (#2443): `scripts/lib/process-scan.mjs`,
 * reached from clients/ through `clients/process-snapshot.ts`. This file used
 * to carry its own copy of each, which is how the three queries below drifted
 * apart from the ones in `clients/resource-sampler.ts` and the two in
 * `scripts/`. `windowsExe` is re-exported by the seam and imported above.
 */

/** Search running processes whose command line contains `marker` (Windows,
 *  via CIM/WQL). Returns matching pids. Best-effort: any failure ⇒ [], but a
 *  failure is RECORDED (#1857 class sweep) — "the search found no orphan" and
 *  "the search never ran" produce the same empty array, and only the record
 *  tells them apart. */
async function findPidsByMarkerWindows(marker: string): Promise<number[]> {
	if (!isWindows || !marker) return [];
	const result = await queryProcessTable(
		{
			fields: ["pid"],
			filter: { column: "CommandLine", op: "like", values: [marker] },
			// The query's own powershell.exe command line embeds the marker, so
			// without this exclusion the search matches itself.
			excludeSelfPid: true,
		},
		{
			timeoutMs: BACKSTOP_SCAN_TIMEOUT_MS,
			purpose: "signal",
			observedAfter: Date.now(),
			// #2527 review F2: omitting `onTimeout` falls through to
			// child-unref.ts's default — one bare, unverified `child.kill()`, no
			// tree kill, no identity-carrying record — inside the orphan backstop
			// path, the exact abandonment `terminateScannerChild`'s own doc
			// comment says it exists to prevent. This query shares the backstop's
			// scanner identity and budget (same producer as
			// `enumerateManagedProcesses`), so it gets the same kind.
			onTimeout: (child) =>
				terminateScannerChild(child, {
					kind: "orphan-backstop-scanner-escalated",
					timeoutMs: BACKSTOP_SCAN_TIMEOUT_MS,
				}),
		},
	);
	if (result.status !== "ok") {
		recordDegradationOnce({
			kind: "orphan-backstop-scan-failed",
			subject: "marker-search",
			reason: `marker command-line search ${result.status}`,
		});
	}
	return result.rows.map((row) => row.pid);
}

/** Fetch the identity (command line and OS start time, #3538) of a set of
 *  pids in one query (Windows: CIM; POSIX: `ps`, plus `/proc` on Linux).
 *  Pids that can't be resolved are simply absent (the caller treats absent
 *  as "identity unverifiable — do not kill by pid").
 *
 *  Best-effort: any failure ⇒ empty map and `failed: true`, RECORDED (#1857
 *  class sweep). An errored query makes every recorded child unverifiable at
 *  once, which suppresses the entire registry-driven reap — and reads exactly
 *  like a registry whose children have all already exited. Only the record
 *  separates the two, and `failed` tells the sweep not to drop the entries
 *  it could not judge (#3539). */
async function queryIdentities(
	pids: number[],
): Promise<{ identities: Map<number, ProcessIdentity>; failed: boolean }> {
	const result = await queryProcessIdentities(pids, {
		timeoutMs: BACKSTOP_SCAN_TIMEOUT_MS,
		// #2527 review F2: same rationale as findPidsByMarkerWindows above —
		// route through the reaper's own tree-kill-and-verify machinery with
		// the backstop's kind rather than falling through to the unverified
		// default kill with no ledger record.
		onTimeout: (child) =>
			terminateScannerChild(child, {
				kind: "orphan-backstop-scanner-escalated",
				timeoutMs: BACKSTOP_SCAN_TIMEOUT_MS,
			}),
	});
	// POSIX `ps -p` exits nonzero when NONE of the requested pids exist, which
	// is a legitimate clean result for this caller, so that one status is not
	// recorded on that platform. The shared collector calls it an exit failure;
	// this caller's command contract makes it the expected empty table. Windows
	// CIM has no such convention, so an exit failure there is a real failure.
	const psReportedNoSuchPid = !isWindows && result.status === "exit-error";
	const failed = result.status !== "ok" && !psReportedNoSuchPid;
	if (failed) {
		recordDegradationOnce({
			kind: "orphan-backstop-scan-failed",
			subject: "identity-query",
			reason: `command-line identity query ${result.status}; reap suppressed this sweep`,
		});
	}
	return { identities: result.identities, failed };
}

/**
 * Build a `matchProcess` identity predicate from a pid → identity map (as
 * produced by `queryIdentities`). PURE — exported for unit testing.
 *
 * Semantics (guarding pid kills against pid recycling):
 * - pid absent from the map ⇒ false: identity is UNVERIFIABLE, so never kill
 *   by pid (the marker-search fallback may still catch a real orphan).
 * - #3538: the OS start time recorded at spawn must equal the pid's start
 *   now. An unknown start on either side ⇒ false: a record from an older
 *   pi-lens, or a start that could not be read, never authorises a kill.
 *   The command line alone cannot tell a reused pid from the original: any
 *   typescript-language-server matches another's basename, and a recorded
 *   `node` matches every node process, a live pi-lens host included.
 * - marker recorded and present in the command line ⇒ match (strongest
 *   signal — markers are per-spawn-unique).
 * - else: the recorded command's basename appears (case-insensitive) in the
 *   command line ⇒ match. Empty basename never matches (guard against a
 *   recorded empty/odd command matching everything via `includes("")`).
 */
export function buildIdentityMatcher(
	identities: Map<number, ProcessIdentity>,
): (pid: number, expected: ExpectedIdentity) => boolean {
	return (pid, expected) => {
		const identity = identities.get(pid);
		if (identity === undefined) return false; // unverifiable ⇒ never kill by pid
		if (
			expected.processStart === undefined ||
			identity.start !== expected.processStart
		)
			return false;
		const cmdline = identity.command;
		if (expected.marker && cmdline.includes(expected.marker)) return true;
		const basename = path.basename(expected.command ?? "").toLowerCase();
		if (!basename) return false;
		return cmdline.toLowerCase().includes(basename);
	};
}

/**
 * Result of one kill attempt (#1857 item 1). `gone` is VERIFIED: the pid was
 * observed dead after the attempt. `alive` means the attempt was made and the
 * pid is still there — a kill that did not happen. `invalid` means the pid was
 * never well-formed enough to attempt. `changed` means the identity check
 * that runs immediately before the signal failed, so nothing was signalled
 * (#3538).
 *
 * Before #1857 `killPidTree` returned `void`, so both sweeps incremented a
 * `killed` counter unconditionally: `killed: 4` could mean four failures, and
 * a permanently unkillable process read exactly like a successful reap while
 * paying the full sweep cost every session.
 */
type KillOutcome = "gone" | "alive" | "invalid" | "changed";

/** Post-kill liveness poll budget. `taskkill /F /T` returns before the kernel
 *  has finished tearing the tree down, so a single immediate check would
 *  report false `alive`s. */
const KILL_VERIFY_ATTEMPTS = 5;
const KILL_VERIFY_INTERVAL_MS = 100;

/** `setTimeout` as an awaitable, with the timer unref'd so a settled one-shot
 *  `pi --print` never waits on best-effort kill verification. */
function sleepUnref(ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref();
	});
}

interface KillPidTreeOptions {
	isPidAlive?: (pid: number) => boolean;
	verifyAttempts?: number;
	verifyIntervalMs?: number;
	/**
	 * Whether the pid still names the process the caller decided to kill,
	 * asked immediately before the signal (#3538). A sweep decides from one
	 * identity query and then kills pid after pid, each with its own verify
	 * poll, so a pid can exit and be reused between the query and its turn.
	 * Omitted only for a child the caller holds a handle to (a timed-out
	 * scanner).
	 */
	confirmIdentity?: () => Promise<boolean>;
}

/**
 * Force-kill a pid's full process tree, then VERIFY. Windows: `taskkill /F
 * /T`. POSIX: mirror killProcessTree's process-group kill, falling back to a
 * direct signal. The kill itself stays best-effort (all errors swallowed) —
 * what changed in #1857 is that the caller now learns the outcome, so an
 * unverified kill can be recorded with identity instead of being counted as
 * a success.
 *
 * Verification direction is conservative in the safe direction: a recycled
 * pid now belonging to an unrelated live process reports `alive`, so a real
 * reap can be under-reported, but a failed reap is never reported as done.
 */
async function killPidTree(
	pid: number,
	options?: Omit<KillPidTreeOptions, "confirmIdentity">,
): Promise<Exclude<KillOutcome, "changed">>;
async function killPidTree(
	pid: number,
	options: KillPidTreeOptions,
): Promise<KillOutcome>;
async function killPidTree(
	pid: number,
	options: KillPidTreeOptions = {},
): Promise<KillOutcome> {
	if (!Number.isFinite(pid) || pid <= 0) return "invalid";
	if (options.confirmIdentity && !(await options.confirmIdentity()))
		return "changed";
	if (isWindows) {
		try {
			const taskkill = windowsExe("taskkill.exe");
			const killer = nodeSpawn(taskkill, ["/F", "/T", "/PID", String(pid)], {
				shell: false,
				windowsHide: true,
				stdio: "ignore",
			});
			unrefChildAndPipes(killer);
			await new Promise<void>((resolve) => {
				killer.once("close", () => resolve());
				killer.once("error", () => resolve());
			});
		} catch {
			// best-effort
		}
	} else {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// best-effort — process may already be gone
			}
		}
	}
	return await verifyPidGone(pid, options);
}

/** Poll `isPidAlive` for a short budget after a kill attempt. */
async function verifyPidGone(
	pid: number,
	options: KillPidTreeOptions = {},
): Promise<KillOutcome> {
	const isPidAlive = options.isPidAlive ?? realIsPidAlive;
	const attempts = Math.max(1, options.verifyAttempts ?? KILL_VERIFY_ATTEMPTS);
	const intervalMs = Math.max(
		0,
		options.verifyIntervalMs ?? KILL_VERIFY_INTERVAL_MS,
	);
	for (let attempt = 0; attempt < attempts; attempt++) {
		let alive: boolean;
		try {
			alive = isPidAlive(pid);
		} catch {
			// An unreadable liveness probe is not evidence of death.
			alive = true;
		}
		if (!alive) return "gone";
		if (attempt < attempts - 1) await sleepUnref(intervalMs);
	}
	return "alive";
}

/** One registry command marker with the images its own server may run as. */
export interface ManagedMarker {
	name: string;
	images: readonly string[];
}

/** Registry-owned command markers supplied by the host, without an import cycle. */
export function managedMarkers(
	servers: readonly { orphanProcess?: LspOrphanProcess }[],
): readonly ManagedMarker[] {
	return servers.flatMap((server) => {
		const { names, images } = server.orphanProcess!;
		return names.map((name) => ({ name, images }));
	});
}

/** Windows image prefilter, including the runtimes declared by each server. */
export function managedImageNames(
	servers: readonly { orphanProcess?: LspOrphanProcess }[],
): readonly string[] {
	return [
		...new Set(servers.flatMap((server) => server.orphanProcess!.images)),
	];
}

/** One OS process snapshot row, as enumerated independently of the instance
 *  registry (#658). */
export interface OsProcessInfo {
	pid: number;
	parentPid: number;
	command: string;
	/**
	 * Milliseconds since this process started, or `undefined` when the OS
	 * snapshot did not report a usable creation time (#1857 item 4). Feeds the
	 * spawn-grace guard: a process whose age is unknown is never
	 * kill-eligible, because "recently spawned and not yet registered" cannot
	 * be ruled out.
	 */
	ageMs?: number;
	/**
	 * The OS start time (#3538), or undefined when it could not be read. A
	 * process whose start is unknown is never kill-eligible: the kill could
	 * not be tied to the process the decision was about.
	 */
	start?: string | undefined;
	/**
	 * POSIX: the pi-lens instance that spawned this process, read from the
	 * `PI_LENS_OWNER` variable it inherited (#3539). Undefined for a process
	 * pi-lens did not spawn, or one spawned before #3539.
	 */
	ownerTag?: OwnerTag | undefined;
}

/**
 * PURE decision function for the #658 registry-independent backstop: given a
 * live OS-process snapshot (already filtered to known managed binary names)
 * and the current registry snapshot, decide which processes are backstop-
 * kill-eligible. Zero I/O — unit-testable with fake data, mirroring
 * `decideOrphanReaping`.
 *
 * A process is eligible ONLY when ALL of:
 * - its pid is NOT already tracked in any instance's `lspChildren[]` (tracked
 *   pids stay owned by the registry-driven `decideOrphanReaping` path above —
 *   this backstop must never race or duplicate that logic);
 * - the pi-lens instance that owned it is dead (`isOwnerDead`);
 * - its start time is known (#3538), and it is older than the spawn grace.
 *
 * Binary name alone is never sufficient (name matching only decides which
 * processes are candidates for this check at all); a live owner is never
 * overridden "however unfamiliar" the process.
 */
export function decideBackstopOrphanReaping(
	processes: OsProcessInfo[],
	registry: InstanceEntry[],
	isPidAlive: (pid: number) => boolean,
	options: BackstopDecisionOptions = {},
): OsProcessInfo[] {
	return partitionBackstopCandidates(processes, registry, isPidAlive, options)
		.eligible;
}

/**
 * Minimum process age before a name-matching, dead-parent process becomes
 * backstop-kill-eligible (#1857 item 4).
 *
 * The hazard: LSP servers launch through `.cmd` shims with `shell: true`, so
 * the pid registered in `lspChildren[]` is the shim's. Between the real
 * server's spawn and its registration there is a window in which the server
 * is name-matching and untracked. The 2026-08-20 session measured that window
 * at ~890ms (spawn 10:54:00.602, registration 10:54:01.492) with a sweep
 * ending at 10:53:59.996 — a near miss saved only by the parent-alive guard,
 * which is a guard about the PARENT and therefore does not cover a shim whose
 * parent is briefly unresolvable.
 *
 * 60s is roughly 67x the observed window and costs nothing against real
 * orphans, which are minutes-to-hours old by the time any sweep sees them.
 */
export const BACKSTOP_SPAWN_GRACE_MS = 60_000;

export interface BackstopDecisionOptions {
	/** Override `BACKSTOP_SPAWN_GRACE_MS` (tests). */
	graceMs?: number;
	/** Whose ownership rule applies; defaults to the live `process.platform`. */
	platform?: NodeJS.Platform;
	/** The current start of a live pid (an owner or a parent), or undefined. */
	startOf?: (pid: number) => string | undefined;
}

/**
 * Whether the pi-lens instance that owned `proc` is dead (#3539).
 *
 * POSIX reparents an orphan to init or a subreaper, which is alive, so the
 * ppid never showed a dead owner there and the backstop reaped nothing. The
 * owner tag names the owner's incarnation, (pid, start): it is dead when its
 * pid is, or when a process with another start of the same boot holds that
 * pid now (see `isAnotherProcess`). A process with no tag was not spawned by
 * pi-lens (or predates #3539) and is never judged here.
 *
 * Windows keeps the dead parent's pid as the orphan's ppid, and reuses pids:
 * a live process on that pid that started more than an hour after this one
 * cannot be its parent. A malformed or unresolvable ppid is UNVERIFIABLE, never "confirmed
 * dead", and an unknown start falls back to the pid.
 */
function isOwnerDead(
	proc: OsProcessInfo,
	isPidAlive: (pid: number) => boolean,
	platform: NodeJS.Platform,
	startOf: (pid: number) => string | undefined,
): boolean {
	if (platform !== "win32") {
		const tag = proc.ownerTag;
		if (tag === undefined) return false;
		if (!isPidAlive(tag.pid)) return true;
		return isAnotherProcess(tag.start, startOf(tag.pid));
	}
	const parent = proc.parentPid;
	if (!Number.isFinite(parent) || parent <= 0 || parent === proc.pid)
		return false;
	if (!isPidAlive(parent)) return true;
	// A parent more than an hour younger than its child is another process on
	// a reused ppid. The hour absorbs the DST fall-back ambiguity of the local
	// time CIM converts from: a real parent can read up to an hour late. The
	// cost: an orphan whose ppid was reused within the hour is never judged by
	// this rule, and leaks until the process on that pid exits.
	const parentStart = Date.parse(startOf(parent) ?? "");
	return parentStart > Date.parse(proc.start ?? "") + WINDOWS_DST_MARGIN_MS;
}

/** See `isOwnerDead`: the widest error a DST fall-back puts on a start. */
const WINDOWS_DST_MARGIN_MS = 3_600_000;

/** Full classification behind `decideBackstopOrphanReaping`, including the
 *  two REJECTED-BY-AGE buckets the sweep reports so a suppressed kill is
 *  visible rather than silent. */
export interface BackstopPartition {
	eligible: OsProcessInfo[];
	/** Dead-parent, untracked, but younger than the spawn grace period. */
	tooFresh: OsProcessInfo[];
	/** Dead-parent, untracked, but the OS reported no usable creation time,
	 *  so "recently spawned" could not be ruled out. */
	unknownAge: OsProcessInfo[];
	/** Dead-parent, untracked, but its start time could not be read (#3538),
	 *  so no kill could be tied to this process. */
	unknownStart: OsProcessInfo[];
}

/**
 * The single implementation of the backstop decision. Returns the eligible
 * set plus the two age-rejected sets, so `sweepUntrackedOrphans` can record
 * WHY a candidate was spared instead of losing it into an unexplained count.
 */
export function partitionBackstopCandidates(
	processes: OsProcessInfo[],
	registry: InstanceEntry[],
	isPidAlive: (pid: number) => boolean,
	options: BackstopDecisionOptions = {},
): BackstopPartition {
	const graceMs = Math.max(0, options.graceMs ?? BACKSTOP_SPAWN_GRACE_MS);
	const platform = options.platform ?? process.platform;
	const startOf = options.startOf ?? (() => undefined);
	// #3538: a record shields the process it was made for, (pid, start). A
	// record for an earlier process on a reused pid shields nothing. A record
	// with no start (an older pi-lens) still shields by pid, the conservative
	// reading; a process whose own start is unknown is never killed below.
	const trackedStarts = new Map<number, Array<string | undefined>>();
	for (const instance of registry) {
		for (const child of instance.lspChildren) {
			const starts = trackedStarts.get(child.pid) ?? [];
			starts.push(child.processStart);
			trackedStarts.set(child.pid, starts);
		}
	}
	const isTracked = (proc: OsProcessInfo): boolean =>
		trackedStarts
			.get(proc.pid)
			?.some((start) => start === undefined || start === proc.start) === true;

	const partition: BackstopPartition = {
		eligible: [],
		tooFresh: [],
		unknownAge: [],
		unknownStart: [],
	};
	for (const proc of processes) {
		if (isTracked(proc)) continue; // owned by the registry-driven reaper
		if (!isOwnerDead(proc, isPidAlive, platform, startOf)) continue; // never kill
		if (proc.start === undefined) {
			partition.unknownStart.push(proc);
			continue;
		}
		// Spawn-grace guard, applied LAST so the buckets only ever contain
		// processes that passed every other eligibility test.
		if (graceMs > 0) {
			const ageMs = proc.ageMs;
			if (typeof ageMs !== "number" || !Number.isFinite(ageMs)) {
				partition.unknownAge.push(proc);
				continue;
			}
			if (ageMs < graceMs) {
				partition.tooFresh.push(proc);
				continue;
			}
		}
		partition.eligible.push(proc);
	}
	return partition;
}

/** Enumerate live OS processes whose command line contains one of
 *  `managedMarkers()` (#658), independent of the instance registry.
 *  One projected process-table query through the shared seam, narrowed to
 *  managed binaries in JS; returns `{pid, parentPid, command, ageMs}` rows.
 *  Best-effort: any failure ⇒ [], with the scan status carried alongside so
 *  an empty table is never mistaken for a scan that did not run. */
async function enumerateManagedProcesses(
	names: readonly ManagedMarker[],
	images: readonly string[],
	options: {
		timeoutMs?: number;
		verifyAttempts?: number;
		verifyIntervalMs?: number;
	} = {},
): Promise<ManagedProcessScan> {
	// #1857: `Name = '…'` equality replaces eight leading-wildcard
	// `CommandLine LIKE '%…%'` clauses, and the projection carries an age so
	// the spawn-grace guard has something to reason from. The image-name set is
	// derived from the server registry (managedImageNames), so adding a managed
	// binary cannot leave a stale parallel list behind.
	//
	// POSIX `ps` cannot express that filter — the seam reports it as
	// `serverSideFiltered: false` and hands back the whole table — which is why
	// `narrowToManagedBinaries` runs on BOTH platforms rather than only on the
	// POSIX branch. Windows over-collects for its own reason anyway
	// (`node.exe` is a superset image name covering every node process on the
	// machine).
	const scanTimeoutMs = options.timeoutMs ?? BACKSTOP_SCAN_TIMEOUT_MS;
	const result = await queryProcessTable(
		{
			fields: ["pid", "ppid", "ageMs", "command"],
			filter: { column: "Name", op: "eq", values: images },
		},
		{
			timeoutMs: scanTimeoutMs,
			onTimeout: (child: ChildProcess) =>
				terminateScannerChild(child, {
					verifyAttempts: options.verifyAttempts,
					verifyIntervalMs: options.verifyIntervalMs,
					kind: "orphan-backstop-scanner-escalated",
					timeoutMs: scanTimeoutMs,
				}),
		},
	);
	return narrowToManagedBinaries(
		result.rows.map((row) => ({
			pid: row.pid,
			parentPid: row.ppid,
			command: row.command,
			ageMs: row.ageMs,
		})),
		result,
		names,
	);
}

/**
 * The ONE place a raw OS-process snapshot is narrowed to managed binaries.
 * Both platforms over-collect for their own reason — Windows because
 * `node.exe` is a superset image name covering every node process on the
 * machine, POSIX because `ps -e` has no server-side filter — so the narrowing
 * lives at a single call site rather than being repeated per branch, where one
 * copy could rot or be dropped unnoticed.
 */
function narrowToManagedBinaries(
	processes: OsProcessInfo[],
	result: { status: SpawnCollectStatus; timeoutKill?: SpawnTimeoutKill },
	names: readonly ManagedMarker[],
): ManagedProcessScan {
	return {
		names,
		processes: processes.filter((proc) =>
			matchesManagedBinary(proc.command, names),
		),
		status: result.status,
		timeoutKill: result.timeoutKill,
	};
}

/** Outcome of one OS-process enumeration. `status` exists so an empty
 *  `processes` array can be told apart from a scan that never produced
 *  output (#1857 item 2); `timeoutKill` reports the fate of a scanner child
 *  that had to be terminated (#1864 review F3). */
interface ManagedProcessScan {
	names: readonly ManagedMarker[];
	processes: OsProcessInfo[];
	status: SpawnCollectStatus;
	timeoutKill?: SpawnTimeoutKill;
}

export interface TerminateScannerChildOptions {
	verifyAttempts?: number;
	verifyIntervalMs?: number;
	/**
	 * The degradation kind this escalation is attributed to. #2524: this
	 * function has callers with two different budgets and cadences — the
	 * registry-independent orphan backstop's own scanner queries
	 * (`enumerateManagedProcesses`, `findPidsByMarkerWindows`,
	 * `queryCommandLines`; one scan per cooldown window,
	 * `BACKSTOP_SCAN_TIMEOUT_MS`) and the resource sampler's process-table
	 * query (`sampleProcessesWindows`; every
	 * heartbeat/spawn-bracket tick, `RESOURCE_SAMPLE_QUERY_TIMEOUT_MS`).
	 * A hardcoded kind here mis-attributed every sampler escalation to the
	 * backstop (defect shape: a record's subject must be its producer) — the
	 * caller now supplies its own kind so the ledger names who actually timed
	 * out. #2527 review F2: `findPidsByMarkerWindows` and `queryCommandLines`
	 * originally omitted `onTimeout` entirely, so a scanner they spawned that
	 * blew `BACKSTOP_SCAN_TIMEOUT_MS` fell through to `child-unref.ts`'s bare,
	 * unverified default kill with no identity-carrying record — the exact
	 * abandonment this function exists to prevent, reachable from inside the
	 * orphan backstop path itself. Both now route through here too.
	 */
	kind: DegradationKind;
	/** The caller's own timeout budget in ms, folded into the reason text so
	 *  the ledger names WHICH budget was blown without a second lookup. */
	timeoutMs: number;
}

/**
 * Terminate a scanner child that blew the scan timeout, using the reaper's
 * OWN tree-kill-and-verify machinery (#1864 review F3).
 *
 * The previous handler sent one bare signal to the direct child and resolved
 * in the same tick. On Windows that signal reaches only the `powershell.exe`
 * we spawned, never a CIM worker beneath it, and nothing checked whether it
 * died. An orphan sweep that leaks its own scanner is the defect the sweep
 * exists to fix, so the scanner now gets exactly what an orphan gets:
 * `taskkill /F /T` or a POSIX group kill, then a verified liveness poll. The
 * escalation is recorded with the scanner's identity, never swallowed.
 *
 * The kill attempt itself is real regardless of what happens next: this
 * handler is invoked the instant the caller's timer elapses, which can race
 * a query child that is genuinely about to close successfully (its own
 * "close" event may still win the overall settle — see
 * `child-unref.ts#spawnCollectStdoutResult`, which resolves on whichever of
 * "close" or the timeout handler's own settle lands first). This function has
 * no way to observe that outcome — it runs strictly BEFORE the caller's
 * promise resolves — so it always records the escalation it actually
 * attempted; callers whose escalation kind can fire on that race classify it
 * as informational rather than a warning (see
 * `degradation-ledger.ts`'s `resource-sampler-scanner-escalated` doc comment).
 */
export async function terminateScannerChild(
	child: ChildProcess,
	options: TerminateScannerChildOptions,
): Promise<SpawnTimeoutKill> {
	const pid = child.pid;
	// No `confirmIdentity`: the scanner is our own child, so the kill never
	// reports "changed".
	// Node has already reaped a child that exited while its pipes were still
	// open, so the OS may have given the pid to another process (#4909).
	const reaped =
		typeof child.exitCode === "number" || typeof child.signalCode === "string";
	const outcome = reaped
		? "gone"
		: typeof pid === "number" && pid > 0
			? await killPidTree(pid, {
					verifyAttempts: options.verifyAttempts,
					verifyIntervalMs: options.verifyIntervalMs,
				})
			: "invalid";
	incrementDegradationCount({
		kind: options.kind,
		subject: `${isWindows ? "win32-cim" : "posix-ps"}#${pid ?? "no-pid"}`,
		reason: `scan exceeded its ${options.timeoutMs}ms timeout; tree kill reported ${outcome}`,
	});
	return outcome;
}

/** Hard bound on the enumeration child. The 2026-08-20 incident measured the
 *  Windows CIM query at 9344ms under session_start contention; this caps the
 *  worst case rather than trusting the median. */
export const BACKSTOP_SCAN_TIMEOUT_MS = 5_000;

/**
 * The one command-line match rule: which processes are CANDIDATES for the
 * backstop at all. It never authorizes a kill; ownership does (`isOwnerDead`).
 *
 * POSIX: the marker at a token boundary anywhere in the command line. Safe
 * because a kill also needs the `PI_LENS_OWNER` tag pi-lens put on its own
 * child.
 *
 * Windows: no tag exists, so the match is the whole proof that this is a
 * pi-lens server and it is anchored (#5699 review F1). The marker counts only
 * as the process's own image (`gopls.exe`) or, for a server run by a shared
 * runtime, as the launched script (`yaml-language-server`, `Start-EditorServices.ps1`),
 * jar (`org.eclipse.equinox.launcher_1.6.900.jar`) or the package directory
 * under `node_modules` that holds it. Never a substring of another argument or
 * of an arbitrary directory, and only under an image its own server declares.
 * A command this cannot tokenize or place is not a match: a server whose launch
 * form is not listed is left alone, never guessed at.
 */
export function matchesManagedBinary(
	command: string,
	markers: readonly ManagedMarker[],
	platform: NodeJS.Platform = process.platform,
): boolean {
	return markers.some((marker) =>
		platform === "win32"
			? matchesWindowsLaunch(command, marker)
			: matchesPosixMarker(command, marker.name),
	);
}

function matchesPosixMarker(command: string, name: string): boolean {
	// `_` closes the boundary so a versioned jar
	// (`org.eclipse.equinox.launcher_1.6.900.jar`) names its marker (#5699 F3).
	return new RegExp(
		String.raw`(?:^|[\s/\\"'])${escapeRegExp(name)}(?=$|[\s/\\"'._-])`,
		"i",
	).test(command);
}

/** `CommandLineToArgvW` without its backslash-quote rule: quotes group, and an
 *  unbalanced quote is no tokenization at all. */
function splitWindowsCommandLine(command: string): string[] | undefined {
	const tokens: string[] = [];
	let token = "";
	let started = false;
	let quoted = false;
	for (const char of command) {
		if (char === '"') {
			quoted = !quoted;
			started = true;
		} else if (!quoted && /\s/.test(char)) {
			if (started) tokens.push(token);
			token = "";
			started = false;
		} else {
			token += char;
			started = true;
		}
	}
	if (quoted) return undefined;
	if (started) tokens.push(token);
	return tokens;
}

const pathBase = (token: string): string => /[^\\/]*$/.exec(token)![0]; // NOSONAR S8786: an argv[0] or script path of a process, at most the kernel's 128 KiB per-argument limit on Linux; quadratic on a long slash-free run (#6253)

/** The flag that carries the launched file for runtimes that take it so. */
const LAUNCH_FLAG: Readonly<Record<string, string>> = {
	"java.exe": "-jar",
	"pwsh.exe": "-file",
	"powershell.exe": "-file",
};

/** The file a shared runtime was told to run, or undefined when none is named. */
function launchedFile(argv: string[], image: string): string | undefined {
	const flag = LAUNCH_FLAG[image];
	if (flag !== undefined) {
		const at = argv.findIndex((arg, i) => i > 0 && arg.toLowerCase() === flag);
		return at < 0 ? undefined : argv[at + 1];
	}
	return argv.slice(1).find((arg) => !/^[-/]/.test(arg));
}

function matchesWindowsLaunch(command: string, marker: ManagedMarker): boolean {
	const argv = splitWindowsCommandLine(command);
	const argv0 = argv?.[0];
	if (argv === undefined || argv0 === undefined) return false;
	let image = pathBase(argv0).toLowerCase();
	if (!image.includes(".")) image += ".exe"; // npm shims run a bare `node`
	if (!marker.images.some((own) => own.toLowerCase() === image)) return false;
	const name = marker.name.toLowerCase();
	const stem = image.replace(/\.exe$/, "");
	if (stem === name || stem.startsWith(`${name}-`)) return true; // its own image
	const file = launchedFile(argv, image);
	if (file === undefined) return false;
	const base = pathBase(file).toLowerCase();
	if (
		new RegExp(
			`^${escapeRegExp(name)}(?:\\.[a-z0-9]+|_\\d[\\w.-]*\\.jar)?$`,
		).test(base)
	)
		return true;
	// A node package launched through its entry file: `node_modules\<marker>\lib\cli.mjs`.
	const parts = file.toLowerCase().split(/[\\/]+/);
	const at = parts.indexOf("node_modules");
	return at >= 0 && parts[at + 1] === name;
}

/**
 * Fire-and-forget REGISTRY-INDEPENDENT backstop sweep (#658): finds
 * pi-lens-managed LSP/scanner processes the registry-driven `sweepOrphans`
 * can never see again once their registry trace is lost (a stale-heartbeat
 * entry removal, or a `killPidTree` call that failed silently) — enumerates
 * live OS processes by known binary name, and kills any that are both
 * untracked and have a confirmed-dead parent. A strictly ADDITIVE second
 * layer: `sweepOrphans`'s registry-driven path is untouched and remains the
 * cheap, correct common case.
 *
 * Kill-attempt retry: deliberately NO separate retry-tracking state. A
 * process that survives its kill stays alive, untracked, and dead-parented,
 * so the next sweep re-classifies it as eligible and tries again. #1857 added
 * the missing half of that story: the survivor is now RECORDED, by identity,
 * through `incrementDegradationCount`, instead of being counted as a reap.
 *
 * Cost and cadence (#1857): the sweep is deferred off the session_start
 * critical path by `scheduleUntrackedOrphanSweep`, its enumeration child has
 * a hard `BACKSTOP_SCAN_TIMEOUT_MS` timeout, and a machine-wide wall-clock
 * cooldown stops every session from paying for it. The cooldown is a
 * TIMESTAMP FILE, not a process-lifetime latch: it re-arms by the clock, so a
 * long-lived host whose sessions keep starting keeps reaping, and a session
 * that outlives the cooldown is no worse off than before, when the sweep ran
 * exactly once at its start.
 *
 * Mutual exclusion (#1864 review F1): the cooldown check and the stamp write
 * were a read-check-write, and an atomic rename makes each WRITE atomic
 * without making the PAIR exclusive — two sessions starting together both read
 * "no stamp", both wrote, and both swept. The claim now runs under
 * `acquireQuarantinePidFileLock` (clients/bounded-pid-file-lock.ts:179), the
 * repo's existing async cross-process lock for work that spans awaited I/O.
 * The lock is taken FIRST and there is exactly ONE cooldown read, inside it,
 * so check and claim are a single serialized step rather than a pair with a
 * window between them. A contended sweep skips rather than waits: the loser
 * has nothing useful to do, and blocking would put a best-effort background
 * sweep back on somebody's clock.
 *
 * Never throws — every step is wrapped so a reap failure cannot block or
 * crash the caller (session_start).
 */
export async function sweepUntrackedOrphans(
	options: BackstopSweepOptions,
): Promise<BackstopSweepOutcome> {
	const startedAt = Date.now();
	// #4581 review (thread 4303835287): a sweep is not complete until its
	// `finally` has released the backstop lock, so the `onComplete` seam — the
	// one a test awaits instead of polling or sleeping — must fire from there.
	// Firing inside the body handed such a test a sweep that still held the
	// lock, and the next case's fresh lock files raced that release.
	let completed: BackstopSweepOutcome | undefined;
	const recordComplete = (outcome: BackstopSweepOutcome) => {
		completed = outcome;
	};
	if (!isInstanceRegistryEnabled()) {
		// No lock is taken on this path, so the caller's own observer already
		// runs at the settle point.
		return logBackstopOutcome("disabled", startedAt, {}, options.onComplete);
	}
	const cooldownMs = Math.max(0, options.cooldownMs ?? BACKSTOP_COOLDOWN_MS);
	let release: (() => Promise<void>) | null = null;
	try {
		// LOCK FIRST, then read the stamp. The ORDER is the fix. A cooldown
		// check outside the lock followed by a stamp write inside it is still a
		// read-check-write: two processes both pass the outside check before
		// either acquires. Keeping a second check inside the lock as well would
		// leave the outside one doing nothing a mutation could detect, so there
		// is exactly ONE check and it lives inside the lock — check and claim
		// are one serialized step. Locking before an eventual skip costs one
		// mkdir, on a timer that already fired 30 seconds after session start.
		release = await acquireBackstopLock();
		if (release === null) {
			// Another process holds the sweep right now. Not an error, and not a
			// cooldown either — a distinct record, because "somebody else is
			// sweeping" and "we swept recently" have different causes.
			return logBackstopOutcome("concurrent", startedAt, {}, recordComplete);
		}

		const throttled = await isWithinCooldown(Date.now(), cooldownMs, options);
		if (throttled !== undefined) {
			return logBackstopOutcome(
				"cooldown",
				startedAt,
				{
					sinceLastMs: throttled,
				},
				recordComplete,
			);
		}

		// Claim the cooldown slot BEFORE the scan, not after: a sweep that dies
		// mid-scan must not re-run at full cost on every retry.
		await writeBackstopStamp(startedAt);

		const [registry, scan] = await Promise.all([
			readInstanceRegistry(),
			options.getServers().then((servers) =>
				enumerateManagedProcesses(
					managedMarkers(servers),
					managedImageNames(servers),
					{
						timeoutMs: options.scanTimeoutMs,
						verifyAttempts: options.verifyAttempts,
						verifyIntervalMs: options.verifyIntervalMs,
					},
				),
			),
		]);

		const names = scan.names;

		if (scan.status !== "ok") {
			// An enumeration that errored or timed out produced an EMPTY result
			// for a reason that is not "nothing to reap" — record it as such.
			recordDegradationOnce({
				kind: "orphan-backstop-scan-failed",
				subject: isWindows ? "win32-cim" : "posix-ps",
				reason: `process enumeration ${scan.status}`,
			});
			return logBackstopOutcome(
				"error",
				startedAt,
				{
					scanStatus: scan.status,
					scannerKill: scan.timeoutKill,
					scanned: scan.processes.length,
				},
				recordComplete,
			);
		}

		// #3539: on POSIX the owner tag, not the ppid, says whose a process is.
		const pids = scan.processes.map((proc) => proc.pid);
		const tagScan = await readTags(pids);
		if (tagScan.status !== "ok") {
			// A candidate the failed query did not answer reads as untagged and
			// is not reaped this sweep: a sweep that could not tell, not a clean
			// one.
			recordDegradationOnce({
				kind: "orphan-backstop-scan-failed",
				subject: "owner-tag-query",
				reason: `owner tag query ${tagScan.status}; POSIX reap suppressed this sweep`,
			});
		}
		const tags = tagScan.tags;
		// #3538: the start time ties each decision, and each kill, to one
		// process rather than to whatever holds the pid by then. Owners' and
		// parents' starts tell a live owner from a reused pid.
		const { identities } = await queryIdentities([
			...pids,
			...[...tags.values()].map((tag) => tag.pid),
			...scan.processes.map((proc) => proc.parentPid),
		]);
		const partition = partitionBackstopCandidates(
			scan.processes.map((proc) => ({
				...proc,
				start: identities.get(proc.pid)?.start,
				ownerTag: tags.get(proc.pid),
			})),
			registry,
			realIsPidAlive,
			{
				graceMs: options.graceMs,
				startOf: (pid) => identities.get(pid)?.start,
			},
		);

		for (const proc of partition.unknownAge) {
			// A spared kill must never be silent: without this the guard would
			// look identical to "found nothing".
			incrementDegradationCount({
				kind: "orphan-backstop-age-unknown",
				subject: describeManagedProcess(proc, names),
				reason: "OS snapshot reported no usable process creation time",
			});
		}

		const killed: string[] = [];
		const unverified: string[] = [];
		let identityChanged = 0;
		for (const proc of partition.eligible) {
			const identity = describeManagedProcess(proc, names);
			const outcome = await killPidTree(proc.pid, {
				verifyAttempts: options.verifyAttempts,
				verifyIntervalMs: options.verifyIntervalMs,
				confirmIdentity: async () => {
					const now = (await queryIdentities([proc.pid])).identities.get(
						proc.pid,
					);
					// #3539 review F2: the tag and the start came from two reads,
					// and a pid reused between them pairs a dead owner's tag with a
					// live process's start. The tag must still be the one decided on.
					const tagNow = (await readTags([proc.pid])).tags.get(proc.pid);
					return (
						now !== undefined &&
						now.start === proc.start &&
						matchesManagedBinary(now.command, names) &&
						tagNow?.pid === proc.ownerTag?.pid &&
						tagNow?.start === proc.ownerTag?.start
					);
				},
			});
			if (outcome === "changed") {
				identityChanged++;
				continue;
			}
			if (outcome === "gone") {
				killed.push(identity);
				continue;
			}
			unverified.push(identity);
			incrementDegradationCount({
				kind: "orphan-backstop-kill-unverified",
				subject: identity,
				reason: `kill attempted, process still ${outcome === "alive" ? "alive" : "unresolvable"}`,
			});
		}

		const retryAt = scheduleGraceRetryIfNeeded(partition, options);

		return logBackstopOutcome(
			classifyKillOutcome(killed.length, unverified.length),
			startedAt,
			{
				scanStatus: scan.status,
				scanned: scan.processes.length,
				eligible: partition.eligible.length,
				tooFresh: partition.tooFresh.length,
				unknownAge: partition.unknownAge.length,
				unknownStart: partition.unknownStart.length,
				// #3539 review F6: "every candidate untagged" is not "no orphans".
				tagged: tags.size,
				untagged: scan.processes.length - tags.size,
				killed: killed.length,
				killUnverified: unverified.length,
				identityChanged,
				// Identity of the kill, bounded — #1857 item 3. Counts alone can
				// never answer "which process did we kill?".
				killedProcesses: killed.slice(0, BACKSTOP_IDENTITY_LOG_LIMIT),
				unverifiedProcesses: unverified.slice(0, BACKSTOP_IDENTITY_LOG_LIMIT),
				graceRetryInMs: retryAt,
			},
			recordComplete,
		);
	} catch (error) {
		// The sweep must never throw out of session_start — but "threw" is now
		// a distinguishable record rather than a silent absence.
		recordDegradationOnce({
			kind: "orphan-backstop-scan-failed",
			subject: "sweep",
			reason: `sweep threw: ${error instanceof Error ? error.message : String(error)}`,
		});
		return logBackstopOutcome(
			"error",
			startedAt,
			{ threw: true },
			recordComplete,
		);
	} finally {
		if (release) {
			await release().catch(() => {
				// A lock we cannot release goes stale on its own timer.
			});
		}
		if (completed !== undefined) {
			try {
				options.onComplete?.(completed);
			} catch {
				// Test observers must not alter the best-effort sweep outcome.
			}
		}
	}
}

/**
 * The distinguishable states of one backstop sweep. Before #1857 the only
 * record was a `{scanned, killed}` line emitted on the reaped path, so "ran
 * and found nothing", "never ran", and "threw" were the same absence.
 *
 * `reaped` / `partial` / `unverified` exist because collapsing them (#1864
 * review F4) would reproduce the very defect this work fixes, one level up: a
 * sweep that attempted one kill and verified none reported `reaped`, so a
 * health check reading the outcome saw a success where the metadata said
 * `killed: 0, killUnverified: 1`.
 */
export type BackstopSweepOutcome =
	/** Ran, nothing to kill. */
	| "clean"
	/** Every eligible process is verifiably gone. */
	| "reaped"
	/** Some verified kills, at least one survivor. */
	| "partial"
	/** Kills were attempted and NONE could be verified. */
	| "unverified"
	/** The scan or the sweep itself failed. */
	| "error"
	/** Skipped: swept recently. */
	| "cooldown"
	/** Skipped: another process holds the sweep lock right now. */
	| "concurrent"
	/** Skipped: the instance registry is off. */
	| "disabled";

/** Map verified/unverified kill counts onto the outcome. The only place that
 *  mapping exists. */
function classifyKillOutcome(
	killed: number,
	unverified: number,
): BackstopSweepOutcome {
	if (unverified === 0) return killed > 0 ? "reaped" : "clean";
	return killed > 0 ? "partial" : "unverified";
}

export interface BackstopSweepOptions {
	/** The built-in catalog owned by the LSP registry. */
	getServers: () => Promise<readonly { orphanProcess?: LspOrphanProcess }[]>;
	/** Bypass the wall-clock cooldown (tests, the grace re-arm, and any future
	 *  explicit user-triggered reap). Never bypasses the LOCK. */
	force?: boolean;
	cooldownMs?: number;
	graceMs?: number;
	scanTimeoutMs?: number;
	verifyAttempts?: number;
	verifyIntervalMs?: number;
	/**
	 * Whether a sweep that spared a candidate under the spawn grace may arm one
	 * follow-up sweep. Default true; the follow-up itself passes `false`, which
	 * is what bounds the chain at exactly one retry — no latch, no counter.
	 */
	allowGraceRetry?: boolean;
	/** Override the follow-up delay (tests). */
	graceRetryDelayMs?: number;
	/** Test seam: observe a completed sweep without polling or sleeping. */
	onComplete?: (outcome: BackstopSweepOutcome) => void;
	/** Test seam: observe each armed grace retry. */
	onGraceRetryScheduled?: (delayMs: number) => void;
	/**
	 * Test seam: replace the wall-clock arming of the one follow-up sweep, so a
	 * test can run the composed retry itself instead of racing its timer
	 * (#4488). Defaults to {@link scheduleUntrackedOrphanSweep}.
	 */
	graceRetryScheduler?: (
		delayMs: number,
		options: BackstopSweepOptions,
	) => unknown;
}

/**
 * Minimum wall-clock gap between backstop sweeps, machine-wide. The backstop
 * catches processes that are already orphaned and will stay orphaned; it is
 * not time-critical, so paying its cost once per half hour instead of once
 * per session_start removes essentially all of its aggregate cost.
 */
const BACKSTOP_COOLDOWN_MS = 30 * 60 * 1000;

/** How long after session_start the deferred sweep fires. Chosen to clear the
 *  warmup window it was measured starving: `warmup_total` median 3288ms,
 *  worst on record 5480ms (#1857). */
const BACKSTOP_START_DELAY_MS = 30_000;

/** Cap on process identities embedded in one latency record. */
const BACKSTOP_IDENTITY_LOG_LIMIT = 10;

/**
 * Extra margin on top of the spawn grace before the follow-up sweep runs, so
 * a candidate that was 1ms too fresh is comfortably past the grace by the
 * time the retry looks at it again.
 */
const BACKSTOP_GRACE_RETRY_MARGIN_MS = 30_000;

/** How long the sweep lock may be held before another process reclaims it.
 *  Well above the scan timeout plus the kill budget, and irrelevant when the
 *  holder dies — the lock reclaims immediately on a dead owner pid
 *  (clients/bounded-pid-file-lock.ts:90). */
const BACKSTOP_LOCK_STALE_MS = 120_000;

/**
 * Opt-out knob for ARMING the machine-wide orphan backstop. The literal `"1"`
 * keeps the arming timer off and every other value — including `true`, `off`
 * and blank — leaves the default, the boolean-knob literal rule of #5419,
 * pinned for this key by `tests/clients/env-boolean-knob-literals.test.ts`.
 * It is a test-harness knob, not a documented user setting. It is read when
 * the backstop is armed, not at module load, so a harness can hold it for
 * one start and restore it after.
 *
 * The reason a harness wants it: the backstop's one job is to reap processes
 * whose owning pi-lens instance died, and it judges that from the machine's
 * whole process table. A harness that loads the extension inside a live host
 * process is exactly a short-lived owner that dies — its fixture processes
 * carry owner tags pointing at pids the harness has already reaped, so the
 * backstop reads them as foreign orphans and signals them. That is defect shape
 * 50 (a pid reached production kill code from a context that does not own it):
 * the #2042 kill guard records the signal and fails the test file at teardown,
 * and the process it aimed at belongs to whoever runs the suite.
 *
 * Scope is the arming timer only. `sweepUntrackedOrphans` itself stays
 * callable — the reaper's own tests drive it directly, and the one production
 * caller that reaches a sweep by another route names `force`, which is an
 * explicit request to run. #5267.
 */
export const ORPHAN_BACKSTOP_SCHEDULING_ENV = "PI_LENS_DISABLE_ORPHAN_BACKSTOP";

/** True when this process opted out of arming the orphan backstop. */
export function orphanBackstopSchedulingDisabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env[ORPHAN_BACKSTOP_SCHEDULING_ENV] === "1";
}

/**
 * Schedule the backstop sweep OFF the session_start critical path. The timer
 * is `unref`'d, so a settled one-shot `pi --print` exits without waiting and
 * the sweep simply does not happen for that invocation — which is correct: a
 * process too short-lived to reach the delay is also too short-lived to be
 * the right place to spend seconds of CIM time.
 *
 * Returns the armed timer, or undefined when the process opted out of arming
 * ({@link ORPHAN_BACKSTOP_SCHEDULING_ENV}). The grace follow-up runs through
 * this function too, so the opt-out holds the whole chain off.
 */
export function scheduleUntrackedOrphanSweep(
	delayMs: number = BACKSTOP_START_DELAY_MS,
	options: BackstopSweepOptions,
): NodeJS.Timeout | undefined {
	if (orphanBackstopSchedulingDisabled()) return undefined;
	const timer = setTimeout(
		() => {
			void sweepUntrackedOrphans(options).catch(() => {
				// sweepUntrackedOrphans never rejects; belt-and-braces.
			});
		},
		Math.max(0, delayMs),
	);
	timer.unref();
	return timer;
}

/**
 * Arm ONE follow-up sweep when the spawn grace spared a candidate (#1864
 * review F2).
 *
 * Without it, the grace guard could spare an orphan indefinitely: the sweep
 * runs once per session, a candidate younger than the grace is spared, and a
 * long-lived session never looks again. That is a regression against the old
 * always-at-session-start sweep, which at least re-examined the process every
 * session.
 *
 * The retry passes `force` (the cooldown it would otherwise hit is the stamp
 * this same sweep just wrote) and `allowGraceRetry: false`, so the chain is
 * exactly one deep. It still takes the lock, so it cannot race a concurrent
 * sweep. Residual: if the process exits before the timer fires, the spared
 * candidate waits for the next session's sweep — the retry is unref'd, and a
 * background reap must never hold a settled one-shot open.
 *
 * Returns the delay armed, or undefined when nothing was spared.
 */
function scheduleGraceRetryIfNeeded(
	partition: BackstopPartition,
	options: BackstopSweepOptions,
): number | undefined {
	if (options.allowGraceRetry === false) return undefined;
	if (partition.tooFresh.length === 0) return undefined;
	const graceMs = Math.max(0, options.graceMs ?? BACKSTOP_SPAWN_GRACE_MS);
	const delayMs = Math.max(
		0,
		options.graceRetryDelayMs ?? graceMs + BACKSTOP_GRACE_RETRY_MARGIN_MS,
	);
	// The one-retry budget rides with the options, never with the scheduler, so
	// a test that runs the follow-up itself still sweeps the real retry shape.
	const { graceRetryScheduler, ...retryBase } = options;
	const retryOptions: BackstopSweepOptions = {
		...retryBase,
		force: true,
		allowGraceRetry: false,
	};
	(graceRetryScheduler ?? scheduleUntrackedOrphanSweep)(delayMs, retryOptions);
	options.onGraceRetryScheduled?.(delayMs);
	return delayMs;
}

/** Serialize the sweep across processes. Returns null when another process
 *  holds it — the caller skips rather than waits (`waitMs: 0`). */
async function acquireBackstopLock(): Promise<(() => Promise<void>) | null> {
	try {
		return await acquireQuarantinePidFileLock(
			path.join(
				resolveBackstopStateDir(getGlobalPiLensDir()),
				"orphan-backstop.lock",
			),
			{
				waitMs: 0,
				retryMs: 50,
				staleMs: BACKSTOP_LOCK_STALE_MS,
				timeoutMessage: "orphan backstop sweep lock contended",
				onContention: "skip-log",
				logContention: () => {
					// The caller emits the `concurrent` record; nothing to add here.
				},
			},
		);
	} catch {
		// A lock we cannot even attempt (unwritable global dir) must not disable
		// the backstop — fall through unlocked, exactly as before this fix.
		return async () => {};
	}
}

/** Milliseconds since the last sweep when the cooldown is in force, else
 *  undefined. Centralized so the pre-check and the in-lock re-check cannot
 *  drift apart. */
async function isWithinCooldown(
	now: number,
	cooldownMs: number,
	options: BackstopSweepOptions,
): Promise<number | undefined> {
	if (cooldownMs <= 0 || options.force) return undefined;
	const lastSweepAt = await readBackstopStamp();
	if (lastSweepAt === undefined) return undefined;
	const sinceLastMs = now - lastSweepAt;
	return sinceLastMs < cooldownMs ? sinceLastMs : undefined;
}

/** The backstop's owner-tag read, bounded like its other scanner queries. */
function readTags(pids: number[]) {
	return readOwnerTags(pids, {
		timeoutMs: BACKSTOP_SCAN_TIMEOUT_MS,
		onTimeout: (child) =>
			terminateScannerChild(child, {
				kind: "orphan-backstop-scanner-escalated",
				timeoutMs: BACKSTOP_SCAN_TIMEOUT_MS,
			}),
	});
}

/** Short, stable identity for one managed process: which binary, which pid.
 *  Full command lines are user paths and can be long, so the record carries
 *  the matched managed-binary name plus the pid. */
function describeManagedProcess(
	proc: OsProcessInfo,
	names: readonly ManagedMarker[],
): string {
	const matched = names.find((marker) =>
		matchesManagedBinary(proc.command, [marker]),
	);
	return `${matched?.name ?? "unknown"}#${proc.pid}`;
}

function logBackstopOutcome(
	outcome: BackstopSweepOutcome,
	startedAt: number,
	metadata: Record<string, unknown>,
	onComplete?: (outcome: BackstopSweepOutcome) => void,
): BackstopSweepOutcome {
	try {
		logLatency({
			type: "phase",
			phase: "orphan_backstop_reaped",
			filePath: "",
			durationMs: Date.now() - startedAt,
			metadata: { outcome, ...metadata },
		});
	} catch {
		// best-effort logging only
	}
	try {
		onComplete?.(outcome);
	} catch {
		// Test observers must not alter the best-effort sweep outcome.
	}
	return outcome;
}

/** Machine-wide cooldown stamp. A file, not a module-level flag: the sweep is
 *  machine-scoped (every pi-lens process shares one OS process table), and
 *  process-lifetime state cannot express "30 minutes have passed". */
function backstopStampPath(): string {
	return path.join(
		resolveBackstopStateDir(getGlobalPiLensDir()),
		"orphan-backstop.json",
	);
}

async function readBackstopStamp(): Promise<number | undefined> {
	try {
		const raw = await fs.promises.readFile(backstopStampPath(), "utf8");
		const parsed: unknown = JSON.parse(raw);
		const value = (parsed as { lastSweepAt?: unknown } | null)?.lastSweepAt;
		return typeof value === "number" && Number.isFinite(value)
			? value
			: undefined;
	} catch {
		// Absent or unreadable ⇒ no cooldown in force, so the sweep runs. A
		// corrupt stamp must never be able to disable the backstop permanently.
		return undefined;
	}
}

async function writeBackstopStamp(at: number): Promise<void> {
	try {
		await fs.promises.mkdir(resolveBackstopStateDir(getGlobalPiLensDir()), {
			recursive: true,
		});
		await writeFileAtomicAsync(
			backstopStampPath(),
			JSON.stringify({ lastSweepAt: at }),
		);
	} catch {
		// best-effort — a stamp we cannot persist just means the next session
		// pays for another sweep, never a crash.
	}
}

/** #5985 L4: a dead instance's recorded child the leader kill did not take. */
export interface GroupSearch {
	pgid: number;
	serverId: string;
	instance: InstanceEntry;
	owner: OwnerTag;
}

/**
 * The process groups a sweep asks about (#5985 L4): every recorded child of a
 * dead instance whose leader is gone. A child spawned `detached` leads its
 * own group under its pid, and the group outlives the leader under that
 * number. A live leader is judged by its recorded start, as before, never
 * here. An instance with no recorded start has no incarnation a tag can name:
 * no proof, so no search. Pure.
 */
export function groupSearches(
	decision: OrphanReapDecision,
	isPidAlive: (pid: number) => boolean,
): GroupSearch[] {
	const searches: GroupSearch[] = [];
	for (const instance of decision.deadInstances) {
		const start = instance.processStart;
		if (start === undefined) continue;
		for (const child of instance.lspChildren) {
			if (isPidAlive(child.pid)) continue;
			searches.push({
				pgid: child.pid,
				serverId: child.serverId,
				instance,
				owner: { pid: instance.pid, start },
			});
		}
	}
	return searches;
}

/**
 * Whether group `pgid` is the dead host's child's (#5985), by
 * `judgeGroupOwner`: a member carries `owner`'s tag. A group on a reused
 * number carries another owner's tag or none, and a group the sweeper itself
 * belongs to would take the sweeper with it (F2): neither is taken.
 * Undefined when the members could not be listed, or none proves it and
 * some member's tag could not be read (B2), recorded once per kind.
 */
async function groupOwnedBy(
	pgid: number,
	owner: OwnerTag,
): Promise<boolean | undefined> {
	const options = {
		timeoutMs: BACKSTOP_SCAN_TIMEOUT_MS,
		purpose: "signal" as const,
		observedAfter: Date.now(),
		onTimeout: (child: ChildProcess) =>
			terminateScannerChild(child, {
				kind: "orphan-backstop-scanner-escalated",
				timeoutMs: BACKSTOP_SCAN_TIMEOUT_MS,
			}),
	};
	const listing = await queryProcessTable({ fields: ["pid", "pgid"] }, options);
	if (listing.status !== "ok") {
		recordDegradationOnce({
			kind: "orphan-backstop-scan-failed",
			subject: "group-members",
			reason: `process-group member listing ${listing.status}; the dead instance's entry is kept`,
		});
		return undefined;
	}
	const members = listing.rows
		.filter((row) => row.pgid === pgid)
		.map((row) => row.pid);
	if (members.length === 0) return false;
	const {
		tags,
		status,
		unreadable = [],
	} = await readOwnerTags(members, options);
	const verdict =
		status === "ok"
			? judgeGroupOwner({ members, tags, unreadable }, owner)
			: "unconfirmed";
	if (verdict === "unconfirmed") {
		recordDegradationOnce({
			kind: "orphan-backstop-scan-failed",
			subject: "group-owner-tags",
			reason: `owner-tag read ${status === "ok" ? "could not read a member" : status}; the dead instance's entry is kept`,
		});
		return undefined;
	}
	return verdict === "owned";
}

/**
 * End a dead host's group whose leader is gone (#5985 L4). The proof is read
 * immediately before the signal, as #3538's re-check asks. The signal goes to
 * the group only: the leader's pid may name another process now, so there is
 * no direct-pid fallback. Verified by the group's absence.
 */
async function killOwnedGroup(
	search: GroupSearch,
): Promise<KillOutcome | "absent" | "foreign" | "unreadable"> {
	if (realIsProcessGroupGone(search.pgid)) return "absent";
	const owned = await groupOwnedBy(search.pgid, search.owner);
	if (owned === undefined) return "unreadable";
	if (!owned) return "foreign";
	try {
		process.kill(-search.pgid, "SIGKILL");
	} catch {
		// none: the group may have ended first; the verify below reads it.
	}
	return verifyPidGone(search.pgid, {
		isPidAlive: (pgid) => !realIsProcessGroupGone(pgid),
	});
}

/**
 * Fire-and-forget orphan sweep: reads the registry, decides what's dead via
 * `decideOrphanReaping`, kills orphaned LSP children (by pid, with a
 * marker-based command-line search fallback), then drops fully-dead
 * instances from the registry. Never throws — every step is wrapped so a
 * reap failure cannot block or crash the caller (session_start).
 */
export async function sweepOrphans(): Promise<void> {
	if (!isInstanceRegistryEnabled()) return;
	const startedAt = Date.now();
	try {
		const registry = await readInstanceRegistry();
		if (registry.length === 0) return;
		// #3539 review F1: a pid means something only inside its pid namespace.
		// `~/.pi-lens` can be shared by instances in different namespaces (a
		// container, a sandbox), and read from this one another namespace's
		// live host pid names some other process, or none. Such an entry is
		// never judged dead here; only its heartbeat can retire it.
		const ownNamespace = ownPidNamespace();
		const judgeable = (entry: InstanceEntry) =>
			isInPidNamespace(entry, ownNamespace);

		// Identity verification before any pid kill (recycled-pid guard): fetch
		// the command line and start time of every recorded child pid, and of
		// every host pid (#3538: a host pid that started at another time is a
		// reused pid, so its instance is dead), in ONE batched query, then let
		// the pure decision function verify each live child's identity against
		// what was recorded at spawn. A pid whose identity can't be fetched is
		// treated as unverifiable and never killed by pid — the marker-search
		// fallback may still catch it.
		const candidatePids = registry.flatMap((instance) => [
			instance.pid,
			...instance.lspChildren.map((child) => child.pid),
		]);
		const { identities, failed } = await queryIdentities(candidatePids);
		const matchProcess = buildIdentityMatcher(identities);

		const decision = decideOrphanReaping(
			registry,
			realIsPidAlive,
			matchProcess,
			Date.now(),
			(pid) => identities.get(pid)?.start,
			judgeable,
		);

		// #1857 class sweep: the registry-driven path spelled the same
		// attempt-counted-as-kill defect as the backstop, so it gets the same
		// verified accounting and the same bounded, identity-carrying record.
		let killedCount = 0;
		let unverifiedCount = 0;
		let identityChangedCount = 0;
		const killedServerIds: string[] = [];

		// #5985: a dead instance keeps its entry while a kill of one of its
		// children's groups is unconfirmed: the entry is the only record the
		// next sweep can act on.
		const unconfirmed = new Set<InstanceEntry>();
		const ownerOf = new Map<number, InstanceEntry>();
		for (const instance of decision.deadInstances)
			for (const child of instance.lspChildren)
				ownerOf.set(child.pid, instance);

		const account = (
			pid: number,
			serverId: string,
			outcome: KillOutcome,
			owner: InstanceEntry | undefined,
		) => {
			if (outcome === "changed") {
				identityChangedCount++;
				return;
			}
			if (outcome === "gone") {
				killedCount++;
				killedServerIds.push(serverId);
				return;
			}
			if (owner && outcome === "alive") unconfirmed.add(owner);
			unverifiedCount++;
			incrementDegradationCount({
				kind: "orphan-reap-kill-unverified",
				subject: `${serverId}#${pid}`,
				reason: `kill attempted, process still ${outcome === "alive" ? "alive" : "unresolvable"}`,
			});
		};
		// #3538: the decision above is one query old by the time each kill
		// runs, so every kill asks again, immediately before its signal.
		const killAndAccount = async (
			pid: number,
			serverId: string,
			stillSame: (now: Map<number, ProcessIdentity>) => boolean,
		) => {
			const outcome = await killPidTree(pid, {
				confirmIdentity: async () =>
					stillSame((await queryIdentities([pid])).identities),
			});
			account(pid, serverId, outcome, ownerOf.get(pid));
		};

		for (const child of decision.childrenToKill) {
			await killAndAccount(child.pid, child.serverId, (now) =>
				buildIdentityMatcher(now)(child.pid, child),
			);
		}

		// #5985 L4: a recorded child whose leader is gone (or is another
		// process now) may have left its process group alive. Its owner record
		// names the group, and a member carrying the dead host's owner tag
		// proves the group is that host's, so the group is killed and the
		// entry kept until it is gone. POSIX only: Windows has no groups.
		if (!isWindows) {
			for (const search of groupSearches(decision, realIsPidAlive)) {
				const outcome = await killOwnedGroup(search);
				if (outcome === "absent" || outcome === "foreign") continue;
				if (outcome === "unreadable") {
					unconfirmed.add(search.instance);
					continue;
				}
				account(search.pgid, search.serverId, outcome, search.instance);
			}
		}

		for (const search of decision.markerSearches) {
			try {
				const pids = await findPidsByMarkerWindows(search.marker);
				for (const pid of pids) {
					await killAndAccount(
						pid,
						search.serverId,
						(now) => now.get(pid)?.command.includes(search.marker) === true,
					);
				}
			} catch {
				// best-effort — a failed marker search just misses that orphan this sweep
			}
		}

		// Entry removal covers BOTH sets: pid-dead instances AND stale-heartbeat
		// (pid-alive) instances — the latter is record cleanup only (#525);
		// nothing belonging to a stale instance was killed above.
		// Removal is by (pid, start) (#3538), so it cannot take a live entry
		// that shares the pid. #3539: a dead instance whose children could not
		// be judged, because the identity query failed, keeps its entry for the
		// next sweep. Dropping it lost the only record of those children.
		// #5985: so does one whose group kill is unconfirmed.
		const pruneTargets: InstanceIdentity[] = [
			...(failed
				? []
				: decision.deadInstances.filter((dead) => !unconfirmed.has(dead))),
			...decision.staleInstances,
		].map((instance) => ({
			pid: instance.pid,
			processStart: instance.processStart,
			pidNamespace: instance.pidNamespace,
		}));
		if (pruneTargets.length > 0) {
			try {
				await pruneDeadInstances(pruneTargets);
			} catch {
				// best-effort — a stale registry entry is re-evaluated next sweep
			}
		}

		try {
			logLatency({
				type: "phase",
				phase: "orphan_lsp_reaped",
				filePath: "",
				durationMs: Date.now() - startedAt,
				metadata: {
					deadInstances: decision.deadInstances.length,
					staleInstances: decision.staleInstances.length,
					killed: killedCount,
					killUnverified: unverifiedCount,
					identityChanged: identityChangedCount,
					serverIds: killedServerIds,
					markerSearches: decision.markerSearches.length,
				},
			});
		} catch {
			// best-effort logging only
		}
	} catch {
		// The sweep must never throw out of session_start.
	}
}

/** Drop dead-parent AND stale-heartbeat (#525, record-cleanup-only)
 *  instances from the registry. Re-reads immediately before
 *  writing (rather than reusing the earlier `readInstanceRegistry()` snapshot)
 *  under the instance-registry lock so the reaper cannot lose a registration
 *  or heartbeat while pruning.
 *
 *  Exported for the #1217 concurrency regression test; `sweepOrphans` is the
 *  only production caller.
 *
 *  #1217: this used to hand-roll `${target}.tmp-${process.pid}` + rename
 *  instead of going through `atomic-write.ts`, so it never inherited the
 *  #1205 fix — two concurrent prunes in one process staged into one shared
 *  inode and the first rename published it while the second was still
 *  writing. That is reachable here rather than theoretical: this store is
 *  machine-global and written fire-and-forget from `instance-registry.ts`'s
 *  `prunePids` as well, and `readInstanceRegistry` degrades a parse failure
 *  to empty, so a tear dropped EVERY registered instance rather than one
 *  entry. `writeFileAtomicAsync` also cleans up its staging file on a failed
 *  rename, which the hand-rolled copy did not, and puts this writer back on
 *  the same scheme as the other writer of this same file. */
export async function pruneDeadInstances(
	dead: readonly InstanceIdentity[],
): Promise<void> {
	try {
		await pruneDeadRegistryInstances(dead);
	} catch {
		// best-effort
	}
}
