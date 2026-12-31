/**
 * Periodic version refresh for pi-lens's managed tools (#1730, #1747).
 *
 * #1730 covered the npm strategy. #1747 extends the SAME cadence, stamp file,
 * session budget and degradation kind to the other five rather than building a
 * second mechanism: github (27 entries), pip (6), archive (4), maven (1) and
 * gem (1) were all frozen at whatever the installer resolved on day one,
 * because `installTool` only runs when the tool is ABSENT. The only per-
 * strategy difference is the re-resolution step, which lives in
 * `installer/index.ts`'s `refreshManagedTool`.
 *
 * `~/.pi-lens/tools/package.json` records ranges, not versions — `npm install
 * knip` writes `"knip": "^6.4.1"` and a lockfile pinning 6.4.1. Nothing ever
 * re-resolved that range, so the managed copy stayed on the version present at
 * first install for the life of the machine. A managed knip 28 minors behind
 * produced 62 unused-export findings on a tree the same project's own knip
 * reported clean, and acting on those findings deletes live code. Every managed
 * npm tool drifts the same way; a stale pyright or biome is the same wrong
 * verdict, quieter.
 *
 * The policy, and the constraints each part answers:
 *
 * - Bounded. At most `maxPerSession` tools (default 1) are refreshed per
 *   session, and each tool is eligible again only once per `intervalMs`
 *   (default 7 days). A managed tools tree with 22 entries therefore costs at
 *   most one `npm update` spawn per session, never one per run and never a
 *   22-package burst.
 * - Off the hot path. `runManagedToolRefresh` is never awaited by a caller
 *   that serves a user request; `runtime-session.ts` schedules it on an
 *   unref'd background timer after `session_start` has already returned.
 * - Non-blocking for availability. A refresh failure never removes or hides
 *   the installed copy. `npm update` leaves the existing tree in place, and
 *   this module never touches `node_modules` itself, so the current version
 *   keeps serving.
 * - Re-armed per session, not per process. The per-session budget is keyed to
 *   the degradation ledger's session generation, so a long-lived process that
 *   serves many `/new` sessions re-checks eligibility each time — and the
 *   REAL cooldown lives in the persisted stamp, not in process memory, so a
 *   restart loop cannot turn a 7-day cadence into an every-launch one.
 * - Empty is not the same as errored. A missing stamp file means "never
 *   refreshed" and makes every tool eligible. An UNREADABLE stamp file means
 *   the cadence is unknown; the session degrades once and refreshes nothing,
 *   rather than treating unknown as fresh (drift forever) or as stale (a
 *   22-package burst on every session).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { HOOK_WALL_BUDGET_MS } from "../hook-budgets.js";
import { hashContentBytes } from "../content-stamp.js";
import { bounded } from "../deadline-utils.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { commitDurableStoreAsync } from "../durable-store.js";
import {
	isTestMode,
	testOnlyEnv,
	MAX_TIMER_DELAY_MS,
	nonNegativeIntEnv,
	positiveIntEnv,
	testNpmScriptOverride,
} from "../env-utils.js";
import {
	pmBinary,
	resolveNodePackageManager,
	updateArgs,
} from "../package-manager.js";
import {
	cachedOpengrepPackPath,
	OPENGREP_REGISTRY_PACK_URL,
} from "../opengrep-rule-pack.js";
import { stripAnsi } from "../sanitize.js";
import { safeSpawnAsync } from "../safe-spawn.js";
import { logSessionStart } from "../sessionstart-logger.js";
import { downloadInstallerFile } from "./download.js";
import {
	acquireManagedInstallGate,
	assertManagedToolsDirInsidePinnedHome,
	findManagedToolBinary,
	getManagedToolsDir,
	getRefreshableManagedTools,
	installedFileStamp,
	invalidateManagedToolResolution,
	isManagedToolPresent,
	type ManagedToolStrategy,
	npmToolNeedsPostinstall,
	refreshManagedTool,
	resolveManagedNpmBinPath,
	verifyToolBinary,
} from "./index.js";
import {
	releaseManagedToolRefreshSlot,
	reserveManagedToolRefreshSlot,
} from "./managed-tool-refresh-session.js";

const STATE_FILENAME = ".refresh-state.json";
const STATE_VERSION = 1;

/** Default per-tool refresh cadence: once a week. */
const DEFAULT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Cooldown after a FAILED refresh. Shorter than the success cadence — a failure
 * is usually a transient network or registry problem worth retrying sooner —
 * but still a real cooldown, so a permanently offline machine spawns at most
 * one `npm update` per tool per day rather than one per session.
 */
const DEFAULT_RETRY_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PER_SESSION = 1;
const DEFAULT_TIMEOUT_MS = 120_000;

export function refreshIntervalMs(): number {
	return nonNegativeIntEnv(
		"PI_LENS_TOOL_REFRESH_INTERVAL_MS",
		DEFAULT_INTERVAL_MS,
	);
}

export function retryIntervalMs(): number {
	return nonNegativeIntEnv(
		"PI_LENS_TOOL_REFRESH_RETRY_MS",
		DEFAULT_RETRY_INTERVAL_MS,
	);
}

export function maxPerSession(): number {
	return nonNegativeIntEnv(
		"PI_LENS_TOOL_REFRESH_MAX_PER_SESSION",
		DEFAULT_MAX_PER_SESSION,
	);
}

export function refreshTimeoutMs(): number {
	// Zero is invalid for this knob (#6166): the installer reads the same variable
	// with the same rule, and a 0 ms spawn budget times out before it starts.
	return positiveIntEnv(
		"PI_LENS_INSTALL_TIMEOUT_MS",
		DEFAULT_TIMEOUT_MS,
		MAX_TIMER_DELAY_MS,
	);
}

// --- Persisted state ---

export interface ManagedToolRefreshEntry {
	/** When this tool's refresh last ran, successful or not. */
	checkedAt: number;
	/**
	 * Version installed after that run, when it could be read — the meaning
	 * differs per strategy (#1759 review F8), and callers displaying this
	 * value should not assume it is a semver:
	 *   - npm: the version from the installed package's own `package.json`.
	 *   - pip/gem: the tool's own `--version` output, probed after the run
	 *     (there is no manifest pi-lens can read for either).
	 *   - github: the release tag (`v1.2.3`, `2024.03.01`, whatever the repo
	 *     tags with) — NOT a parsed semver.
	 *   - archive/maven: the resolved coordinate itself (the pinned URL or the
	 *     Maven GAV), same as `resolutionId` — these two strategies have no
	 *     independent "installed version" to read.
	 */
	version?: string;
	/**
	 * What the tool's coordinate resolved to at that run — a GitHub release tag,
	 * an archive URL, a Maven GAV (#1747). This is the field that makes "did
	 * anything move?" answerable WITHOUT downloading: a github refresh that sees
	 * the same tag, or an archive refresh that sees the same pinned URL, stops
	 * here. npm and pip/gem leave it unset; their package manager owns the
	 * comparison.
	 */
	resolutionId?: string;
	/**
	 * `ETag` from the last GitHub `releases/latest` response (#1747), replayed as
	 * `If-None-Match`. A 304 answer costs no rate-limit quota and no download,
	 * which is what keeps 27 release-installed tools cheap. Written only after a
	 * SUCCESSFUL refresh: replaying an ETag from a run whose download failed
	 * would turn the retry into a 304 and skip the install forever.
	 */
	etag?: string;
	/**
	 * Size and mtime of the installed file (github, maven, archive). The record
	 * says "unchanged" only while they still match (#6509).
	 */
	file?: string;
	/** The run failed; `retryIntervalMs` applies instead of `intervalMs`. */
	failed?: boolean;
	/**
	 * The last version whose download failed its start check, and when. It is
	 * not downloaded again for `retryIntervalMs`.
	 */
	rejected?: { id: string; at: number };
}

export interface ManagedToolRefreshState {
	version: number;
	tools: Record<string, ManagedToolRefreshEntry>;
}

/**
 * Reading the stamp has three outcomes, and collapsing any two of them is the
 * bug: `empty` (no file yet — everything is genuinely due) must not read as
 * `unreadable` (cadence unknown — refresh nothing this session), and neither
 * may read as `ok` with an empty map.
 */
export type ManagedToolRefreshStateRead =
	| { status: "ok"; state: ManagedToolRefreshState }
	| { status: "empty"; state: ManagedToolRefreshState }
	| { status: "unreadable"; reason: string };

function emptyState(): ManagedToolRefreshState {
	return { version: STATE_VERSION, tools: {} };
}

export function getManagedToolRefreshStatePath(): string {
	return path.join(getManagedToolsDir(), STATE_FILENAME);
}

/** Coerce one parsed entry, dropping anything whose shape we cannot trust. */
function parseEntry(value: unknown): ManagedToolRefreshEntry | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.checkedAt !== "number") return undefined;
	if (!Number.isFinite(candidate.checkedAt)) return undefined;
	const rejected = candidate.rejected as
		| { id?: unknown; at?: unknown }
		| undefined;
	return {
		checkedAt: candidate.checkedAt,
		...(typeof candidate.version === "string" && {
			version: candidate.version,
		}),
		...(typeof candidate.resolutionId === "string" && {
			resolutionId: candidate.resolutionId,
		}),
		...(typeof candidate.etag === "string" && { etag: candidate.etag }),
		...(typeof candidate.file === "string" && { file: candidate.file }),
		...(candidate.failed === true && { failed: true }),
		...(typeof rejected?.id === "string" &&
			typeof rejected.at === "number" && {
				rejected: { id: rejected.id, at: rejected.at },
			}),
	};
}

function parseState(contents: string): ManagedToolRefreshState {
	const parsed: unknown = JSON.parse(contents);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("refresh-state root is not an object");
	}
	const rawTools = (parsed as { tools?: unknown }).tools;
	if (!rawTools || typeof rawTools !== "object" || Array.isArray(rawTools)) {
		throw new Error("refresh-state.tools is not an object");
	}
	const tools: Record<string, ManagedToolRefreshEntry> = {};
	for (const [toolId, value] of Object.entries(
		rawTools as Record<string, unknown>,
	)) {
		const entry = parseEntry(value);
		if (entry) tools[toolId] = entry;
	}
	return { version: STATE_VERSION, tools };
}

export async function readManagedToolRefreshState(): Promise<ManagedToolRefreshStateRead> {
	let contents: string;
	try {
		contents = await fs.readFile(getManagedToolRefreshStatePath(), "utf-8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		// ENOENT is the honest "never refreshed" answer. A permission error or a
		// directory in the file's place is NOT — that is unknown cadence.
		if (code === "ENOENT") return { status: "empty", state: emptyState() };
		return { status: "unreadable", reason: code ?? "read error" };
	}
	try {
		return { status: "ok", state: parseState(contents) };
	} catch (err) {
		return { status: "unreadable", reason: (err as Error).message };
	}
}

/**
 * Commit one tool's stamp under the durable-store lock, merging against
 * whatever a sibling pi-lens process wrote since this process read.
 *
 * A torn or corrupt file is recovered as empty HERE (rather than thrown) so a
 * later commit can replace it. The read path above still reports `unreadable`,
 * which is what suppresses the refresh; this side only has to make sure the
 * file becomes valid again instead of staying corrupt forever.
 *
 * `retainNewerSuccess` is for a FAILURE record (AGENTS.md shape 21): the merge
 * runs under the store lock, i.e. against the bytes on disk now, so a success
 * a sibling wrote while this attempt was in flight is newer work than this
 * attempt's start. Keeping the winner's entry keeps its `version` and its
 * weekly cadence; replacing it with `failed: true` would erase both and demote
 * the tool to the one-day retry (#4780 review, #4786's sibling).
 */
async function writeRefreshStamp(
	toolId: string,
	entry: ManagedToolRefreshEntry,
	options: { retainNewerSuccess?: boolean; onlyRejected?: boolean } = {},
): Promise<void> {
	try {
		await fs.mkdir(getManagedToolsDir(), { recursive: true });
		assertManagedToolsDirInsidePinnedHome(toolId);
		const outcome = await commitDurableStoreAsync<ManagedToolRefreshState>({
			path: getManagedToolRefreshStatePath(),
			deserialize: (contents) => {
				if (contents === undefined) return emptyState();
				try {
					return parseState(contents);
				} catch {
					return emptyState();
				}
			},
			merge: (disk) => {
				const current = disk.tools[toolId];
				if (
					options.retainNewerSuccess === true &&
					entry.failed === true &&
					current !== undefined &&
					current.failed !== true &&
					current.checkedAt >= entry.checkedAt
				) {
					return disk;
				}
				// A rejection outlives failed stamps; a success drops it.
				if (entry.failed === true && current?.rejected !== undefined)
					entry.rejected ??= current.rejected;
				disk.tools[toolId] =
					options.onlyRejected === true && current !== undefined
						? { ...current, rejected: entry.rejected }
						: entry;
				return disk;
			},
			serialize: (disk) => JSON.stringify(disk, null, 2),
			waitMs: 2000,
			retryMs: 25,
			staleMs: 60_000,
			timeoutMessage: "Timed out waiting for managed-tool refresh-state lock",
			onContention: "skip-log",
			logContention: () => {
				logSessionStart(
					`managed-tool-refresh ${toolId}: stamp deferred because another process owns the lock`,
				);
			},
		});
		if (outcome.kind === "written") {
			const committed = outcome.value;
			if (!options.onlyRejected && committed.tools[toolId] !== entry) {
				// The merge kept another writer's newer success: one bounded record, and
				// the caller's failure record still stands (only the stamp is kept).
				logSessionStart(
					`managed-tool-refresh ${toolId}: kept a newer successful stamp (checkedAt ${committed.tools[toolId]?.checkedAt ?? "unknown"}) — this failure does not replace it`,
				);
			}
			return;
		}
		if (outcome.kind === "contention" && outcome.deferred) return;
		if (
			outcome.kind === "contention" ||
			outcome.kind === "refused" ||
			outcome.kind === "failed" ||
			outcome.kind === "hook-failed"
		)
			throw outcome.error;
		throw new Error(
			`managed-tool-refresh stamp commit unexpectedly ${outcome.kind}`,
		);
	} catch (err) {
		// A stamp that cannot be written means this tool is eligible again next
		// session. That is noisier than intended but never wrong, so it degrades
		// rather than throwing into the background timer.
		recordDegradationOnce({
			kind: "managed-tool-refresh",
			subject: toolId,
			reason: `stamp write failed: ${(err as Error).message}`,
		});
		logSessionStart(
			`managed-tool-refresh ${toolId}: stamp write failed (${(err as Error).message})`,
		);
	}
}

/** Record that `id` failed its start check, leaving the rest of the record. */
export async function stampRejectedStart(
	toolId: string,
	id: string,
	now: number = Date.now(),
): Promise<void> {
	await writeRefreshStamp(
		toolId,
		{ checkedAt: now, failed: true, rejected: { id, at: now } },
		{ onlyRejected: true },
	);
}

/** When `id` may be downloaded again, or undefined when it may be now. */
export async function rejectedStartRetryAt(
	toolId: string,
	id: string,
	now: number = Date.now(),
): Promise<number | undefined> {
	const read = await readManagedToolRefreshState();
	if (read.status === "unreadable") return undefined;
	const rejected = read.state.tools[toolId]?.rejected;
	if (rejected?.id !== id) return undefined;
	const until = rejected.at + retryIntervalMs();
	return now < until ? until : undefined;
}

/**
 * Record that a tool was just INSTALLED, so the cadence starts from the install
 * (#1747).
 *
 * An install has performed the freshest possible resolution, so leaving the
 * stamp absent would make the refresh treat a brand-new tool as never checked
 * and re-resolve it the moment the timer next fired. Recording the resolution
 * identity here is also what spares the archive and maven entries a redundant
 * re-download: their refresh compares the recorded pin against the registry's,
 * and an install writes exactly the pin it used.
 *
 * Called from `installer/index.ts`'s `finishInstallAttempt` for every strategy
 * EXCEPT npm — npm stamps itself via `stampManagedToolInstalled` below, which
 * also captures the installed version; this funnel would otherwise overwrite
 * that version-bearing stamp with a version-less one milliseconds later.
 */
export async function stampManagedToolInstall(
	toolId: string,
	resolutionId?: string,
	now: number = Date.now(),
): Promise<void> {
	// A version and the file it names are recorded together, or neither.
	const file =
		resolutionId === undefined ? undefined : await installedFileStamp(toolId);
	await writeRefreshStamp(toolId, {
		checkedAt: now,
		...(resolutionId !== undefined && { resolutionId }),
		...(file !== undefined && { file }),
	});
}

/**
 * Stamp a tool as freshly resolved, without refreshing it.
 *
 * Called right after a successful managed npm install (#1746 review F4). An
 * install already resolved the range against the registry seconds ago, so the
 * tool is by definition current. Without this stamp a fresh machine that
 * installs 22 tools on day one has 22 tools with no stamp, and then burns the
 * next 22 sessions running `npm update` on packages installed minutes earlier.
 *
 * Best-effort by design: a missing stamp costs one wasted update, never a
 * wrong version, so it must not fail an install.
 */
export async function stampManagedToolInstalled(
	toolId: string,
	packageName: string,
	now: number = Date.now(),
): Promise<void> {
	const version = await readInstalledVersion(packageName);
	await writeRefreshStamp(toolId, {
		checkedAt: now,
		...(version !== undefined && { version }),
	});
}

// --- Per-session budget ---

// --- Candidate selection ---

export interface RefreshCandidate {
	toolId: string;
	strategy: ManagedToolStrategy;
	/** npm/pip/gem only; github/maven/archive resolve from their own spec. */
	packageName?: string;
	/** npm only — what `refreshNpmOne` verifies after `npm update`. */
	binaryName?: string;
	checkArgs: string[];
	verificationTimeoutMs: number;
	/**
	 * npm only — see `packageEntryVerification`. Carried through so the refresh
	 * verifies the binary exactly the way the install did (#2722).
	 */
	packageEntryOf?: string;
	/** npm only — every installed registry id covered by this package update. */
	coveredToolIds?: string[];
}

/**
 * Registry entries that are BOTH refreshable and actually installed where
 * pi-lens installs. An entry pi-lens has never installed has no version to
 * move, and `npm update`, `pip install -U` or a release download on one would
 * turn a refresh into an unrequested install.
 *
 * The presence check is filesystem-only for every strategy (#1747), so scanning
 * all 60-odd registry entries on a background timer costs no spawn and no
 * network.
 */
async function installedRefreshCandidates(): Promise<RefreshCandidate[]> {
	const candidates: RefreshCandidate[] = [];
	for (const tool of getRefreshableManagedTools()) {
		if (!(await isManagedToolPresent(tool.toolId))) continue;
		candidates.push({
			toolId: tool.toolId,
			strategy: tool.strategy,
			checkArgs: tool.checkArgs,
			verificationTimeoutMs: tool.verificationTimeoutMs ?? 10_000,
			...(tool.packageName !== undefined && { packageName: tool.packageName }),
			...(tool.binaryName !== undefined && { binaryName: tool.binaryName }),
			...(tool.packageEntryOf !== undefined && {
				packageEntryOf: tool.packageEntryOf,
			}),
		});
	}
	const byPackage = new Map<string, RefreshCandidate>();
	const distinct: RefreshCandidate[] = [];
	for (const candidate of candidates) {
		if (candidate.strategy !== "npm" || !candidate.packageName) {
			distinct.push(candidate);
			continue;
		}
		const existing = byPackage.get(candidate.packageName);
		if (existing) {
			existing.coveredToolIds?.push(candidate.toolId);
			continue;
		}
		const representative = { ...candidate, coveredToolIds: [candidate.toolId] };
		byPackage.set(candidate.packageName, representative);
		distinct.push(representative);
	}
	return distinct;
}

/**
 * Which candidates are due, oldest stamp first. A tool with no stamp sorts
 * first (it has never been refreshed); ties break on toolId so the selection
 * is deterministic and a starved tool eventually reaches the front.
 */
export function selectStaleTools(
	candidates: readonly RefreshCandidate[],
	state: ManagedToolRefreshState,
	now: number,
): RefreshCandidate[] {
	const interval = refreshIntervalMs();
	const retry = retryIntervalMs();
	const due = candidates.filter((candidate) => {
		return (candidate.coveredToolIds ?? [candidate.toolId]).some((toolId) => {
			const entry = state.tools[toolId];
			if (!entry) return true;
			const cooldown = entry.failed ? retry : interval;
			return now - entry.checkedAt >= cooldown;
		});
	});
	return due.sort((a, b) => {
		const aAt = Math.min(
			...(a.coveredToolIds ?? [a.toolId]).map(
				(toolId) => state.tools[toolId]?.checkedAt ?? 0,
			),
		);
		const bAt = Math.min(
			...(b.coveredToolIds ?? [b.toolId]).map(
				(toolId) => state.tools[toolId]?.checkedAt ?? 0,
			),
		);
		return aAt !== bAt ? aAt - bAt : a.toolId.localeCompare(b.toolId);
	});
}

// --- Refresh ---

/** Version recorded in an installed package's own `package.json`, if readable. */
async function readInstalledVersion(
	packageName: string,
): Promise<string | undefined> {
	try {
		const raw = await fs.readFile(
			path.join(
				getManagedToolsDir(),
				"node_modules",
				packageName,
				"package.json",
			),
			"utf-8",
		);
		const parsed: unknown = JSON.parse(raw);
		const version = (parsed as { version?: unknown } | null)?.version;
		return typeof version === "string" ? version : undefined;
	} catch {
		return undefined;
	}
}

export type ManagedToolRefreshSkipReason =
	| "disabled"
	| "session-budget"
	| "no-candidates"
	| "state-unreadable"
	| "nothing-due"
	| "tools-dir-escape";

export interface ManagedToolRefreshResult {
	toolId: string;
	strategy: ManagedToolStrategy;
	packageName?: string;
	previousVersion?: string;
	currentVersion?: string;
	changed: boolean;
	/** The updated binary answered `--version`. False also covers a failed spawn. */
	verified: boolean;
	ok: boolean;
	/** npm only: the update left a binary that does not start. */
	broken?: boolean;
	/** True when the package-manager or strategy refresh actually ran. */
	attempted?: boolean;
}

export interface ManagedToolRefreshOutcome {
	skipped?: ManagedToolRefreshSkipReason;
	refreshed: ManagedToolRefreshResult[];
}

/**
 * Refresh one tool, choosing the mechanism its install strategy needs (#1747).
 *
 * npm stays here because it needs the package-manager resolver; every other
 * strategy delegates to `refreshManagedTool` in the installer, which owns the
 * GitHub release query, the `pip install -U` ladder, `gem install`, and the
 * pinned-coordinate comparison for maven/archive. Both halves share ONE budget,
 * ONE stamp file and ONE degradation kind, so adding five strategies does not
 * turn one spawn per session into six.
 */
async function refreshOne(
	candidate: RefreshCandidate,
	entry: ManagedToolRefreshEntry | undefined,
	now: number,
): Promise<ManagedToolRefreshResult> {
	return candidate.strategy === "npm"
		? refreshNpmOne(candidate, now)
		: refreshNonNpmOne(candidate, entry, now);
}

async function refreshNonNpmOne(
	candidate: RefreshCandidate,
	entry: ManagedToolRefreshEntry | undefined,
	now: number,
): Promise<ManagedToolRefreshResult> {
	const previousVersion = entry?.version;
	const startedAt = Date.now();
	const attempt = await refreshManagedTool(candidate.toolId, {
		...(entry?.file !== undefined && { file: entry.file }),
		...(entry?.resolutionId !== undefined && {
			resolutionId: entry.resolutionId,
		}),
		...(entry?.etag !== undefined && { etag: entry.etag }),
		...(previousVersion !== undefined && { version: previousVersion }),
	});
	const elapsedMs = Date.now() - startedAt;

	if (!attempt.ok) {
		if (attempt.declined) {
			// #1759 review F2: the kill switch or the project-trust gate refused
			// BEFORE any strategy ran — nothing was touched, so this is not a
			// failure. No degradation, and deliberately NO stamp: writing one would
			// apply the 24h retry cooldown to a refusal that has nothing to do with
			// the tool, delaying its next real attempt after the block lifts.
			logSessionStart(
				`managed-tool-refresh ${candidate.toolId}: ${candidate.strategy} refresh declined after ${elapsedMs}ms (${attempt.reason ?? "unknown"}) — no stamp written, retried next session`,
			);
			return {
				toolId: candidate.toolId,
				strategy: candidate.strategy,
				...(candidate.packageName !== undefined && {
					packageName: candidate.packageName,
				}),
				previousVersion,
				currentVersion: previousVersion,
				changed: false,
				verified: false,
				ok: false,
				attempted: false,
			};
		}
		// A real failure may have left a stale cached path or probe entry behind
		// (e.g. a partially-cleared install), so the next resolution has to
		// re-probe rather than trust what it had before this attempt (#1759
		// review F1 — the npm path already does this on its own failure branch).
		invalidateManagedToolResolution(candidate.toolId);
		recordDegradationOnce({
			kind: "managed-tool-refresh",
			subject: candidate.toolId,
			reason: `${candidate.strategy} refresh failed: ${attempt.reason ?? "unknown"}`,
		});
		// A replaced copy is not the one the old record named: claim neither.
		const kept = attempt.replaced ? undefined : previousVersion;
		logSessionStart(
			`managed-tool-refresh ${candidate.toolId}: ${candidate.strategy} refresh failed after ${elapsedMs}ms — ${attempt.replaced ? "the previous copy was replaced" : `keeping ${previousVersion ?? "installed"}`} (${attempt.reason ?? "unknown"})`,
		);
		await writeRefreshStamp(
			candidate.toolId,
			{
				checkedAt: now,
				failed: true,
				...(kept !== undefined && { version: kept }),
				...(entry?.resolutionId !== undefined && {
					resolutionId: entry.resolutionId,
				}),
				// The installed file was not touched, so its stamp still holds: a
				// network failure must not cost a reinstall.
				...(entry?.file !== undefined && { file: entry.file }),
				// Deliberately NOT carrying `entry.etag` forward: a stamp that replays
				// the validator of a run whose download failed would get a 304 next
				// time and skip the install that never happened.
			},
			{ retainNewerSuccess: true },
		);
		return {
			toolId: candidate.toolId,
			strategy: candidate.strategy,
			...(candidate.packageName !== undefined && {
				packageName: candidate.packageName,
			}),
			previousVersion,
			currentVersion: kept,
			changed: false,
			// A failed refresh published nothing (#6509); the one exception, an
			// in-place pip/gem upgrade, reports no version above.
			verified: false,
			ok: false,
			attempted: true,
		};
	}

	const currentVersion = attempt.version;
	const changed = !attempt.unchanged;
	const file =
		attempt.resolutionId === undefined
			? undefined
			: await installedFileStamp(candidate.toolId);
	await writeRefreshStamp(candidate.toolId, {
		checkedAt: now,
		...(currentVersion !== undefined && { version: currentVersion }),
		...(attempt.resolutionId !== undefined && {
			resolutionId: attempt.resolutionId,
		}),
		...(attempt.etag !== undefined && { etag: attempt.etag }),
		...(file !== undefined && { file }),
	});
	logSessionStart(
		changed
			? `managed-tool-refresh ${candidate.toolId}: ${previousVersion ?? "unknown"} → ${currentVersion ?? "unknown"} via ${candidate.strategy} (${elapsedMs}ms)`
			: `managed-tool-refresh ${candidate.toolId}: unchanged at ${currentVersion ?? previousVersion ?? "unknown"} via ${candidate.strategy} (${elapsedMs}ms)`,
	);
	return {
		toolId: candidate.toolId,
		strategy: candidate.strategy,
		...(candidate.packageName !== undefined && {
			packageName: candidate.packageName,
		}),
		previousVersion,
		currentVersion,
		changed,
		// `refreshManagedTool` already verifies the artifact it just wrote
		// (`verifyRefreshedArtifact` for github/archive/maven, the `--version`
		// probe for pip/gem) — `ok: true` here already means "and it runs".
		verified: true,
		ok: true,
		attempted: true,
	};
}

async function refreshNpmOne(
	candidate: RefreshCandidate,
	now: number,
): Promise<ManagedToolRefreshResult> {
	// Every npm candidate carries a packageName; `getRefreshableManagedTools`
	// drops the ones that do not.
	const packageName = candidate.packageName as string;

	// #1759 review R2: npm used to spawn `npm update` directly, with none of
	// the kill-switch/trust-gate/lock checks the five other strategies pass
	// through `refreshManagedTool`. Same primitive, same declined-no-op
	// semantics as `refreshNonNpmOne`'s `attempt.declined` branch below: a
	// refusal writes no stamp and records no degradation, so it does not burn
	// the tool's retry cooldown on a block that has nothing to do with it.
	const gateStartedAt = Date.now();
	const gate = await acquireManagedInstallGate(
		`managed tool refresh: ${candidate.toolId}`,
	);
	if (!gate.ok) {
		logSessionStart(
			`managed-tool-refresh ${candidate.toolId}: npm refresh declined after ${Date.now() - gateStartedAt}ms (${gate.reason ?? "unknown"}) — no stamp written, retried next session`,
		);
		return {
			toolId: candidate.toolId,
			strategy: "npm",
			packageName,
			changed: false,
			verified: false,
			ok: false,
			attempted: false,
		};
	}
	try {
		return await performNpmRefresh(candidate, packageName, now);
	} finally {
		await gate.release?.();
	}
}

async function performNpmRefresh(
	candidate: RefreshCandidate,
	packageName: string,
	now: number,
): Promise<ManagedToolRefreshResult> {
	const toolsDir = getManagedToolsDir();
	const previousVersion = await readInstalledVersion(packageName);
	const pm = await resolveNodePackageManager(toolsDir);
	const testNpmScript = testNpmScriptOverride();
	// oxlint-disable-next-line no-restricted-properties -- test-only script, run by the Node test host
	const command = testNpmScript ? process.execPath : pmBinary(pm);
	const args = [
		...(testNpmScript ? [testNpmScript] : []),
		...updateArgs(pm, packageName, {
			ignoreScripts: !npmToolNeedsPostinstall(packageName),
		}),
	];

	const startedAt = Date.now();
	const spawned = await safeSpawnAsync(command, args, {
		cwd: toolsDir,
		timeout: refreshTimeoutMs(),
		ignoreAmbientSignal: true,
		lifetimeCoupled: true,
	});
	const elapsedMs = Date.now() - startedAt;

	if (spawned.status !== 0 || spawned.error) {
		const reason = (spawned.error?.message ?? spawned.stderr ?? "").slice(
			0,
			200,
		);
		const coveredIds = candidate.coveredToolIds?.join(",") ?? candidate.toolId;
		// "Keeping <old version>" would be an unchecked assertion (#1746 review
		// F2). The spawn budget kills the package manager where it stands, which
		// can be mid-write: the tree may hold a new version, a half-written one,
		// or the old one. So report the version that is actually on disk now, and
		// drop the cached resolution either way — a killed package manager can
		// rewrite `.bin` shims without moving the version in `package.json`.
		const onDisk = await readInstalledVersion(packageName);
		invalidateManagedToolResolution(candidate.toolId);
		recordDegradationOnce({
			kind: "managed-tool-refresh",
			subject: candidate.toolId,
			reason: `package ${packageName}, covered ids ${coveredIds}; ${pm} update failed: ${reason || "non-zero exit"}`,
		});
		logSessionStart(
			`managed-tool-refresh ${candidate.toolId}: ${pm} update failed after ${elapsedMs}ms — package ${packageName}, covered ids ${coveredIds}; on disk now ${onDisk ?? "unreadable"} (was ${previousVersion ?? "unknown"}); resolution cache cleared for re-probe (${reason || "non-zero exit"})`,
		);
		await writeRefreshStamp(
			candidate.toolId,
			{
				checkedAt: now,
				failed: true,
				...(onDisk !== undefined && { version: onDisk }),
			},
			{ retainNewerSuccess: true },
		);
		return {
			toolId: candidate.toolId,
			strategy: "npm",
			packageName,
			previousVersion,
			currentVersion: onDisk,
			changed: onDisk !== undefined && onDisk !== previousVersion,
			verified: false,
			ok: false,
			attempted: true,
		};
	}

	const currentVersion = await readInstalledVersion(packageName);
	const changed =
		currentVersion !== undefined && currentVersion !== previousVersion;

	// The update rewrote `node_modules`, so every cached claim about where this
	// tool resolves — the in-memory path cache and the 24h probe cache — is now
	// an assertion about a tree that no longer exists. Drop it BEFORE verifying,
	// so a caller arriving mid-verify re-probes rather than reading the stale
	// entry (#1746 review F2).
	invalidateManagedToolResolution(candidate.toolId);

	// `installNpmTool` treats verification as mandatory: an install that cannot
	// run its own binary is not an install. An UPDATE that leaves an unrunnable
	// binary is the same failure, and it used to pass silently — the version row
	// was written from `package.json` alone, which a half-written tree still
	// answers.
	// Every npm candidate carries a binaryName; `getRefreshableManagedTools`
	// drops npm entries that do not.
	const binaryName = candidate.binaryName as string;
	const binPath = resolveManagedNpmBinPath(binaryName);
	const verified = await verifyToolBinary(
		binPath,
		undefined,
		undefined,
		candidate.verificationTimeoutMs,
		candidate.checkArgs,
		// #2722: the same verification the install used. Without this the daily
		// refresh would demand a `--version` verdict from a server that can never
		// give one — a ~4 MB doomed spawn that stamps the refresh failed forever.
		candidate.packageEntryOf,
	);
	if (!verified) {
		const coveredIds = candidate.coveredToolIds?.join(",") ?? candidate.toolId;
		recordDegradationOnce({
			kind: "managed-tool-refresh",
			subject: candidate.toolId,
			reason: `package ${packageName}, covered ids ${coveredIds}; binary failed verification after ${pm} update (${previousVersion ?? "unknown"} → ${currentVersion ?? "unknown"})`,
		});
		// Deliberately NOT removed. `installNpmTool` deletes a freshly installed
		// package that fails verification because nothing was working before it;
		// here a working tool existed a moment ago, and deleting the tree takes it
		// offline for certain rather than probably. The cache invalidation above is
		// what lets `ensureTool`'s own probe-and-repair path see the breakage and
		// reinstall. Stamped as failed so the shorter retry cooldown applies.
		logSessionStart(
			`managed-tool-refresh ${candidate.toolId}: ${pm} update ran but ${binPath} failed verification; the tool is now broken — package ${packageName}, covered ids ${coveredIds}; resolution cache cleared for re-probe (${elapsedMs}ms)`,
		);
		// No version: the record must not name one whose binary did not start.
		await writeRefreshStamp(
			candidate.toolId,
			{ checkedAt: now, failed: true },
			{ retainNewerSuccess: true },
		);
		return {
			toolId: candidate.toolId,
			strategy: "npm",
			packageName: candidate.packageName,
			previousVersion,
			currentVersion,
			changed,
			verified: false,
			broken: true,
			ok: false,
			attempted: true,
		};
	}

	await writeRefreshStamp(candidate.toolId, {
		checkedAt: now,
		...(currentVersion !== undefined && { version: currentVersion }),
	});
	// The observability row #1730 asks for: a wrong verdict from a managed tool
	// can be traced to the version that produced it, and to the moment it moved.
	logSessionStart(
		changed
			? `managed-tool-refresh ${candidate.toolId}: ${previousVersion ?? "unknown"} → ${currentVersion} via ${pm} update, verified; package ${packageName}, covered ids ${candidate.coveredToolIds?.join(",") ?? candidate.toolId} (${elapsedMs}ms)`
			: `managed-tool-refresh ${candidate.toolId}: unchanged at ${currentVersion ?? previousVersion ?? "unknown"}; package ${packageName}, covered ids ${candidate.coveredToolIds?.join(",") ?? candidate.toolId} (${elapsedMs}ms)`,
	);
	return {
		toolId: candidate.toolId,
		strategy: "npm",
		packageName,
		previousVersion,
		currentVersion,
		changed,
		verified: true,
		ok: true,
		attempted: true,
	};
}

/**
 * The refresh currently running in this process, so a second caller joins it
 * instead of starting a rival one.
 *
 * #1746 review F1: `scheduleManagedToolRefresh` arms on EVERY
 * `handleSessionStart`, and an `npm update` can easily outlive the 30s gap to
 * the next session. Without this, two runs raced through the budget check and
 * both spawned a package manager into the same unlocked managed
 * `node_modules`. The join is the same shape `ensureTool` uses for its own
 * duplicate startup requests (`clients/installer/index.ts:4175-4182`, cleared
 * at `:4314-4318`).
 *
 * This is the local form of the single-flight primitive #1753 proposes. When
 * that lands, this is one of its callers.
 */
let refreshInFlight: Promise<ManagedToolRefreshOutcome> | null = null;

/**
 * A yield tap: called (and awaited) at every point in the walk where a
 * `handleSessionStart` reset could land mid-run. Production never passes one
 * — `noopTap` costs one no-op function call per await site. `tests/support/
 * reset-explorer.ts` fires `resetManagedToolRefreshSession` at a chosen tap
 * to prove the R2-F1 class (#1746) can't recur: see
 * `runManagedToolRefreshForExploration` below and
 * `tests/clients/installer/managed-tool-refresh.test.ts`'s "reset-interleaving
 * explorer (#1840)" block.
 */
type RefreshTap = () => void | Promise<void>;
const noopTap: RefreshTap = () => {};

/**
 * Run one session's worth of managed-tool refresh. Never throws: the caller is
 * a background timer with no one to report to.
 *
 * Concurrent callers share one run. The guard is only process-wide; two pi
 * processes can still refresh at the same time, which the per-tool stamp
 * narrows but does not close. See the PR body for that limit stated plainly.
 */
export function runManagedToolRefresh(
	now: number = Date.now(),
	/**
	 * `rulePack: false` leaves the Opengrep rule pack alone: the session was
	 * started with `--no-opengrep` / `opengrep.enabled=false`, and a disabled
	 * scanner downloads nothing (#4780 review).
	 */
	options: { rulePack?: boolean } = {},
): Promise<ManagedToolRefreshOutcome> {
	const joined = refreshInFlight;
	if (joined) {
		logSessionStart(
			"managed-tool-refresh: joining the refresh already in flight",
		);
		return joined;
	}
	// No `await` between starting the run and publishing it, so no third caller
	// can slip through and start a second one.
	//
	// The clear is unconditional. An identity check (`if (refreshInFlight ===
	// run)`) is the usual companion to this pattern — `package-manager.ts:225`
	// needs one because its map entry can be replaced by a later caller while an
	// older probe is still settling. This slot cannot: the line below is its only
	// writer, and every other caller returns early while it is non-null, so when
	// this `finally` runs the slot still holds `run`. #1746 review round 2 proved
	// that branch unreachable (mutating it to an unconditional clear failed no
	// test), and a branch no input can take is not a guard.
	// The Opengrep rule pack rides the same run (#4765): one entry point, one
	// single-flight slot, one stamp file. It has its own cadence and no spawn
	// budget (a GET and one validate, not a package manager), and never throws.
	const run = executeManagedToolRefresh(now, noopTap)
		.then(async (outcome) => {
			if (options.rulePack !== false && outcome.skipped !== "tools-dir-escape")
				await refreshOpengrepRulePack(now);
			return outcome;
		})
		.finally(() => {
			refreshInFlight = null;
		});
	refreshInFlight = run;
	return run;
}

/**
 * Test-only entry point for `tests/support/reset-explorer.ts`. Calls
 * `executeManagedToolRefresh` directly, bypassing the `refreshInFlight`
 * singleton above — the explorer runs one walk per await point and each must
 * be independent, not coalesced into the previous one. Never call this from
 * production code; production always goes through `runManagedToolRefresh`.
 */
export function runManagedToolRefreshForExploration(
	now: number,
	tap: RefreshTap,
): Promise<ManagedToolRefreshOutcome> {
	return executeManagedToolRefresh(now, tap);
}

async function executeManagedToolRefresh(
	now: number,
	tap: RefreshTap = noopTap,
): Promise<ManagedToolRefreshOutcome> {
	if (process.env.PI_LENS_DISABLE_TOOL_REFRESH === "1") {
		return { skipped: "disabled", refreshed: [] };
	}
	// A record that cannot be written makes its tool due again every session,
	// so a linked `tools` is refused before anything is downloaded.
	try {
		assertManagedToolsDirInsidePinnedHome("refresh");
	} catch (error) {
		logSessionStart("tool-refresh: nothing downloaded: " + String(error));
		return { skipped: "tools-dir-escape", refreshed: [] };
	}
	// Reserve BEFORE any await. Reading the budget here and spending it after
	// the two reads below is the F1 race; `reserveManagedToolRefreshSlot`
	// checks and takes in one synchronous step, and a run that turns out to
	// have nothing to do hands the slot straight back.
	if (!reserveManagedToolRefreshSlot(maxPerSession())) {
		return { skipped: "session-budget", refreshed: [] };
	}
	// Slots this run HOLDS and has not yet spent. Held slots are given back on
	// every exit that never reached a spawn; a spent slot is gone for good.
	let held = 1;
	const releaseReservation = (): void => {
		while (held > 0) {
			releaseManagedToolRefreshSlot();
			held -= 1;
		}
	};

	try {
		const candidates = await installedRefreshCandidates();
		await tap();
		if (candidates.length === 0) {
			releaseReservation();
			return { skipped: "no-candidates", refreshed: [] };
		}

		const read = await readManagedToolRefreshState();
		await tap();
		if (read.status === "unreadable") {
			// Unknown cadence. Refreshing nothing is the only answer that neither
			// drifts forever nor bursts every session; the ledger row is what makes
			// the suppressed cadence visible instead of silent.
			releaseReservation();
			recordDegradationOnce({
				kind: "managed-tool-refresh",
				subject: "refresh-state",
				reason: `refresh state unreadable (${read.reason}); skipping refresh this session`,
			});
			logSessionStart(
				`managed-tool-refresh: state unreadable (${read.reason}) — no tool refreshed this session`,
			);
			return { skipped: "state-unreadable", refreshed: [] };
		}

		const stale = selectStaleTools(candidates, read.state, now);
		if (stale.length === 0) {
			releaseReservation();
			return { skipped: "nothing-due", refreshed: [] };
		}

		// Top the reservation up to cover this run's whole walk, in ONE
		// synchronous block, and capture the total LOCALLY.
		//
		// #1746 review round 2 (R2-F1): the loop used to call
		// `reserveManagedToolRefreshSlot` again for each tool after the previous
		// tool's awaited refresh. `handleSessionStart` zeroes the global counter,
		// and a session start landing inside a 120s `npm update` therefore re-armed
		// the budget the running loop was still spending. Each further session
		// start bought the same loop another tool, so a long update plus a few
		// `/new` calls walked the entire 22-tool stale list. A local allowance
		// cannot be re-armed by anyone: a mid-run reset restores the SESSION's
		// right to start a new run, which is correct, without extending this one.
		const stalePackages = new Set<string>();
		const distinctStale = stale.filter((candidate) => {
			if (candidate.strategy !== "npm" || !candidate.packageName) return true;
			if (stalePackages.has(candidate.packageName)) return false;
			stalePackages.add(candidate.packageName);
			return true;
		});
		const want = Math.min(maxPerSession(), distinctStale.length);
		while (held < want && reserveManagedToolRefreshSlot(maxPerSession())) {
			held += 1;
		}
		let allowance = held;

		const refreshed: ManagedToolRefreshResult[] = [];
		for (const candidate of distinctStale) {
			// Once a spawn happens the slot is spent for good — a failing tool must
			// not hand its slot to the next candidate and turn a budget of one into
			// 22 spawns.
			if (allowance <= 0) break;
			allowance -= 1;
			held -= 1;
			try {
				const result = await refreshOne(
					candidate,
					read.state.tools[candidate.toolId],
					now,
				);
				refreshed.push(result);
				if (result.attempted && candidate.coveredToolIds) {
					for (const toolId of candidate.coveredToolIds) {
						if (toolId === candidate.toolId) continue;
						await bounded(
							writeRefreshStamp(
								toolId,
								{
									checkedAt: now,
									...(!result.broken &&
										result.currentVersion !== undefined && {
											version: result.currentVersion,
										}),
									...(result.ok ? {} : { failed: true }),
								},
								{ retainNewerSuccess: true },
							),
							{
								ms: HOOK_WALL_BUDGET_MS.session_start,
								// The unref'd timer runs after session_start returns, so no
								// live turn signal belongs to this background refresh.
								signal: undefined,
								hook: "session_start",
								label: "writeRefreshStamp:covered-tool",
							},
						);
					}
				}
				await tap();
			} catch (err) {
				recordDegradationOnce({
					kind: "managed-tool-refresh",
					subject: candidate.toolId,
					reason: `refresh threw: ${(err as Error).message}`,
				});
			}
		}
		return { refreshed };
	} finally {
		// A throw before any spawn must not leak the reservation.
		releaseReservation();
	}
}

// --- Opengrep rule pack (#4765) ---

/** The pack's key in the shared stamp file; no managed tool has this id. */
const OPENGREP_PACK_STAMP_ID = "opengrep-rules";
const PACK_FETCH_TIMEOUT_MS = 60_000;
/** Measured 28 to 35 s for the 1074-rule registry pack on a loaded 32-core host. */
const PACK_VALIDATE_TIMEOUT_MS = 180_000;
/** The registry pack is about 2.5 MB; a body past this is not a rule pack. */
const PACK_MAX_BYTES = 16 * 1024 * 1024;
/** A validated pack with fewer rules than this is a stub, not the registry set. */
const PACK_MIN_RULES = 100;

export type OpengrepPackRefreshOutcome =
	| "refreshed"
	| "unchanged"
	| "failed"
	| "declined"
	| "skipped";

/** `PI_LENS_TEST_OPENGREP_PACK_URL` is honoured only in test mode. */
function opengrepPackUrl(): string | undefined {
	// A unit test never reaches semgrep.dev: no override, no fetch.
	if (isTestMode()) return testOnlyEnv("PI_LENS_TEST_OPENGREP_PACK_URL");
	return OPENGREP_REGISTRY_PACK_URL;
}

async function downloadOpengrepPack(
	url: string,
	destination: string,
): Promise<{ bytes: number; sha256: string }> {
	const result = await downloadInstallerFile(
		url,
		destination,
		5,
		// `identity` is load-bearing: semgrep.dev/c/auto answers a client that
		// accepts gzip with the rule set as JSON, and one that does not with YAML
		// (measured 2026-10-23). The CLI loads either from a `.yaml` file; the
		// language server loads the JSON as zero rules and publishes empty
		// diagnostics, which would turn a cached pack into a silent clean scan.
		{ "Accept-Encoding": "identity" },
		PACK_MAX_BYTES,
		// Idle bound (no bytes for 60 s) and elapsed bound (60 s in all, redirect
		// hops included): a server that trickles a byte per window never trips the
		// idle one, and a refresh stuck in the single-flight slot blocks every
		// later refresh in the process.
		PACK_FETCH_TIMEOUT_MS,
		AbortSignal.timeout(PACK_FETCH_TIMEOUT_MS),
	);
	// Fail closed on the form the language server cannot load (see above).
	if (result.prefix.toString("utf-8").trimStart().startsWith("{"))
		throw new Error("registry answered JSON, not the YAML rule file");
	return { bytes: result.bytes, sha256: result.sha256 };
}

/**
 * Prove a downloaded pack loads in the installed Opengrep BEFORE it can replace
 * the working one: a registry rule newer than the binary understands would
 * otherwise fail the language server's init for good, and no findings is worse
 * than the `auto` set it replaces. Fails closed: any exit but 0, or a rule count it cannot
 * read or that is below the floor, rejects the pack.
 */
async function validateOpengrepPack(
	binary: string,
	candidate: string,
): Promise<string | undefined> {
	const spawned = await safeSpawnAsync(
		binary,
		["scan", "--validate", "--config", candidate, "--disable-version-check"],
		{
			cwd: path.dirname(candidate),
			timeout: PACK_VALIDATE_TIMEOUT_MS,
			ignoreAmbientSignal: true,
			lifetimeCoupled: true,
		},
	);
	if (spawned.status !== 0) {
		const detail =
			spawned.stderr.trim() || spawned.failure || `exit ${spawned.status}`;
		return `opengrep --validate failed: ${detail}`.slice(0, 240);
	}
	// Colour codes can sit between the count and `rule(s)` (AGENTS.md shape 63).
	const count = parseOpengrepRuleCount(
		stripAnsi(`${spawned.stdout}\n${spawned.stderr}`),
	);
	const rules = count ?? 0;
	if (rules < PACK_MIN_RULES) {
		return `opengrep --validate reported ${count === undefined ? "no" : rules} rules (floor ${PACK_MIN_RULES})`;
	}
	return undefined;
}

/**
 * The rule count in an `opengrep --validate` summary. `(?<!\d)` starts a match
 * only at the head of a digit run: a suffix of a run matches only if the whole
 * run does, so the answer is the same and a long digit run is scanned once, not
 * once per digit (#6253).
 */
export function parseOpengrepRuleCount(output: string): number | undefined {
	const count = /(?<!\d)(\d+) rule\(s\)/.exec(output);
	return count ? Number(count[1]) : undefined;
}

/** A candidate this old belongs to a refresh that died; nothing live is that slow. */
const PACK_CANDIDATE_MAX_AGE_MS = 60 * 60 * 1000;

/** Remove candidates a killed refresh left beside the cached pack. Never throws. */
async function sweepStaleCandidates(finalPath: string): Promise<void> {
	const dir = path.dirname(finalPath);
	const prefix = `${path.basename(finalPath)}.candidate-`;
	try {
		for (const name of await fs.readdir(dir)) {
			if (!name.startsWith(prefix)) continue;
			const file = path.join(dir, name);
			const { mtimeMs } = await fs.stat(file);
			if (Date.now() - mtimeMs > PACK_CANDIDATE_MAX_AGE_MS)
				await fs.rm(file, { force: true });
		}
	} catch (err) {
		logSessionStart(
			`managed-tool-refresh ${OPENGREP_PACK_STAMP_ID}: could not sweep stale candidates (${(err as Error).message})`,
		);
	}
}

/**
 * Refresh the cached Opengrep registry pack when it is due: download, check,
 * swap atomically, or change nothing.
 *
 * Cadence is the managed tools': weekly after a success, daily after a failure,
 * persisted in the shared stamp file under `opengrep-rules`, so a restart loop
 * cannot turn it into a per-launch download. The run is bounded by a 60 s
 * fetch, a 16 MB body and a 180 s validate.
 *
 * The cached file is replaced only by `rename` of a candidate that parsed and
 * passed `opengrep --validate` in the installed binary, so a reader (the next
 * spawn) sees the whole old pack or the whole new one, and a failure at any
 * step leaves the current pack serving. A failure records ONE degradation per
 * session (`recordDegradationOnce`) and the retry cooldown applies. Never
 * throws: the caller is a background timer.
 */
export async function refreshOpengrepRulePack(
	now: number = Date.now(),
): Promise<OpengrepPackRefreshOutcome> {
	try {
		if (process.env.PI_LENS_DISABLE_TOOL_REFRESH === "1") return "skipped";
		const url = opengrepPackUrl();
		if (!url) return "skipped";
		const binary = await findManagedToolBinary("opengrep");
		// Without the managed binary nothing can validate the pack, and a
		// PATH-only Opengrep keeps `auto` rather than an unchecked pack.
		if (!binary) return "skipped";

		const read = await readManagedToolRefreshState();
		if (read.status === "unreadable") {
			recordDegradationOnce({
				kind: "managed-tool-refresh",
				subject: "refresh-state",
				reason: `refresh state unreadable (${read.reason}); skipping refresh this session`,
			});
			return "skipped";
		}
		const entry = read.state.tools[OPENGREP_PACK_STAMP_ID];
		if (
			entry &&
			now - entry.checkedAt <
				(entry.failed ? retryIntervalMs() : refreshIntervalMs())
		) {
			return "skipped";
		}

		// The gate is the one place the kill switch, the project-trust boundary and
		// the cross-process install lock are judged, so the pack asks it twice and
		// holds it for neither slow phase: once to clear the preconditions
		// (released at once), and once more to swap and stamp. The 60 s fetch and
		// the 180 s validate touch only the pack's own files, and holding the
		// shared install lock across them made an unrelated `ensureTool` wait out
		// its 150 s bound (#4780 review).
		const declined = async (
			phase: string,
		): Promise<OpengrepPackRefreshOutcome> => {
			logSessionStart(
				`managed-tool-refresh ${OPENGREP_PACK_STAMP_ID}: declined (${phase}) — no stamp written, retried next session`,
			);
			return "declined";
		};
		const pre = await acquireManagedInstallGate(
			`managed tool refresh: ${OPENGREP_PACK_STAMP_ID}`,
		);
		if (!pre.ok) return declined(pre.reason ?? "unknown");
		await pre.release?.();

		const finalPath = cachedOpengrepPackPath();
		// Its own name per refresh: a second process that starts while this one is
		// still validating (after a suspended process lost its lock, or simply
		// within the cadence window) never reads, replaces or deletes this file.
		const candidate = `${finalPath}.candidate-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
		const startedAt = Date.now();
		try {
			await fs.mkdir(path.dirname(finalPath), { recursive: true });
			await sweepStaleCandidates(finalPath);
			const { bytes, sha256: digest } = await downloadOpengrepPack(
				url,
				candidate,
			);
			let current: Buffer | undefined;
			try {
				current = await fs.readFile(finalPath);
			} catch (err) {
				// none: ENOENT is the first-run answer (no cached pack to compare with);
				// any other read error is rethrown to the refresh's failure record.
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			}
			if (current && hashContentBytes(current) === digest) {
				await writeRefreshStamp(OPENGREP_PACK_STAMP_ID, {
					checkedAt: now,
					version: digest.slice(0, 12),
				});
				logSessionStart(
					`managed-tool-refresh ${OPENGREP_PACK_STAMP_ID}: unchanged at ${digest.slice(0, 12)} (${Date.now() - startedAt}ms)`,
				);
				return "unchanged";
			}
			const rejected = await validateOpengrepPack(binary, candidate);
			if (rejected) throw new Error(rejected);

			const swap = await acquireManagedInstallGate(
				`managed tool refresh: ${OPENGREP_PACK_STAMP_ID} (swap)`,
			);
			if (!swap.ok) return await declined(swap.reason ?? "unknown");
			try {
				// Another process may have refreshed while this one validated: its
				// stamp moved after the one read above. Its pack is as good as this
				// one, so keep it and drop this candidate (removed in `finally`).
				const after = await readManagedToolRefreshState();
				const latest =
					after.status === "ok"
						? after.state.tools[OPENGREP_PACK_STAMP_ID]
						: undefined;
				if (latest && !latest.failed && latest.checkedAt !== entry?.checkedAt) {
					logSessionStart(
						`managed-tool-refresh ${OPENGREP_PACK_STAMP_ID}: another process refreshed first — keeping its pack`,
					);
					return "skipped";
				}
				await fs.rename(candidate, finalPath);
				await writeRefreshStamp(OPENGREP_PACK_STAMP_ID, {
					checkedAt: now,
					version: digest.slice(0, 12),
				});
			} finally {
				await swap.release?.();
			}
			logSessionStart(
				`managed-tool-refresh ${OPENGREP_PACK_STAMP_ID}: cached pack now ${digest.slice(0, 12)} (${bytes} bytes, ${Date.now() - startedAt}ms)`,
			);
			return "refreshed";
		} catch (err) {
			const reason = (err as Error).message;
			recordDegradationOnce({
				kind: "managed-tool-refresh",
				subject: OPENGREP_PACK_STAMP_ID,
				reason: `rule pack refresh failed: ${reason}`,
			});
			logSessionStart(
				`managed-tool-refresh ${OPENGREP_PACK_STAMP_ID}: refresh failed after ${Date.now() - startedAt}ms — keeping the current pack (${reason})`,
			);
			await writeRefreshStamp(
				OPENGREP_PACK_STAMP_ID,
				{
					checkedAt: now,
					failed: true,
					...(entry?.version !== undefined && { version: entry.version }),
				},
				// A winner that stamped while this attempt was validating keeps its
				// `{checkedAt, version}` and its weekly cadence (shape 21).
				{ retainNewerSuccess: true },
			);
			return "failed";
		} finally {
			try {
				await fs.rm(candidate, { force: true });
			} catch (err) {
				// A later refresh's sweep removes it once it is an hour old; say so.
				logSessionStart(
					`managed-tool-refresh ${OPENGREP_PACK_STAMP_ID}: could not remove ${candidate} (${(err as Error).message})`,
				);
			}
		}
	} catch (err) {
		recordDegradationOnce({
			kind: "managed-tool-refresh",
			subject: OPENGREP_PACK_STAMP_ID,
			reason: `rule pack refresh threw: ${(err as Error).message}`,
		});
		return "failed";
	}
}
