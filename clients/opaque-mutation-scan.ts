/**
 * Opaque-mutation recovery (#2000 phase 2).
 *
 * A bash command whose writes are NOT recognized by
 * `extractWrittenPathsFromCommand` (python/node/perl/PowerShell internal
 * writes, restores) previously bypassed dispatch AND read-guard authorship.
 * This module observes what such a command actually changed.
 *
 * GIT-FIRST STRATEGY: inside a git worktree the pre side records only a
 * TIMESTAMP; the post side asks `git status --porcelain` which files are
 * dirty and keeps those whose mtime falls inside the command's window.
 * This has NO file-universe bound — it works identically on a 10-file site
 * and a 5000-file monorepo, and content-identical rewrites are correctly
 * NOT reported (a false positive the pure stat-diff design produced).
 *
 * NON-GIT FALLBACK: outside git the pre side takes a bounded stat snapshot
 * (cap enforced, cooperative budget) and the post side diffs it — the
 * original design, kept honestly scoped to small non-git trees.
 *
 * Every failure mode yields an explicit UNKNOWN verdict to the caller —
 * never a clean claim (issue invariant 3). All path keys use
 * normalizeMapKey+resolve, joining the mutation-seam's key form.
 *
 * KNOWN LIMITATIONS:
 * - shape 6: stat-diff identity is size+mtimeMs PLUS a budgeted content-hash
 *   confirm (withHashes captures sha256 up to OPAQUE_HASH_BUDGET_BYTES); a
 *   same-tick/same-size rewrite is detected when both sides hashed the file,
 *   and degrades to mtime+size for files past the hash budget. The git path
 *   detects any content change regardless.
 * - INVARIANT 4 (per issue): ignored/vendor paths are EXCLUDED. Under the
 *   git strategy this means writes landing ONLY in .gitignore'd locations
 *   are never reported - an all-ignored write set reads as an empty (clean)
 *   recovery BY SPEC, not by oversight. Codegen targeting dist/build-style
 *   outputs should use explicit redirect destinations so the extractor
 *   recognizes them.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	resolveGitCheckout,
	resolveGitIdentity,
	sameCheckoutOtherRoot,
} from "./review-graph/git-identity.js";
import { collectSourceFilesWithBudgetAsync } from "./source-filter.js";

import { warnIgnoredConfigOnce } from "./config-warn.js";
import { getPiLensGlobalConfigPath } from "./config-locations.js";
import { loadPiLensGlobalConfig } from "./lens-config.js";
import { loadPiLensProjectConfig } from "./project-lens-config.js";
import { getProjectTrustState } from "./project-trust.js";
import { BoundedFifoMap } from "./bounded-cache.js";
import { hashContentBytes } from "./content-stamp.js";
import { SEED_COPY_PREFIX } from "./dispatch/pre-edit-seed.js";
import { scanShellWriteScopes } from "./bash-file-access.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import {
	isAtOrAboveHomeDir,
	isWithinForm,
	normalizeMapKey,
	realpathOrResolve,
	toPosix,
	resolveUnfolded,
} from "./path-utils.js";
import { freshnessFromMtime } from "./freshness.js";
import { getProcessSingleton } from "./process-singletons.js";
import { printOf } from "./project-disk-stamp.js";
import { safeSpawnAsync } from "./safe-spawn.js";
import { createSingleFlight } from "./single-flight.js";
import { truncatedByOutputCap } from "./spawn-output-cap.js";
import { declaredToolWrites } from "./tool-config.js";

interface FileStatEntry {
	mtimeMs: number;
	size: number;
	/**
	 * Content hash, present only when capture ran with `withHashes` and the
	 * cumulative byte budget allowed it. Both sides having hashes upgrades
	 * diff identity from mtime+size to CONTENT - closing the shape-6
	 * same-tick/same-size rewrite hole on the stat-diff path. Absent on
	 * either side -> fall back to mtime+size (documented limitation).
	 */
	hash?: string;
}

/** Stop hashing once this many cumulative bytes were read (per capture). */
const OPAQUE_HASH_BUDGET_BYTES = 8 * 1024 * 1024;

export type FileStatsSnapshot = Map<string, FileStatEntry>;

/** Hard cap on scanned files — beyond it the verdict is coverage-unknown. */
export const OPAQUE_SCAN_MAX_FILES = 2000;

/** How far before recorded start an earlier write may still be attributed. */
const OPAQUE_MTIME_TOLERANCE_MS = 150;

// `--untracked-files=all` lists untracked files individually instead of
// collapsing them per directory (it does NOT add ignored paths — that needs
// `--ignored`), so the worst realistic case is a working tree with a large
// unignored generated or vendored directory, and a rename entry costs two
// paths. 16 MiB is a blast-radius bound on that, well past any tree this can
// answer usefully about, and it is what makes the truncation guard below
// reachable at all (#2100).
const MAX_GIT_STATUS_OUTPUT_BYTES = 16 * 1024 * 1024;

type OpaqueUnknownReason =
	| "walk-failed"
	| "file-cap-exceeded"
	| "entry-budget-exceeded"
	/**
	 * #4905: the root is the home folder or above it (`isAtOrAboveHomeDir`), so
	 * its stat-diff walk is refused outright: it always passes the file cap.
	 */
	| "home-root"
	| "no-git"
	| "git-failed"
	| "git-status-parse-failed"
	| "no-pending-snapshot";

export interface CaptureOutcome {
	snapshot?: FileStatsSnapshot;
	unknownReason?: OpaqueUnknownReason;
	scannedCount: number;
}

/** The pending pre-side state: either a timestamp (git) or stats (fallback). */
export interface PendingOpaqueBaseline {
	startedAt: number;
	strategy: "git" | "stat-diff";
	stats?: FileStatsSnapshot;
	/** Per-call marker content hashes; null means absent, undefined unavailable. */
	integrationMarkersBefore?: readonly (string | null)[] | undefined;
	statsUnknownReason?: OpaqueUnknownReason;
	/**
	 * #4502: the working-tree paths that were dirty when the command started,
	 * so a same-HEAD discard (`git stash`, `git checkout .`, `git restore`) can
	 * be seen at all: those commands move no HEAD and leave no dirty entry, and
	 * both of the head-move detector's signals are therefore silent while an
	 * open document keeps bytes the disk no longer has. `undefined` when git
	 * could not answer: an empty array would read as "the tree was clean",
	 * which is a different fact.
	 */
	dirtyPaths?: readonly string[];
	/**
	 * #4909: {@link stampDirtyPaths} of `dirtyPaths`, taken before the command
	 * runs. A dirty file that still has its stamp was not written by it.
	 */
	dirtyStamps?: ReadonlyMap<string, string>;
	/**
	 * #5616: the coordinator's `projectSeq` when the command started. A file
	 * pi-lens recorded a write to after it (`getFilesChangedSince`) had another
	 * observed writer in the call's window, so the call is not credited with it.
	 */
	projectSeq: number;
}

/**
 * Opaque recovery feeds dispatch and LSP resync; it is not read evidence.
 * Keep its lifecycle gate shared by the pre-call baseline and post-call take.
 *
 * #4732: fail closed. A tool is diffed unless its name is known not to write a
 * path pi-lens does not already record: pi's read-only and structured built-ins
 * and pi-lens's own pi tools ({@link declaredToolWrites}). Every other name
 * (another extension's tool, an MCP tool routed through pi, the outer codemode
 * call) is opaque, unless the user listed it in `opaqueScan.nonWriterTools`
 * (#5793; no list ships by default). A tool whose EVENT the structured
 * classifier recognizes is excluded at the record site, which has the event.
 */
export function shouldRunOpaqueRecovery(
	toolName: string,
	workspaceRoot: string | undefined,
): workspaceRoot is string {
	if (workspaceRoot === undefined) return false;
	const declared = declaredToolWrites(toolName);
	if (declared !== undefined && declared !== "opaque") return false;
	// A shell reaches the lists too, so an entry naming one is reported; the
	// lists never hold a name pi decides, so it stays opaque.
	return !isDeclaredNonWriter(toolName, workspaceRoot);
}

/**
 * #5793: the one form an entry of `opaqueScan.nonWriterTools` may take: an
 * exact tool name, spelled with characters a tool name carries. Everything
 * else (empty, padded, a pattern, a number) is refused, so the list admits a
 * short known-good form and a spelling nobody planned for leaves the tool
 * opaque (principles section 1, fail closed).
 */
const NON_WRITER_TOOL_NAME = /^[A-Za-z0-9_.:/-]{1,128}$/;

/** Refused entries one notice names before it counts the rest. */
const NON_WRITER_NOTICE_ENTRIES = 3;

/**
 * The names a list admits. A refused entry (not a name, or a name pi or
 * pi-lens already decides: a shell, a structured writer, a read-only built-in,
 * a pi-lens tool) is not exempted, and one notice per list names the first few,
 * so a setting is never silently ignored.
 */
function admitNonWriters(
	entries: readonly unknown[],
	subsystem: "lens-config" | "project-lens-config",
	file: string,
): readonly string[] {
	const admitted: string[] = [];
	const refused: string[] = [];
	for (const entry of entries) {
		if (typeof entry !== "string" || !NON_WRITER_TOOL_NAME.test(entry)) {
			refused.push(`${JSON.stringify(entry)?.slice(0, 40)} (not a tool name)`);
		} else if (declaredToolWrites(entry) !== undefined) {
			refused.push(`"${entry}" (pi or pi-lens already decides it)`);
		} else if (!admitted.includes(entry)) admitted.push(entry);
	}
	if (refused.length > 0) {
		const named = refused.slice(0, NON_WRITER_NOTICE_ENTRIES).join(", ");
		const rest = refused.length - NON_WRITER_NOTICE_ENTRIES;
		warnIgnoredConfigOnce({
			subsystem,
			file,
			key: "opaqueScan.nonWriterTools",
			code: "PILENS_CFG_0005",
			reason: `opaqueScan.nonWriterTools entries refused, so those tools stay opaque: ${named}${rest > 0 ? ` and ${rest} more` : ""}`,
		});
	}
	return admitted;
}

/**
 * The global list, read once per session: `resetOpaqueMutationState` clears it
 * at the session boundary, which is also when the ledger resets, so a refused
 * entry is recorded again in the next session.
 */
let globalNonWriters: readonly string[] | undefined;

/**
 * The project list, read per call through the loader's own file cache. It is
 * a repository's statement, so a cloned repo could switch write detection off
 * for a tool with it: honored only while pi trusts the project. Anything else
 * (untrusted, or a host that gave no answer) ignores it with one notice.
 */
function projectNonWriterTools(workspaceRoot: string): readonly string[] {
	const project = loadPiLensProjectConfig(workspaceRoot);
	const entries = project.opaqueScan?.nonWriterTools;
	if (entries === undefined || entries.length === 0) return [];
	const file = project.configPath ?? workspaceRoot;
	const trust = getProjectTrustState();
	if (trust !== "trusted") {
		warnIgnoredConfigOnce({
			subsystem: "project-lens-config",
			file,
			key: "opaqueScan.nonWriterTools",
			code: "PILENS_CFG_0004",
			reason: `opaqueScan.nonWriterTools is honored in a project .pi-lens.json only when pi trusts the project (trust is ${trust}); ignored, so those tools stay opaque`,
		});
		return [];
	}
	return admitNonWriters(entries, "project-lens-config", file);
}

/** Whether the user declared this tool a non-writer, at a scope that counts. */
function isDeclaredNonWriter(toolName: string, workspaceRoot: string): boolean {
	globalNonWriters ??= admitNonWriters(
		loadPiLensGlobalConfig()?.opaqueScan?.nonWriterTools ?? [],
		"lens-config",
		getPiLensGlobalConfigPath(),
	);
	return (
		globalNonWriters.includes(toolName) ||
		projectNonWriterTools(workspaceRoot).includes(toolName)
	);
}

/**
 * The turn a baseline was recorded in: the session's turn key and the
 * coordinator's liveness test for it (`RuntimeCoordinator.turnKey` and
 * `isLiveTurnKey`, #3613), so a concurrent session's turn stays live.
 */
export interface OpaqueBaselineTurn {
	key: number;
	isLive: (key: number) => boolean;
}

export interface CaptureOptions {
	budgetMs?: number;
	/** Internal test seam for making an absent-evidence verdict reachable. */
	forcedUnknownReason?: OpaqueUnknownReason;
	/**
	 * Read file contents and record sha256 hashes alongside mtime/size. Used on
	 * the stat-diff path so the post-side diff can detect same-tick same-size
	 * rewrites. Bounded by OPAQUE_HASH_BUDGET_BYTES; files past the budget
	 * simply carry no hash (comparison degrades to mtime+size for them).
	 */
	withHashes?: boolean;
	/**
	 * Internal test seam (#4905): the walk's entry budget, so the
	 * `entry-budget-exceeded` verdict is reachable without planting 200,000
	 * directory entries. Absent in production, which takes the walker's default.
	 */
	maxScanEntries?: number;
}

/** What a bounded capture returns: the snapshot, and whether it was cut. */
export interface PathCaptureResult {
	snapshot: FileStatsSnapshot;
	/**
	 * `true` when a bound stopped the capture before every path was reached.
	 * A partial snapshot must never be read as a complete one: absence from a
	 * cut capture means "not looked at", not "unchanged".
	 */
	stoppedEarly: boolean;
}

/**
 * Stat (and optionally hash) an EXPLICIT file list into a snapshot.
 *
 * Extracted from `captureFileStats` so the observational net (#2430) reuses
 * exactly this identity function — same key form, same hash algorithm, same
 * byte budget — instead of hand-rolling a second scanner whose diff could
 * disagree with `diffFileStats`. The walk-and-cap half stays in
 * `captureFileStats`; a caller that already knows its file set skips it.
 *
 * `hashBudgetBytes` defaults to {@link OPAQUE_HASH_BUDGET_BYTES}. A file past
 * the budget simply carries no hash, and its comparison degrades to
 * mtime+size — the same documented limitation the walking capture has.
 *
 * `deadlineMs` (an absolute epoch stamp) and `signal` are both checked
 * BETWEEN files, so a multi-path capture cannot outrun either bound. The FIRST
 * entry always runs: the observational net's settle (#2430) guarantees the
 * target path it took a baseline for is re-captured no matter what the clock
 * says (#2449 review round 2, F5), and a bound that could cut the one path the
 * caller actually asked about would drop a mutation already measured.
 *
 * There was a synchronous twin of this function until #2449 review round 3
 * (T4). It existed only so `handleToolResult` could settle an observation
 * without yielding; the settle is an ordinary async step now, and blocking the
 * event loop on a directory's worth of `readFileSync` was never worth the
 * ordering shortcut it bought.
 */
export async function captureFileStatsForPaths(
	files: Iterable<string>,
	options: CaptureOptions & {
		hashBudgetBytes?: number;
		deadlineMs?: number;
		signal?: AbortSignal;
	} = {},
): Promise<PathCaptureResult> {
	const hashBudget = options.hashBudgetBytes ?? OPAQUE_HASH_BUDGET_BYTES;
	const snapshot: FileStatsSnapshot = new Map();
	let hashBytesSpent = 0;
	let stoppedEarly = false;
	let first = true;
	for (const file of files) {
		if (!first) {
			if (options.signal?.aborted === true) {
				stoppedEarly = true;
				break;
			}
			if (
				options.deadlineMs !== undefined &&
				Date.now() >= options.deadlineMs
			) {
				stoppedEarly = true;
				break;
			}
		}
		first = false;
		try {
			const stat = await fs.promises.stat(file);
			if (!stat.isFile()) continue;
			const entry: FileStatEntry = {
				mtimeMs: stat.mtimeMs,
				size: stat.size,
			};
			if (options.withHashes && hashBytesSpent + stat.size <= hashBudget) {
				entry.hash = hashContentBytes(await fs.promises.readFile(file));
				hashBytesSpent += stat.size;
			}
			snapshot.set(normalizeMapKey(resolveUnfolded(file)), entry);
		} catch {
			// Vanished mid-walk: absent from both snapshots = unchanged-by-absence.
		}
	}
	return { snapshot, stoppedEarly };
}

export async function captureFileStats(
	root: string,
	options: CaptureOptions = {},
): Promise<CaptureOutcome> {
	if (options.forcedUnknownReason !== undefined) {
		return { unknownReason: options.forcedUnknownReason, scannedCount: 0 };
	}
	// #4905: the home folder (or a folder above it) holds more than the file cap
	// of files on any real machine, so the walk below would spend its time and
	// end at `file-cap-exceeded`. Same rule as `analysis-root`, `jscpd-client`
	// and `lsp/index` (#4760): refuse, and let the caller read it as UNKNOWN.
	// By real path on both sides, as `analysis-root` does (#4689): a root or a
	// HOME spelled through a link names the same folder.
	if (
		isAtOrAboveHomeDir(realpathOrResolve(root), realpathOrResolve(os.homedir()))
	)
		return { unknownReason: "home-root", scannedCount: 0 };
	const rootKey = normalizeMapKey(root);
	// #4905: `budgetMs` below paces the walk's event-loop yields (the walker
	// resets that deadline after every directory read); it does not bound the
	// walk's wall time. A root already found over the file cap would pay the
	// whole walk again on every call, so the verdict is kept until the session
	// ends.
	if (overCapRootMemo.has(rootKey))
		return { unknownReason: "file-cap-exceeded", scannedCount: 0 };
	const budgetMs = options.budgetMs ?? 50;
	try {
		const walk = await collectSourceFilesWithBudgetAsync(root, {
			maxFiles: OPAQUE_SCAN_MAX_FILES + 1,
			budgetMs,
			...(options.maxScanEntries === undefined
				? {}
				: { maxScanEntries: options.maxScanEntries }),
		});
		// #4483: a linter's copy of a file's old text is pi-lens's own. Inside a
		// repository git's exclude file hides it. The walk stops at its limit with
		// the copies counted, so the limit is asked of what it walked.
		const files = walk.files.filter(
			(file) => !path.basename(file).startsWith(SEED_COPY_PREFIX),
		);
		if (walk.entryBudgetExceeded || walk.files.length > OPAQUE_SCAN_MAX_FILES) {
			// A PARTIAL universe must never read as a confident diff (invariant
			// 3): writes in the unvisited tail would silently vanish.
			const unknownReason = walk.entryBudgetExceeded
				? "entry-budget-exceeded"
				: "file-cap-exceeded";
			if (unknownReason === "file-cap-exceeded")
				overCapRootMemo.set(rootKey, true);
			return { unknownReason, scannedCount: files.length };
		}
		const { snapshot } = await captureFileStatsForPaths(files, options);
		return { snapshot, scannedCount: snapshot.size };
	} catch {
		return { unknownReason: "walk-failed", scannedCount: 0 };
	}
}

/** Paths added or whose size/mtime changed. Deletions are NOT reported. */
export function diffFileStats(
	before: FileStatsSnapshot,
	after: FileStatsSnapshot,
): string[] {
	const contentChanged = new Set(diffFileContent(before, after));
	const changed: string[] = [];
	for (const [key, stat] of after) {
		const prev = before.get(key);
		// Content confirm: same mtime tick + same size but different bytes.
		const contentConfirm = contentChanged.has(key);
		if (
			!prev ||
			prev.mtimeMs !== stat.mtimeMs ||
			prev.size !== stat.size ||
			contentConfirm
		) {
			changed.push(key);
		}
	}
	return changed;
}

/**
 * Return paths confirmed different by hashes, plus files absent before and
 * present after. A missing baseline entry is evidence of creation; a missing
 * hash on an existing entry remains unknown.
 */
export function diffFileContent(
	before: FileStatsSnapshot,
	after: FileStatsSnapshot,
): string[] {
	const changed: string[] = [];
	for (const [key, stat] of after) {
		const previous = before.get(key);
		if (
			previous === undefined ||
			(previous.hash !== undefined &&
				stat.hash !== undefined &&
				previous.hash !== stat.hash)
		) {
			changed.push(key);
		}
	}
	return changed;
}

/**
 * The ONE root a prescan record is captured and consumed against: the session's
 * own working directory, which is where the host runs the bash command and so
 * the tree its writes land in.
 *
 * Both hooks ask this function, because a record written under one root and
 * looked up under another reports `no-pending-snapshot` for a command that did
 * write (#4504). `ctx.cwd` is per-session and frozen: it projects the same
 * `_cwd` field the tools are constructed with and is never reassigned
 * (`tests/clients/pi-host-contract.test.ts`), so one session's two hooks
 * resolve the same value. The fallback is the coordinator's `projectRoot`, the
 * only answer a host that offers no cwd leaves, and it is the same answer at
 * both hooks. The root that differs between the two hooks in production is a
 * concurrent secondary session's (#473): it is declined by the #2129 guard, so
 * the coordinator keeps the live primary's root while `ctx.cwd` is its own.
 */
export function opaquePrescanRoot(
	sessionCwd: string | undefined,
	/** The coordinator's `projectRoot`, resolved by the caller for its host. */
	projectRoot: string,
): string {
	return sessionCwd ?? projectRoot;
}

/**
 * Extra checkouts one bash command may be recovered from, beside the session
 * root. Bounded because the population comes from the command's own text: a
 * generated `cd` chain cannot turn one bash call into a repository sweep. A
 * target past the cap is REFUSED and recorded, never silently dropped.
 */
export const OPAQUE_RECOVERY_ROOT_CAP = 4;

/** Why a checkout the command named is not a recovery root (#2050). */
export type OpaqueRootRefusal =
	/** A checkout of a DIFFERENT repository: #4242's re-root lane, not this one. */
	| "different-repository"
	/** The session root is not a checkout, so no `commonDir` can be compared. */
	| "session-root-not-a-checkout";

export interface OpaqueRecoveryRoots {
	/** Roots this call's writes are recovered from: the session root first. */
	roots: string[];
	/** Named checkouts that were NOT admitted, with the reason. */
	refused: Array<{ root: string; reason: OpaqueRootRefusal }>;
	/** Named checkouts past {@link OPAQUE_RECOVERY_ROOT_CAP}. */
	capped: string[];
	/**
	 * Directories the command fills with files it does not name one by one
	 * (`rsync`, `tar x`, #5552): the scopes a recovery credits by content.
	 */
	writtenDirs: string[];
	/** A scope in `writtenDirs` is the working directory standing in for an unreadable one. */
	scopeGuessed: boolean;
}

/**
 * The checkouts one bash command's writes are recovered from (#2050).
 *
 * The session root is always first, because the host runs the command there.
 * Every further root comes from the command's OWN text — a `cd`/`pushd`
 * target, or a recognised write operand — and is admitted only when its
 * checkout is a linked worktree of the SESSION's repository, the #3871
 * `sameCheckoutOtherRoot` rule (equal `commonDir`, different top level). A
 * sibling checkout, a nested worktree under the session root, and a worktree
 * reached only by an absolute operand all qualify; another repository does
 * not, and is reported rather than scanned.
 *
 * Deliberately NOT a scan of every registered worktree: the command must name
 * the tree, so the cost stays one `git status` per named root and the answer
 * never widens beyond what the command demonstrably touched.
 *
 * Pure filesystem reads (`resolveGitCheckout` spawns nothing), so the `tool_call`
 * and `tool_result` hooks derive the same list from one command text and one
 * session root — the #4504 rule, now per root.
 */
export function resolveOpaqueRecoveryRoots(
	command: string,
	sessionRoot: string,
): OpaqueRecoveryRoots {
	const roots = [sessionRoot];
	const refused: OpaqueRecoveryRoots["refused"] = [];
	const capped: string[] = [];
	const session = resolveGitCheckout(sessionRoot);
	const admitted = new Set<string>([
		normalizeMapKey(resolveUnfolded(sessionRoot)),
	]);
	if (session) admitted.add(normalizeMapKey(session.root));
	const scan = scanShellWriteScopes(command, sessionRoot);
	// `cd` targets first: they name a tree directly. A recognised write names a
	// FILE, so its checkout is resolved at the file's directory.
	const candidates: Array<{ owner: string; lookup: string }> = [
		...scan.cdTargets.map((dir) => ({ owner: dir, lookup: dir })),
		...scan.written.map((file) => ({
			owner: file,
			lookup: path.dirname(file),
		})),
		// A directory the command fills is a tree of its own (#5552).
		...scan.writtenDirs.map((dir) => ({ owner: dir, lookup: dir })),
	];
	const considered = new Set<string>();
	let extra = 0;
	for (const candidate of candidates) {
		const candidateKey = normalizeMapKey(resolveUnfolded(candidate.owner));
		if (considered.has(candidateKey)) continue;
		considered.add(candidateKey);
		if (admitted.has(candidateKey)) continue;
		const checkout = resolveGitCheckout(candidate.lookup);
		// Not a checkout: there is no checkout identity to recover against, and
		// nothing here can claim anything about it.
		if (!checkout) continue;
		const rootKey = normalizeMapKey(checkout.root);
		if (admitted.has(rootKey)) continue;
		if (!session) {
			// Nothing to compare a commondir against. Say so once rather than
			// treating an unrelated tree as if it were this session's.
			refused.push({
				root: checkout.root,
				reason: "session-root-not-a-checkout",
			});
			continue;
		}
		if (!sameCheckoutOtherRoot(session, checkout)) {
			refused.push({ root: checkout.root, reason: "different-repository" });
			continue;
		}
		if (extra >= OPAQUE_RECOVERY_ROOT_CAP) {
			capped.push(checkout.root);
			continue;
		}
		extra += 1;
		admitted.add(rootKey);
		roots.push(checkout.root);
	}
	return {
		roots,
		refused,
		capped,
		writtenDirs: scan.writtenDirs,
		scopeGuessed: scan.scopeGuessed,
	};
}

/**
 * One record per root per session that a bash command filled a directory the
 * scan could not read, so the working directory stood in for it and what git
 * lists as changed there is credited as the command's write (#5552).
 */
export function recordGuessedWriteScope(root: string): void {
	recordDegradationOnce({
		kind: "bash-write-scope-guessed",
		subject: normalizeMapKey(root),
		reason:
			"a bash command filled a directory the scan could not read (an unresolved variable or substitution), so the working directory stood in for it; files that changed there are credited as its writes",
	});
}

const ROOT_REFUSAL_REASONS: Record<OpaqueRootRefusal, string> = {
	"different-repository":
		"a bash command named a git checkout in another repository; its writes were not observed (only a linked worktree of the session's own repository is recovered, #2050)",
	"session-root-not-a-checkout":
		"a bash command named a git checkout, but the session root is not one, so no commonDir could be compared and its writes were not observed",
};

/**
 * Record, once per root and session, every checkout a bash command named that
 * no baseline was taken for (#2050): a refusal is visible rather than read as
 * "that command wrote nothing". The cap is one record per session, because it
 * describes the bound, not a tree.
 */
export function recordOpaqueRootRefusals(scopes: OpaqueRecoveryRoots): void {
	for (const { root, reason } of scopes.refused)
		recordDegradationOnce({
			kind: "opaque-recovery-root-refused",
			subject: normalizeMapKey(root),
			reason: ROOT_REFUSAL_REASONS[reason],
		});
	if (scopes.capped.length > 0)
		recordDegradationOnce({
			kind: "opaque-recovery-root-refused",
			subject: "cap",
			reason: `a bash command named more than ${OPAQUE_RECOVERY_ROOT_CAP} checkouts of this repository; the ones past the cap had no baseline taken and their writes were not observed`,
		});
}

/**
 * The session-stamped slot (`<cwd>:<generation>`) a baseline lives in, derived
 * once for the `tool_call` record and the `tool_result` take (shape 19). The
 * generation keeps a concurrent-secondary session (#473) from consuming another
 * session's baseline; the root half is {@link opaquePrescanRoot}.
 */
export function opaqueBaselineSlot(
	scanRoot: string,
	sessionGeneration: number,
): string {
	return `${normalizeMapKey(resolveUnfolded(scanRoot))}:${sessionGeneration}`;
}

/**
 * Upper bound on baselines awaiting their `tool_result`, so per-call keying
 * keeps the bound a one-entry slot had by construction. Real batches are a
 * handful of calls; a codemode fan-out of dozens still fits.
 */
export const OPAQUE_BASELINE_PENDING_CAP = 64;

/**
 * Baselines awaiting their `tool_result`, one entry per bash call (#4137).
 *
 * pi runs the bash calls of one assistant message in parallel (top level and
 * codemode's nested `Promise.all` alike), so all N `tool_call`s precede the
 * first `tool_result`. A slot per cwd kept the last baseline and N-1 calls lost
 * the evidence that proves they authored their own writes. The tool-call id
 * gives each call its own entry; a host that supplies no id keeps the shared
 * slot, the only identity it offers.
 *
 * A call's recovery window also holds its siblings' writes, which it dispatches
 * as opaque; the pipeline dedupe ranks authority, so the sibling's own authored
 * dispatch of the same bytes still runs (`claimPipelineDispatch`).
 */
export class OpaqueBaselineStore {
	private readonly pending = new BoundedFifoMap<
		string,
		{ state: PendingOpaqueBaseline; turn: OpaqueBaselineTurn | undefined }
	>(OPAQUE_BASELINE_PENDING_CAP);

	private static keyOf(slot: string, callId: string | undefined): string {
		return callId === undefined ? slot : `${slot}#${callId}`;
	}

	/**
	 * Store `state` for a call. A baseline this displaces is lost: its
	 * `tool_result` will find nothing and report `partial-recognition-no-baseline`,
	 * withholding the blocker section of a write the agent authored. That loss is
	 * counted in the degradation ledger, one entry per cause with a running count,
	 * never one row per occurrence (#4137).
	 *
	 * First, an entry whose turn is over is retired: pi sends no `tool_result`
	 * for a call a `tool_call` handler blocked or Escape aborted before it ran,
	 * and on a non-git project the entry holds a whole-tree stat snapshot.
	 */
	record(
		slot: string,
		callId: string | undefined,
		state: PendingOpaqueBaseline,
		turn?: OpaqueBaselineTurn,
	): void {
		for (const [staleKey, entry] of this.pending.entriesArray())
			if (entry.turn && !entry.turn.isLive(entry.turn.key)) {
				this.pending.delete(staleKey);
				recordBaselineLoss("unsettled");
			}
		const key = OpaqueBaselineStore.keyOf(slot, callId);
		const overwrote = this.pending.delete(key);
		const evicted = this.pending.set(key, { state, turn });
		if (overwrote) recordBaselineLoss("overwrite");
		if (evicted.length > 0) recordBaselineLoss("cap");
	}

	/**
	 * #4732: whether `tool_call` recorded a baseline for this call. A tool other
	 * than bash recovers only then, so its `tool_result` follows the decision its
	 * own `tool_call` made instead of re-deriving it (shape 19).
	 */
	has(slot: string, callId: string): boolean {
		return this.pending.has(OpaqueBaselineStore.keyOf(slot, callId));
	}

	take(
		slot: string,
		callId: string | undefined,
	): PendingOpaqueBaseline | undefined {
		const key = OpaqueBaselineStore.keyOf(slot, callId);
		const entry = this.pending.get(key);
		this.pending.delete(key);
		return entry?.state;
	}

	/** Session-boundary clear - unconsumed baselines are unreachable after reset. */
	takeAllForTest(): void {
		this.pending.clear();
	}
}

const BASELINE_LOSS_REASONS = {
	overwrite:
		"a pending opaque baseline (bash or another captured tool) was replaced before its tool_result took it; that call reports partial-recognition-no-baseline and withholds blockers (host without distinct tool-call ids, or a reused id)",
	cap: `more than ${OPAQUE_BASELINE_PENDING_CAP} opaque baselines (bash or other captured tools) awaited a tool_result; the oldest was dropped`,
	unsettled:
		"an opaque baseline (bash or another captured tool) outlived its turn with no tool_result (the call was blocked or aborted before it ran) and was retired; a result that still arrives reports partial-recognition-no-baseline",
} as const;

/**
 * #4732: record, once per cause and session, that a tool other than bash was
 * not diffed or its diff could not answer, so its writes went unobserved.
 * Subject `no-tool-call-id`: the host gave the call no id, and a shared slot
 * would let it take a bash call's baseline. Any other subject is the recovery's
 * unknown verdict (`git-failed`, `file-cap-exceeded`, ...).
 */
export function recordOpaqueCaptureRefused(
	cause: string,
	toolName: string,
): void {
	recordDegradationOnce({
		kind: "opaque-capture-refused",
		subject: cause,
		reason:
			cause === "no-tool-call-id"
				? `a call of ${toolName} carried no tool-call id, so its writes were not diffed (a shared slot would take a bash call's baseline)`
				: `the opaque diff of a ${toolName} call could not answer (${cause}); the files it wrote were not observed`,
	});
}

function recordBaselineLoss(cause: keyof typeof BASELINE_LOSS_REASONS): void {
	incrementDegradationCount({
		kind: "opaque-baseline-lost",
		subject: cause,
		reason: BASELINE_LOSS_REASONS[cause],
	});
}

/**
 * The one pending-baseline store of the process: `tool_call` records it in one
 * module evaluation and `tool_result` takes it in another, so it lives in a
 * process singleton rather than module scope.
 */
export function getOpaqueBaselineStore(): OpaqueBaselineStore {
	return getProcessSingleton(
		"opaque-baseline-store",
		1,
		() => new OpaqueBaselineStore(),
	);
}

const gitRepoMemo = new Map<string, boolean>();

/**
 * #4905: roots whose stat walk answered `file-cap-exceeded`, so the next call
 * in the session answers the same without walking. Bounded (a session names
 * few roots), and cleared with the rest of this module at the session
 * boundary, so a tree that shrank is walked again by the next session.
 */
const overCapRootMemo = new BoundedFifoMap<string, true>(16);

/**
 * Session-boundary clear (#1635): unconsumed pending baselines are keyed by
 * cwd:generation, so entries from a finished session are unreachable; and a
 * directory that was not a worktree last session may be one now. Without this
 * reset both leak and mis-answer forever.
 */
export function resetOpaqueMutationState(): void {
	globalNonWriters = undefined;
	getOpaqueBaselineStore().takeAllForTest();
	gitRepoMemo.clear();
	overCapRootMemo.clear();
	gitToplevelMemo.clear();
	headRecords.clear();
	headLooks.clear();
	pendingHeadDiscards.clear();
}

/**
 * #4493: the HEAD each session last saw in a scan slot, so a clean-tree HEAD
 * move (checkout, reset --hard, a completed rebase or cherry-pick, or one made
 * outside pi) is seen at all: `git status` is empty after one. Keyed by
 * {@link headRecordKey}, so one session never reads or writes another's.
 * Cleared with the rest of this module at the session boundary, where the LSP
 * service resets too, so no held document outlives its record.
 */
const HEAD_RECORD_CAP = 64;
const headRecords = new BoundedFifoMap<string, string>(HEAD_RECORD_CAP);

/** One session's HEAD record key in a scan slot ({@link opaqueBaselineSlot}). */
export function headRecordKey(
	slot: string,
	sessionId: string | undefined,
): string {
	return `${slot}|${sessionId ?? ""}`;
}

/**
 * The same-HEAD discard paths a look of `key` still owes a publish (#4612 r4).
 * The bash `tool_result` reads its own discard set from its own baseline, then
 * hands it to a look; a look that arrives while another of its key is in
 * flight JOINS it ({@link serializeHeadLook} coalescing), so its own closure
 * never runs and its set would be dropped on the floor. Each caller adds its
 * paths here in the same synchronous step as its join, and a pass drains its
 * key first, before any await: the running pass has either not drained yet
 * (it takes the paths) or has (the join earned a trailing pass, which takes
 * them).
 *
 * Keyed by the look key ({@link headRecordKey}, which carries the session id
 * and the generation, so a late pass never drains another session's set),
 * bounded by {@link HEAD_RECORD_CAP} keys, each holding only what arrived
 * during one pass, and cleared with the rest of this module at the session
 * boundary.
 */
const pendingHeadDiscards = new BoundedFifoMap<string, Set<string>>(
	HEAD_RECORD_CAP,
);

/** Hand this call's discard paths to the look of `key` that will publish them. */
export function addHeadDiscards(
	key: string,
	paths: readonly string[] | undefined,
): void {
	if (!paths || paths.length === 0) return;
	const pending = pendingHeadDiscards.get(key) ?? new Set<string>();
	for (const filePath of paths) pending.add(filePath);
	pendingHeadDiscards.set(key, pending);
}

/** Every discard path owed to `key`, in arrival order, and forget them. */
export function takeHeadDiscards(key: string): string[] {
	const pending = pendingHeadDiscards.get(key);
	if (!pending) return [];
	pendingHeadDiscards.delete(key);
	return [...pending];
}

/**
 * Test and diagnostic probe (#4612 r4): does a look of `key` in flight owe a
 * trailing pass? A joining caller's own closure never runs, so a join is
 * otherwise unobservable before the flight settles.
 */
export function headLookPendingRerun(key: string): boolean {
	return headLooks.hasPendingRerun(key);
}

/**
 * Record `head` for `key` and return the HEAD it replaces when that differs:
 * the move to resync. A first observation returns `undefined`. Synchronous, so
 * two looks cannot both claim a move; {@link serializeHeadLook} keeps the
 * looks of one key in order.
 */
export function observeGitHead(key: string, head: string): string | undefined {
	const previous = headRecords.get(key);
	headRecords.delete(key);
	headRecords.set(key, head);
	return previous !== undefined && previous !== head ? previous : undefined;
}

/**
 * Record `root`'s HEAD for `key` only when `key` holds no record yet: the
 * baseline a later look compares against, never a move. A `tool_call` seeds
 * each sibling worktree a bash command names before it releases the command
 * (#5718 review r1): its bounded look may be cut before that look reads HEAD,
 * and a look that first reads HEAD after the command ran records the moved
 * HEAD as a first sight, so the result's look then sees no move. A key that
 * already holds a record keeps it, so a move made outside pi since that
 * record is still the next look's to publish.
 */
export async function seedGitHeadAt(root: string, key: string): Promise<void> {
	if (headRecords.get(key) !== undefined) return;
	const head = await readGitHead(root);
	// A look of the same key may have recorded while the read ran.
	if (head !== undefined && headRecords.get(key) === undefined)
		headRecords.set(key, head);
}

/**
 * #4493: one HEAD look per record key at a time. A session's parallel tool
 * calls look concurrently. A look that arrives mid-flight joins it: it returns
 * only once the flight has sent the move's bytes to the primary servers, so a
 * parallel read or edit never runs against the stale view (review r1 F1). It
 * also gets one trailing look of its own, which reads HEAD after the flight,
 * so a move made after the flight read HEAD is seen before it returns (review
 * r1 F2, #1687's shape). An entry lives while its flight runs.
 */
const headLooks = createSingleFlight<void>({ coalesceTrailing: true });

/** Run `look` as the only HEAD look of `key` in flight. */
export function serializeHeadLook(
	key: string,
	look: () => Promise<void>,
): Promise<void> {
	return headLooks.run(key, look);
}

const COMMIT_ID = /^[0-9a-f]{40,64}$/;

/**
 * HEAD's commit id, or `undefined` for an unborn HEAD or a failed read. Every
 * non-bash tool_call looks, so the common case reads the files git keeps
 * (`resolveGitIdentity`: HEAD, the loose ref, packed-refs; about 0.05 ms)
 * and spawns `git rev-parse` only when those cannot answer: a reftable ref
 * store, a SHA-256 detached HEAD, or anything else they do not resolve.
 */
export async function readGitHead(root: string): Promise<string | undefined> {
	const fromFiles = resolveGitIdentity(root)?.headCommit;
	if (fromFiles && COMMIT_ID.test(fromFiles)) return fromFiles;
	const result = await safeSpawnAsync(
		"git",
		["rev-parse", "--verify", "-q", "HEAD"],
		{ cwd: root, timeout: 3000 },
	);
	const head =
		!result.error && result.status === 0 ? result.stdout?.trim() : undefined;
	return head && COMMIT_ID.test(head) ? head : undefined;
}

/** Read this checkout's integration markers; absence is distinct from failure. */
export async function readGitIntegrationMarkers(
	root: string,
): Promise<readonly (string | null)[] | undefined> {
	try {
		const markers = await safeSpawnAsync(
			"git",
			[
				"rev-parse",
				"--path-format=absolute",
				"--git-path",
				"MERGE_HEAD",
				"--git-path",
				"SQUASH_MSG",
			],
			{ cwd: root, timeout: 3000 },
		);
		if (markers.error || markers.status !== 0)
			throw new Error("git marker paths unavailable");
		const files = (markers.stdout ?? "").trim().split("\n");
		if (files.length !== 2) throw new Error("git marker paths incomplete");
		return await Promise.all(
			files.map(async (file) => {
				let handle: fs.promises.FileHandle;
				try {
					handle = await fs.promises.open(file, "r");
				} catch (failure) {
					// none: ENOENT is a known-absent marker; other failures reach
					// the outer bounded degradation record.
					if ((failure as NodeJS.ErrnoException).code === "ENOENT") return null;
					throw failure;
				}
				try {
					// Reuse the opaque content budget: retain only hashes, and read
					// at most one byte beyond the budget to detect a cut message.
					const bytes = Buffer.alloc(OPAQUE_HASH_BUDGET_BYTES + 1);
					const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
					if (bytesRead > OPAQUE_HASH_BUDGET_BYTES)
						throw new Error("git marker exceeds opaque content budget");
					return hashContentBytes(bytes.subarray(0, bytesRead));
				} finally {
					await handle.close();
				}
			}),
		);
	} catch {
		recordDegradationOnce({
			kind: "opaque-capture-refused",
			subject: `${normalizeMapKey(root)}:integration-markers`,
			reason:
				"git integration marker content could not be captured within the opaque content budget; markers cannot exclude staged edits for this call",
		});
		return undefined;
	}
}

/**
 * The directory git prints porcelain and diff paths relative to: the top of
 * the checkout `root` is in, in `root`'s own spelling (git's own toplevel is
 * a real path). Read from files; `root` itself when that cannot answer.
 *
 * The walk skips a `.git` directory with no HEAD as git does (a stray
 * `/tmp/.git` once sent every path to `/tmp`).
 */
function gitPathBase(root: string): string {
	return resolveGitCheckout(root)?.spelledRoot ?? root;
}

/**
 * The files that differ between commits `from` and `to`, as map keys, or
 * `undefined` when git failed or the listing was cut. The whole checkout's
 * delta, so a held document outside a subdirectory cwd is in it too;
 * `--no-renames` lists both sides of a rename.
 */
export async function listGitHeadDelta(
	root: string,
	from: string,
	to: string,
): Promise<string[] | undefined> {
	const result = await safeSpawnAsync(
		"git",
		["diff", "--name-only", "--no-renames", "-z", from, to],
		{ cwd: root, timeout: 5000, maxOutputBytes: MAX_GIT_STATUS_OUTPUT_BYTES },
	);
	if (truncatedByOutputCap(result) || result.error || result.status !== 0)
		return undefined;
	const base = gitPathBase(root);
	return (result.stdout ?? "")
		.split("\0")
		.filter(Boolean)
		.map((relPath) => normalizeMapKey(resolveUnfolded(relPath, base)));
}

/** Cached git-worktree probe (repos don't stop being git mid-session). */
export async function isGitWorktree(root: string): Promise<boolean> {
	const key = normalizeMapKey(resolveUnfolded(root));
	const memo = gitRepoMemo.get(key);
	if (memo !== undefined) return memo;
	const result = await safeSpawnAsync(
		"git",
		["rev-parse", "--is-inside-work-tree"],
		{ cwd: root, timeout: 3000 },
	);
	const isRepo =
		!result.error && result.status === 0 && result.stdout?.trim() === "true";
	gitRepoMemo.set(key, isRepo === true);
	return isRepo === true;
}

const gitToplevelMemo = new Map<string, string | undefined>();

/**
 * The root of the working tree `root` belongs to, or `undefined` when it is
 * not inside one (#2007).
 *
 * This is WORKTREE IDENTITY, which path containment cannot supply. A linked
 * worktree lives at a path nested under the main checkout — this repo keeps
 * agent worktrees under `.claude/worktrees/` — yet shares no working files
 * with it. `--show-toplevel` answers which tree a directory really belongs
 * to, so two directories are the same checkout when, and only when, their
 * toplevels match.
 *
 * Memoized beside `isGitWorktree`, and cleared by the same
 * `resetOpaqueMutationState` session boundary, so it cannot become a
 * process-lifetime latch (catalog shape 17). `undefined` is a real cached
 * answer, so the memo is probed with `has`, never by truthiness.
 */
export async function resolveGitToplevel(
	root: string,
): Promise<string | undefined> {
	const key = normalizeMapKey(resolveUnfolded(root));
	if (gitToplevelMemo.has(key)) return gitToplevelMemo.get(key);
	const result = await safeSpawnAsync("git", ["rev-parse", "--show-toplevel"], {
		cwd: root,
		timeout: 3000,
	});
	const toplevel =
		!result.error && result.status === 0 && result.stdout?.trim()
			? result.stdout.trim()
			: undefined;
	gitToplevelMemo.set(key, toplevel);
	return toplevel;
}

export interface GitRecoveryOutcome {
	verdict: "recovered" | "unknown";
	paths: string[];
	unknownReason?: OpaqueUnknownReason;
	scannedCount: number;
	/**
	 * #2060: clean index-only paths the failed-integration filter dropped.
	 * Over-exclusion is silent by construction - the dropped files simply never
	 * appear - so this count is the only production evidence the filter ran.
	 * Counts only entries that also pass the mtime-freshness window, i.e. would
	 * otherwise have been dispatched (#2081) - a long-staged clean-index entry
	 * outside the window was never going to be reported, so excluding it is
	 * not suppression and must not inflate this count. Present only when
	 * nonzero.
	 */
	excludedIncomingCount?: number;
	/**
	 * #2060: well-formed XY pairs outside the documented matrix. Their paths are
	 * KEPT (see `isKnownPorcelainStatus`); the count exists so a gap in our
	 * table is visible rather than inferred. Present only when it is nonzero.
	 */
	unknownStatusCount?: number;
	/**
	 * #5552: the recovered paths a named path or directory credited, whatever
	 * their mtime or freshness. They are the command's own writes: the prescan
	 * named where it writes, and the path was clean before it. Present only when
	 * nonzero.
	 */
	namedCredited?: string[];
	/**
	 * #5896 round 2: recovered paths a restore covered whose content is the
	 * VCS's (worktree matches the index, or the conflict side's blob). They
	 * still dispatch, but the caller must keep them out of authorship and the
	 * blocker channel. Present only when nonzero.
	 */
	vcsRestoredWithheld?: string[];
	/**
	 * #5896 round 2 (CR3): the excluded incoming paths, same population the
	 * {@link GitRecoveryOutcome.excludedIncomingCount} counts. They never
	 * dispatch, but the caller keeps them in the awaited LSP resync so a
	 * dependent dispatched in that phase is checked against their new bytes.
	 * Present only when nonzero.
	 */
	excludedIncomingPaths?: string[];
	/**
	 * #5616: the verdict on each recovered path no named write claimed, present
	 * only when the caller asked for it ({@link GitRecoveryOptions.scriptCredit}).
	 */
	scriptCredit?: ScriptCreditVerdicts;
}

/**
 * #5616: why a path a bash call changed without naming it is not credited to
 * the call. `dirty-before`: the file was dirty when the call started.
 * `other-writer`: pi-lens recorded another write to it in the call's window.
 * `dirty-set-cut`: the baseline's dirty set was cut, so "clean before" is
 * unknown. `no-dirty-set`: the root holds no dirty set (git could not answer,
 * a linked worktree, a checkout with no git). `failed-command`: the call
 * exited non-zero, as named writes are not credited then either (#2000).
 */
export type ScriptCreditCause =
	| "dirty-before"
	| "other-writer"
	| "dirty-set-cut"
	| "no-dirty-set"
	| "failed-command"
	| "vcs-restored";

export interface ScriptCreditVerdicts {
	/** Clean before, changed in the window, no other observed writer. */
	credited: string[];
	withheld: Array<{ key: string; cause: ScriptCreditCause }>;
}

/**
 * #5616: one record per cause and root per session that a file a bash call
 * changed without naming it was not credited to the call, so its blockers went
 * out as the withheld line rather than a STOP.
 */
export function recordScriptCreditWithheld(
	cause: ScriptCreditCause,
	root: string,
): void {
	recordDegradationOnce({
		kind: "script-write-credit-withheld",
		subject: `${cause}:${normalizeMapKey(root)}`,
		reason: scriptCreditWithheldReason(cause),
	});
}

/** A function, not a table: the cap is declared further down this module. */
function scriptCreditWithheldReason(cause: ScriptCreditCause): string {
	return {
		"dirty-before":
			"a bash call changed a file that was already dirty when it started, so pi-lens cannot tell its bytes from the earlier ones; its blockers are disclosed, not stopped on",
		"other-writer":
			"pi-lens recorded another write to a file while a bash call ran, so the call is not credited with it; its blockers are disclosed, not stopped on",
		"dirty-set-cut": `${SAME_HEAD_DIRTY_SET_CAP} or more working-tree paths were dirty before a bash call, so no file can be shown clean before it; a file the call changed without naming it is not credited`,
		"no-dirty-set":
			"a bash call changed a file in a root with no pre-call dirty set (git could not answer, a linked worktree, or no git), so the call is not credited with it",
		"failed-command":
			"a bash call that failed changed a file it does not name; a failed call's writes are not credited, so its blockers are disclosed, not stopped on",
		"vcs-restored":
			"a git checkout restore wrote the file's bytes from another ref or merge side, so the call is not credited with them; its blockers are disclosed, not stopped on",
	}[cause];
}

/** Recovery policy for Git integration commands (#2060, #5896). */
export interface GitRecoveryOptions {
	/**
	 * Presence identifies a git integration command. Both legacy status hints
	 * require checkout evidence before excluding a clean staged result:
	 * MERGE_HEAD/SQUASH_MSG created or changed
	 * since integrationMarkersBefore. AUTO_MERGE alone is
	 * also written on a dirty-index refusal and proves nothing. Without a
	 * token, only real unmerged entries arm the failed-integration exclusion
	 * (#2060); a command-staged named file stays eligible on the clean arm.
	 */
	integration?: "failed" | "clean";
	/** Per-call marker content hashes; null means absent, undefined unavailable. */
	integrationMarkersBefore?: readonly (string | null)[] | undefined;
	/**
	 * #5896 round 2: operand paths `git checkout <ref> -- <paths>` or
	 * `git checkout --ours/--theirs -- <paths>` covered. An entry within one
	 * whose worktree matches the index (Y blank) is the VCS's content, not
	 * the agent's: it still dispatches, but earns no credit — withheld with
	 * the `vcs-restored` cause when unnamed, and removed from the named
	 * authorship set by the caller. Evidence is required: without the status
	 * read the entry keeps the normal credit paths, so an in-doubt case
	 * fails toward crediting the agent.
	 */
	vcsRestoredScopes?: readonly string[];
	/**
	 * #5896 round 2: paths a later segment of the same command wrote under a
	 * restored operand. The agent's edit is the last writer, so those entries
	 * keep the normal credit paths whatever their status says.
	 */
	vcsRestoredRewritten?: readonly string[];
	/**
	 * #5896 round 2 (R4): restored operands a conflict side named, mapped to
	 * the index stage that holds its content (`--ours` 2, `--theirs` 3). An
	 * unmerged entry within one is compared against that stage's blob: `UU`
	 * is what both a pure side restore and a later unnamed edit look like, so
	 * only the content answers. A missing stage blob, a failed read, or a
	 * content difference keeps the credit (in-doubt toward the agent).
	 */
	vcsConflictSides?: Readonly<Record<string, 2 | 3>>;
	/**
	 * #5896 round 2 (R3): file operands `git add`/`git stage` staged in this
	 * command. With `integration: "clean"`, an entry whose path one names is
	 * the command's own mid-call staging and is kept out of the exclusion.
	 */
	commandStaged?: readonly string[];
	/**
	 * Destinations resolved by the bash prescan: files, and directories the
	 * command fills (`rsync`, `tar x`). A named path, or a file under a named
	 * directory, that git lists as changed is reported whatever its mtime,
	 * because `mv`, `cp -p`, `rsync -a` and `tar x` keep the source's old one.
	 * Applies only with `dirtyBefore`.
	 */
	namedPaths?: readonly string[];
	/**
	 * The baseline's pre-command dirty set (`PendingOpaqueBaseline.dirtyPaths`).
	 * A named path in it keeps the mtime rule: a recognized `cp -n` may have
	 * written nothing over a file the user edited. `undefined` (git could not
	 * answer, or the root took no dirty capture) leaves every named path on the
	 * mtime rule, and so does a set cut at {@link SAME_HEAD_DIRTY_SET_CAP}.
	 */
	dirtyBefore?: readonly string[] | undefined;
	/** `PendingOpaqueBaseline.dirtyStamps`. A path with none keeps the mtime rule. */
	dirtyStamps?: ReadonlyMap<string, string> | undefined;
	/**
	 * #5616: judge each changed path no named write claimed for credit to a
	 * successful bash call. Set only for such a call; `observedWriters` returns
	 * the map keys pi-lens recorded a write to since the call's baseline. It is
	 * read once, after the status read and the stat checks, so a write another
	 * tool records while they await is in it (review F6).
	 */
	scriptCredit?: { observedWriters: () => ReadonlySet<string> };
}

interface GitStatusEntry {
	status: string;
	absPath: string;
	/**
	 * A rename's or copy's SOURCE side (#4612 r4). Porcelain v1 `-z` gives such
	 * an entry as two NUL-separated tokens, `XY <new>` then `<old>`, so the
	 * destination alone is one side of one entry. Recovery keeps using
	 * `absPath` only (the bytes on disk are the destination's), while the
	 * same-HEAD discard baseline needs both sides: `git reset --hard HEAD`
	 * restores the source and removes the destination, which leaves the
	 * destination absent from the tree and the source never named.
	 */
	renamedFrom?: string;
}

const UNMERGED_PORCELAIN_STATUSES = new Set([
	"DD",
	"AU",
	"UD",
	"UA",
	"DU",
	"AA",
	"UU",
]);
/**
 * Git's Porcelain v1 ordinary-status table, not a Cartesian product. A clean
 * index permits worktree M/T/D, intent-to-add A, and worktree rename/copy R/C.
 * M/T/A/R/C may pair with blank/M/T/D; staged deletion is D<space>, DR or DC.
 * Broaden only with Git docs and a real-status probe.
 *
 * Membership no longer decides pass/fail for a whole command - an absent pair
 * is counted and kept, not fatal (#2060). It still decides which entries the
 * failed-integration filter may treat as "clean index-only incoming", so an
 * unknown pair is never silently classified as someone else's content.
 */
const LEGAL_ORDINARY_PORCELAIN_STATUSES = new Set([
	" M",
	" T",
	" D",
	" A",
	" R",
	" C",
	"DR",
	"DC",
	"M ",
	"MM",
	"MT",
	"MD",
	"T ",
	"TM",
	"TT",
	"TD",
	"A ",
	"AM",
	"AT",
	"AD",
	"D ",
	"R ",
	"RM",
	"RT",
	"RD",
	"C ",
	"CM",
	"CT",
	"CD",
]);

function isUnmergedStatus(status: string): boolean {
	return UNMERGED_PORCELAIN_STATUSES.has(status);
}

/** An XY pair this module can classify. Unknown pairs are kept, not rejected. */
function isKnownPorcelainStatus(status: string): boolean {
	return (
		status === "??" ||
		status === "!!" ||
		isUnmergedStatus(status) ||
		LEGAL_ORDINARY_PORCELAIN_STATUSES.has(status)
	);
}

/**
 * The characters Git's short format can put in an XY pair. This is the real
 * fail-closed line (#2060): output whose status field is outside this alphabet,
 * or carries no status at all, is not Porcelain v1 and nothing in it can be
 * trusted. An in-alphabet pair we happen not to have tabulated is a gap in our
 * table, so voiding the whole command's recovery for it would throw away every
 * other path - the read-guard hole this subsystem exists to close.
 */
const PORCELAIN_STATUS_CHARS = /^[ MTADRCU?!]{2}$/;

function isStructurallyValidStatus(status: string): boolean {
	return PORCELAIN_STATUS_CHARS.test(status) && status.trim() !== "";
}

/**
 * One `git status --porcelain -z` read, parsed into typed entries, or the
 * reason it could not be trusted. Extracted so the two consumers of the same
 * bytes share one parser: {@link recoverOpaqueChangesViaGit} filters these
 * entries through its mtime window, and {@link captureGitDirtyPaths} /
 * {@link readSameHeadDiscards} compare the set before and after a command
 * (#4502). A second hand-rolled porcelain parser is a second chance to disagree
 * about a rename, a `!!` entry or an untrusted pair.
 */
async function readGitStatusEntries({
	cwd,
}: {
	cwd: string;
}): Promise<
	| { verdict: "ok"; entries: GitStatusEntry[]; unknownStatusCount: number }
	| { verdict: "unknown"; unknownReason: OpaqueUnknownReason }
> {
	const result = await safeSpawnAsync(
		"git",
		["status", "--porcelain", "-z", "--untracked-files=all"],
		{
			cwd,
			timeout: 5000,
			maxOutputBytes: MAX_GIT_STATUS_OUTPUT_BYTES,
		},
	);
	// #2060: safe-spawn caps stdout before the child finishes. A capped listing
	// is a PREFIX of the truth, so reading it as complete would report every
	// path the cap removed as unchanged.
	//
	// #2100: FIRST, ahead of the git-failed check. Hitting the cap makes
	// safe-spawn SIGTERM the child, so the result also carries an error and a
	// null status — read in the other order every cap kill reported as
	// "git-failed" and this guard could never speak. `truncatedByOutputCap`
	// leaves a timed-out or aborted read to the git-failed branch below, which
	// is the honest answer for those.
	if (truncatedByOutputCap(result))
		return { verdict: "unknown", unknownReason: "git-status-parse-failed" };
	if (result.error || (result.status !== 0 && result.status !== null))
		return { verdict: "unknown", unknownReason: "git-failed" };
	const raw = result.stdout ?? "";
	if (raw && !raw.endsWith("\0"))
		return { verdict: "unknown", unknownReason: "git-status-parse-failed" };
	// Porcelain paths are relative to the top of the checkout, not to `cwd`
	// (#4493 residual 3): from a subdirectory each one pointed below itself.
	const base = gitPathBase(cwd);
	const entries: GitStatusEntry[] = [];
	let unknownStatusCount = 0;
	// A rename's or copy's OLD path follows its NEW path as the next token; this
	// is the entry still waiting for it.
	let awaitingSource: GitStatusEntry | undefined;
	for (const token of raw.split("\0")) {
		if (!token) continue;
		if (awaitingSource) {
			awaitingSource.renamedFrom = path.resolve(base, token);
			awaitingSource = undefined;
			continue;
		}
		// Each entry: two status chars, one space, then the path.
		if (token.length < 4 || token[2] !== " ")
			return { verdict: "unknown", unknownReason: "git-status-parse-failed" };
		const status = token.slice(0, 2);
		const relPath = token.slice(3);
		if (!isStructurallyValidStatus(status) || !relPath)
			return { verdict: "unknown", unknownReason: "git-status-parse-failed" };
		if (!isKnownPorcelainStatus(status)) unknownStatusCount += 1;
		const entry: GitStatusEntry = {
			status,
			absPath: path.resolve(base, relPath),
		};
		entries.push(entry);
		if (status.includes("R") || status.includes("C")) awaitingSource = entry;
	}
	if (awaitingSource)
		return { verdict: "unknown", unknownReason: "git-status-parse-failed" };
	return { verdict: "ok", entries, unknownStatusCount };
}

/**
 * The cap on the dirty set one bash call records before it runs (#4502). A
 * discard restores at most the working tree, and an open document set is far
 * smaller than a checkout, so the bound costs nothing real while keeping the
 * pending baseline's memory and the post-command comparison bounded.
 */
export const SAME_HEAD_DIRTY_SET_CAP = 512;

/**
 * The working-tree paths that are dirty NOW, as map keys, or `undefined` when
 * git could not answer. Recorded before a bash command so a same-HEAD discard
 * (`git stash`, `git checkout .`, `git restore`) can be seen at all: those
 * commands leave `git status` clean and HEAD unmoved, so the delta and the
 * dirty set AFTER the command both name nothing.
 *
 * Bounded twice: the porcelain read by `MAX_GIT_STATUS_OUTPUT_BYTES`, and the
 * recorded set by {@link SAME_HEAD_DIRTY_SET_CAP}. A cut set keeps its first
 * `SAME_HEAD_DIRTY_SET_CAP` entries and reports itself, never silently.
 */
export async function captureGitDirtyPaths(
	root: string,
): Promise<string[] | undefined> {
	const read = await readGitStatusEntries({ cwd: root });
	if (read.verdict === "unknown") return undefined;
	// BOTH sides of a rename or copy (#4612 r4). `git reset --hard HEAD`
	// restores the source and removes the destination without moving HEAD, so a
	// baseline that recorded only the destination names a path the discard
	// removed and never the one it rewrote: the restored source kept its
	// pre-discard server copy. Recovery keeps using the destination alone
	// ({@link recoverOpaqueChangesViaGit}) — the bytes on disk are its subject.
	const named: string[] = [];
	for (const entry of read.entries) {
		// `!!` is an ignored path, not a change a discard could revert; every
		// other status names bytes a discard can rewrite or remove.
		if (entry.status === "!!") continue;
		named.push(entry.absPath);
		if (entry.renamedFrom !== undefined) named.push(entry.renamedFrom);
	}
	const dirty: string[] = [];
	const seen = new Set<string>();
	for (const side of named) {
		const key = normalizeMapKey(side);
		if (seen.has(key)) continue;
		if (dirty.length === SAME_HEAD_DIRTY_SET_CAP) {
			incrementDegradationCount({
				kind: "same-head-discard-set-capped",
				subject: normalizeMapKey(resolveUnfolded(root)),
				reason: `more than ${SAME_HEAD_DIRTY_SET_CAP} working-tree paths were dirty before a bash call; a same-HEAD discard that reverts one of the rest is not detected for this call`,
			});
			break;
		}
		seen.add(key);
		dirty.push(key);
	}
	return dirty;
}

/**
 * #4909: each path's disk stamp by map key. A path that cannot be stat'ed gets
 * none, so the mtime window alone judges it.
 */
export function stampDirtyPaths(paths: readonly string[]): Map<string, string> {
	const stamps = new Map<string, string>();
	for (const key of paths) {
		try {
			stamps.set(key, printOf(key));
		} catch (error) {
			// No stamp is "unknown", never "unchanged": the mtime window answers.
			recordDegradationOnce({
				kind: "opaque-capture-refused",
				subject: "stamp-unreadable",
				reason: `a dirty path could not be stat'ed before a bash call, so only its mtime says whether the call wrote it: ${key} (${error})`,
			});
		}
	}
	return stamps;
}

/**
 * #6746: where a file that left the checkout can be now, by `git status`: every
 * path that differs from HEAD, and of those the ones HEAD does not have.
 * `undefined` when git could not answer, which is no evidence of a deletion.
 */
export async function listGitArrivals(
	root: string,
): Promise<{ changed: string[]; created: string[] } | undefined> {
	const read = await readGitStatusEntries({ cwd: root });
	if (read.verdict === "unknown") return undefined;
	return {
		changed: read.entries.map((entry) => entry.absPath),
		created: read.entries.flatMap(({ status, absPath }) =>
			/[?ARC]/.test(status) ? [absPath] : [],
		),
	};
}

/**
 * The paths that were dirty before a command and are clean after it (#4502):
 * the files a same-HEAD discard reverted. `undefined` when git could not answer
 * now, so the caller resyncs nothing rather than guessing.
 *
 * A path that is merely absent from the new status is not a discard — a
 * rejected command, an unreadable subtree — but the read itself proves the
 * file is clean, and a clean file whose MTime moved is exactly what the drift
 * pass can still check: the publish this feeds compares the server's bytes with
 * the disk's, so a path whose bytes did not change costs one read and sends
 * nothing.
 */
export async function readSameHeadDiscards(
	root: string,
	dirtyBefore: readonly string[],
): Promise<string[] | undefined> {
	if (dirtyBefore.length === 0) return [];
	const read = await readGitStatusEntries({ cwd: root });
	if (read.verdict === "unknown") return undefined;
	// Both sides of a rename or copy count as still-dirty (#4612 r4): a baseline
	// that named a rename's source would otherwise read it as discarded on every
	// call of a rename that is still staged.
	const dirtyNow = new Set<string>();
	for (const entry of read.entries) {
		dirtyNow.add(normalizeMapKey(entry.absPath));
		if (entry.renamedFrom !== undefined)
			dirtyNow.add(normalizeMapKey(entry.renamedFrom));
	}
	return dirtyBefore.filter((filePath) => !dirtyNow.has(filePath));
}

/**
 * Files dirty in the working tree whose mtime falls inside
 * [startedAt - tolerance, now] and whose stamp is not the one they had before
 * the command (#4909). A destination named by the bash prescan (a
 * file, or a directory the command fills) that was clean before the command
 * skips the window, so a preserved mtime does not hide a write.
 * Porcelain -z parsing handles renames: the NEW path is the one filtered, and
 * the entry's source side (`renamedFrom`) is ignored here.
 */
export async function recoverOpaqueChangesViaGit(
	root: string,
	startedAt: number,
	options: GitRecoveryOptions = {},
): Promise<GitRecoveryOutcome> {
	const read = await readGitStatusEntries({ cwd: root });
	if (read.verdict === "unknown") {
		return {
			verdict: "unknown",
			paths: [],
			unknownReason: read.unknownReason,
			scannedCount: 0,
		};
	}
	const { entries, unknownStatusCount } = read;

	const hasUnmerged = entries.some((entry) => isUnmergedStatus(entry.status));
	const floorMs = startedAt - OPAQUE_MTIME_TOLERANCE_MS;
	const namedPaths = new Set(
		(options.namedPaths ?? []).map((file) =>
			normalizeMapKey(realpathOrResolve(file)),
		),
	);
	// A set at the cap was cut by {@link captureGitDirtyPaths}: a path absent
	// from it may have been dirty all along, so "clean before" is unknown for
	// every path and nothing is credited by name or scope (#5552 r2). The
	// capture counts a set of exactly the cap as cut, which fails closed.
	const dirtySetCut =
		options.dirtyBefore !== undefined &&
		options.dirtyBefore.length >= SAME_HEAD_DIRTY_SET_CAP;
	if (dirtySetCut && namedPaths.size > 0)
		recordDegradationOnce({
			kind: "named-write-credit-withheld",
			subject: normalizeMapKey(root),
			reason: `${SAME_HEAD_DIRTY_SET_CAP} or more working-tree paths were dirty before a bash call, so no file can be shown clean before it; a write that keeps an old mtime (mv, cp -p, rsync -a, tar x) is not recovered by name for this call`,
		});
	const cleanBefore =
		options.dirtyBefore === undefined || dirtySetCut
			? undefined
			: new Set(options.dirtyBefore);
	// #5896 round 2: one normalization per side, then containment tests on the
	// key forms — the same shape {@link namedPaths} takes.
	const restoredScopes = (options.vcsRestoredScopes ?? []).map((scope) =>
		normalizeMapKey(realpathOrResolve(scope)),
	);
	const restoredRewritten = new Set(
		(options.vcsRestoredRewritten ?? []).map((file) =>
			normalizeMapKey(realpathOrResolve(file)),
		),
	);
	const commandStaged = new Set(
		(options.commandStaged ?? []).map((file) =>
			normalizeMapKey(realpathOrResolve(file)),
		),
	);
	const conflictSides = Object.entries(options.vcsConflictSides ?? {});
	const conflictSideStage = (key: string): 2 | 3 | undefined => {
		let stage: 2 | 3 | undefined;
		let depth = -1;
		for (const [operand, side] of conflictSides) {
			const scope = normalizeMapKey(realpathOrResolve(operand));
			if (!isWithinForm(key, scope)) continue;
			// The most specific operand wins when two overlap.
			if (scope.length > depth) {
				depth = scope.length;
				stage = side;
			}
		}
		return stage;
	};
	// Both sides are one form (`normalizeMapKey` of a real path), so the
	// containment test is the text one, with no second filesystem read.
	const isNamed = (key: string): boolean =>
		[...namedPaths].some((named) => isWithinForm(key, named));
	// A named entry is listed by git status, so it differs from HEAD or the
	// index: that is the write. Only a path that was clean before the command
	// can be credited so (`cp -n` over a user edit wrote nothing).
	const isNamedWrite = (absPath: string): boolean =>
		cleanBefore?.has(normalizeMapKey(absPath)) === false &&
		isNamed(normalizeMapKey(realpathOrResolve(absPath)));
	// Kernel "stale" = modified AFTER the window floor - exactly the writes
	// this command may have authored, so exactly the entries that would be
	// dispatched absent any other filtering.
	async function isChanged(entry: GitStatusEntry): Promise<boolean> {
		const { absPath } = entry;
		try {
			const stat = await fs.promises.stat(absPath);
			if (!stat.isFile()) return false;
			// #4909: the same stamp as before the command is not its write, however
			// fresh the mtime: the window also covers an edit made just before.
			if (
				options.dirtyStamps?.get(normalizeMapKey(absPath)) === printOf(absPath)
			)
				return false;
			if (isNamedWrite(absPath)) return true;
			return (
				freshnessFromMtime({ mtimeMs: stat.mtimeMs, referenceMs: floorMs })
					.verdict === "stale"
			);
		} catch {
			// Deleted or vanished: deletions are deliberately unreported.
			return false;
		}
	}
	let excludedIncomingCount = 0;
	const excludedIncomingPaths: string[] = [];
	const restoredWithheldKeys = new Set<string>();
	let candidates = entries;
	// The shell call's status belongs to its final command or pipeline, not
	// necessarily git. Only checkout evidence can arm the clean exclusion.
	let integration = options.integration;
	if (integration !== undefined) {
		// A completed merge leaves its incoming paths committed. A later
		// staged patch belongs to another operation, even when HEAD moved
		// during this call (M6). Only pending integration markers qualify.
		const markers = await readGitIntegrationMarkers(root);
		const markerPresent =
			options.integrationMarkersBefore !== undefined &&
			markers !== undefined &&
			markers.some(
				(hash, index) =>
					hash !== null && hash !== options.integrationMarkersBefore?.[index],
			);
		integration = markerPresent ? "clean" : "failed";
	}

	if (integration === "clean" || (integration === "failed" && hasUnmerged)) {
		// Clean index-only (`XY` with a blank Y) means "staged, worktree matches
		// the index". After a
		// FAILED integration, merge, rebase, cherry-pick and revert REFUSE to
		// start against a dirty index, so no agent-staged file can be sitting
		// here (#2060 F5, probed on git 2.55). After a CLEAN one (#5896) the
		// pending result is staged; unnamed later staging remains ambiguous. An
		// unknown-but-well-formed pair is NOT classified as incoming - capture
		// wins when in doubt.
		// Scope (failed case): the refusal argument covers content staged BEFORE
		// the integration started. Content staged mid-call, after the conflict
		// began, is indistinguishable from incoming and is excluded too; the
		// excluded count below is the visibility for that edge.
		// A blank Y already excludes every unmerged pair (all seven are two
		// letters), so this needs no separate unmerged term.
		const kept: GitStatusEntry[] = [];
		for (const entry of entries) {
			const cleanIndexOnly =
				entry.status[1] === " " && isKnownPorcelainStatus(entry.status);
			// #5896 round 2 (R3): a file this command staged by name is the
			// command's own staging, never the other side's content — the one
			// discriminator final status cannot give. Clean arm only: the
			// failed arm keeps its #2060 edge, where a mid-call staging is part
			// of resolving the conflict and the excluded count is its visibility.
			if (
				!cleanIndexOnly ||
				(integration === "clean" &&
					commandStaged.has(normalizeMapKey(entry.absPath)))
			) {
				kept.push(entry);
				continue;
			}
			// #2081: only count entries the mtime window would otherwise have
			// dispatched. A long-staged clean-index path outside the window was
			// never going to be reported, so dropping it here is not suppression.
			if (await isChanged(entry)) {
				excludedIncomingCount += 1;
				// CR3: the path itself, for the awaited resync population.
				excludedIncomingPaths.push(normalizeMapKey(entry.absPath));
			}
		}
		candidates = kept;
	}
	// #5896 round 2 (R4): an unmerged entry within a conflict-side operand is
	// compared against that side's stage blob — `UU` is what both a pure side
	// restore and a later unnamed edit look like, so only the content answers.
	// One `git ls-files --stage` read serves every compared entry; a failed or
	// absent answer keeps the credit (in-doubt toward the agent).
	let stageHashes: Map<string, string> | undefined;
	let worktreeHashes: Map<string, string> | undefined;
	if (conflictSides.length > 0) {
		const comparedRel: string[] = [];
		const comparedAbs: string[] = [];
		for (const entry of candidates) {
			if (!isUnmergedStatus(entry.status)) continue;
			const key = normalizeMapKey(entry.absPath);
			if (restoredRewritten.has(key)) continue;
			if (conflictSideStage(key) === undefined) continue;
			// isChanged already confirmed the file exists. Git's own path text is
			// `/`-separated on every host (#5973), so the pathspec and the lookup
			// key below are too.
			comparedRel.push(toPosix(path.relative(root, entry.absPath)));
			comparedAbs.push(entry.absPath);
		}
		if (comparedRel.length > 0) {
			[stageHashes, worktreeHashes] = await Promise.all([
				readIndexStageHashes(root, comparedRel),
				readWorktreeBlobHashes(root, comparedAbs),
			]);
		}
	}
	const paths: string[] = [];
	const namedCredited: string[] = [];
	// #5616: the paths no named write claimed. A named one was dirty before or
	// has no dirty set, so it is never credited, and the caller drops its cause
	// with the other named paths.
	const unnamed: string[] = [];
	for (const entry of candidates) {
		if (!(await isChanged(entry))) continue;
		const key = normalizeMapKey(entry.absPath);
		// #5896 round 2: an entry a restore covered is the VCS's content when
		// the worktree matches the index (Y blank) — or, for a conflict side,
		// the side's stage blob. A path a later segment of the command wrote
		// under the operand is the agent's edit again and keeps its credit.
		let pureRestored = false;
		if (
			!restoredRewritten.has(key) &&
			restoredScopes.some((scope) => isWithinForm(key, scope))
		) {
			if (entry.status[1] === " " && isKnownPorcelainStatus(entry.status))
				pureRestored = true;
			else if (isUnmergedStatus(entry.status)) {
				const stage = conflictSideStage(key);
				if (
					stage !== undefined &&
					stageHashes !== undefined &&
					worktreeHashes !== undefined
				) {
					const sideHash = stageHashes.get(
						`${toPosix(path.relative(root, entry.absPath))}:${stage}`,
					);
					const worktreeHash = worktreeHashes.get(key);
					pureRestored =
						sideHash !== undefined &&
						worktreeHash !== undefined &&
						sideHash === worktreeHash;
				}
			}
		}
		paths.push(key);
		if (isNamedWrite(entry.absPath)) {
			if (!pureRestored) namedCredited.push(key);
		} else unnamed.push(key);
		if (pureRestored) restoredWithheldKeys.add(key);
	}
	let scriptCredit: ScriptCreditVerdicts | undefined;
	if (options.scriptCredit) {
		// After every await above, so a write recorded meanwhile counts.
		const observed = options.scriptCredit.observedWriters();
		scriptCredit = { credited: [], withheld: [] };
		for (const key of unnamed) {
			const cause: ScriptCreditCause | undefined = restoredWithheldKeys.has(key)
				? "vcs-restored"
				: cleanBefore === undefined
					? dirtySetCut
						? "dirty-set-cut"
						: "no-dirty-set"
					: cleanBefore.has(key)
						? "dirty-before"
						: observed.has(key)
							? "other-writer"
							: undefined;
			if (cause === undefined) scriptCredit.credited.push(key);
			else scriptCredit.withheld.push({ key, cause });
		}
	}
	return {
		verdict: "recovered",
		paths,
		scannedCount: paths.length,
		// Omitted when zero so the common outcome keeps one shape.
		...(excludedIncomingCount > 0 ? { excludedIncomingCount } : {}),
		...(excludedIncomingPaths.length > 0 ? { excludedIncomingPaths } : {}),
		...(restoredWithheldKeys.size > 0
			? { vcsRestoredWithheld: [...restoredWithheldKeys] }
			: {}),
		...(unknownStatusCount > 0 ? { unknownStatusCount } : {}),
		...(namedCredited.length > 0 ? { namedCredited } : {}),
		...(scriptCredit ? { scriptCredit } : {}),
	};
}

/**
 * #5896 round 2 (R4): the index stage hashes of the given root-relative
 * paths, one `git ls-files --stage` read. Each line is `<mode> <object>
 * <stage>\t<path>`; conflicted paths list one line per surviving stage.
 * `undefined` when git could not answer: the caller keeps the credit.
 */
async function readIndexStageHashes(
	root: string,
	relPaths: readonly string[],
): Promise<Map<string, string> | undefined> {
	const result = await safeSpawnAsync(
		"git",
		["ls-files", "--stage", "-z", "--", ...relPaths],
		{ cwd: root, timeout: 3000 },
	);
	if (result.error || (result.status !== 0 && result.status !== null))
		return undefined;
	const hashes = new Map<string, string>();
	for (const line of (result.stdout ?? "").split("\0")) {
		if (!line) continue;
		const tab = line.indexOf("\t");
		if (tab < 0) continue;
		const meta = line.slice(0, tab).trim().split(" ");
		if (meta.length !== 3 || !/^[123]$/.test(meta[2] ?? "")) continue;
		hashes.set(`${line.slice(tab + 1)}:${meta[2]}`, meta[1] ?? "");
	}
	return hashes;
}

/**
 * #5896 round 2 (R4): the object id of each worktree file, one `git
 * hash-object` read for the whole compared set — the same identity form the
 * stage hashes use, in whatever hash format the repository itself uses.
 * `undefined` when git could not answer, so the caller keeps the credit.
 */
async function readWorktreeBlobHashes(
	root: string,
	absPaths: readonly string[],
): Promise<Map<string, string> | undefined> {
	const result = await safeSpawnAsync(
		"git",
		["hash-object", "--", ...absPaths],
		{ cwd: root, timeout: 3000 },
	);
	if (result.error || (result.status !== 0 && result.status !== null))
		return undefined;
	const hashes = (result.stdout ?? "").split("\n").filter(Boolean);
	// A partial answer (a vanished file) reads as no answer: in-doubt credit.
	if (hashes.length !== absPaths.length) return undefined;
	const map = new Map<string, string>();
	for (let index = 0; index < absPaths.length; index += 1)
		map.set(
			normalizeMapKey(absPaths[index] ?? ""),
			hashes[index]?.trim() ?? "",
		);
	return map;
}
