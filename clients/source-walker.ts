/**
 * Shared directory-walk primitives (refs #191, "unify the three divergent
 * source walkers").
 *
 * `source-filter.ts` (`collectSourceFiles`/`collectSourceFilesAsync`),
 * `language-profile.ts` (`collectSourceFilesForWarmup`), and
 * `startup-scan.ts` (`countSourceFilesWithinLimit`/`countSourceFilesWithinLimitAsync`)
 * each re-implement a `readdirSync` + ignore-matcher + exclude-dir walk. The
 * SonarCloud duplication flagged on PR #188's async variants is a symptom of
 * this repeated boilerplate.
 *
 * This module intentionally does NOT own the full traversal loop for any
 * caller. Each walker's loop shape (sync-recursive vs. stack-based, yield
 * cadence, file-classification rules — extensions vs. regex vs. build-artifact
 * detection, hard caps vs. count-and-early-exit) is caller-specific and
 * preserved exactly where it already lived; unifying those would silently
 * change observable behavior (e.g. which files survive a `maxFiles` cap on an
 * over-large tree), which issue #191 explicitly calls out as NOT to do
 * silently.
 *
 * What genuinely was duplicated five times across those files is:
 *   1. The "should I recurse into this directory" decision — ignore-matcher +
 *      exclude-dir-name, plus two checks only `source-filter.ts` needs
 *      (generated-artifact directories, symlink-following).
 *   2. The `readdirSync(..., { withFileTypes: true })` + try/catch-swallow
 *      boilerplate (a missing/unreadable directory is silently skipped).
 * Both are centralized here so there is exactly one place that encodes "what
 * counts as an excluded directory."
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ProjectIgnoreMatcher } from "./file-utils.js";
import { isExcludedDirName } from "./file-utils.js";
import { isGeneratedArtifactDirectoryName } from "./generated-artifacts.js";
import { createDeadline, yieldIfOverBudget } from "./cooperative-budget.js";

/**
 * Read a directory's entries, returning `[]` for a permission-denied or
 * missing directory instead of throwing. Shared by every walker below — a
 * directory can legitimately disappear or become unreadable mid-walk (race
 * with another process, a broken symlink target, etc.) and every existing
 * caller already treated that as "yields no entries," not a hard failure.
 */
export function readDirEntriesSafe(
	dirPath: string,
	onUnreadable?: () => void,
): fs.Dirent[] {
	try {
		return fs.readdirSync(dirPath, { withFileTypes: true });
	} catch (err) {
		reportUnreadable(err, onUnreadable);
		return [];
	}
}

/**
 * A directory that is gone holds nothing; any other failed read leaves its
 * content unknown, which a caller that claims absence must be told (#6772).
 */
function reportUnreadable(err: unknown, onUnreadable?: () => void): void {
	if ((err as NodeJS.ErrnoException).code !== "ENOENT") onUnreadable?.();
}

/**
 * Async twin of {@link readDirEntriesSafe} (refs #1137) — the identical
 * "unreadable directory yields no entries" contract, but the read itself
 * happens off the event loop via `fs.promises.readdir`.
 *
 * Why this exists: chunked yielding is NOT sufficient to keep the loop free.
 * `walkTreeStackAsync` already `setImmediate`-yielded every N entries, yet each
 * per-directory read was still `readdirSync` — so on a cloud-backed tree
 * (OneDrive, network drive) one stalled directory read blocked the Node loop,
 * and pi's TUI, for the *entire* stall regardless of yield cadence. That is the
 * exact shape #1170 already fixed in `pipeline.ts`'s autofix snapshot walk
 * ("the walk was already async + chunk-yielding, but each synchronous per-dir
 * read still blocked on a cloud stall"); #1170 deferred the SHARED engine, and
 * this is that same fix applied here — so every async walker gets it at once.
 */
export async function readDirEntriesSafeAsync(
	dirPath: string,
	onUnreadable?: () => void,
): Promise<fs.Dirent[]> {
	try {
		return await fs.promises.readdir(dirPath, { withFileTypes: true });
	} catch (err) {
		reportUnreadable(err, onUnreadable);
		return [];
	}
}

export interface DirWalkPolicy {
	/** Project ignore rules (.gitignore + .pi-lens.json), from `getProjectIgnoreMatcher`. */
	ignoreMatcher: ProjectIgnoreMatcher;
	/** Extra directory-name/glob patterns to exclude, merged with the shared default list. */
	extraExcludeDirs?: string[];
	/**
	 * Also exclude directories that look like generated/build-artifact output
	 * (e.g. `dist`, `.next`, `__generated__`). Only `source-filter.ts` opts into
	 * this today — `language-profile.ts` and `startup-scan.ts` never checked
	 * for it, so their walkers must pass this as `false`/omitted to keep their
	 * existing behavior.
	 */
	skipGeneratedArtifactDirs?: boolean;
	/**
	 * Recurse into symlinked directories. Default `false` (skip them) —
	 * matches `source-filter.ts`'s existing default. `language-profile.ts` and
	 * `startup-scan.ts` never checked `entry.isSymbolicLink()` at all (i.e.
	 * always followed), so their call sites must pass `true` to preserve that.
	 */
	followSymlinks?: boolean;
}

/**
 * The one shared "should this directory be walked into" decision. Every
 * caller's own loop still owns *when* to call this (inline recursion vs. a
 * stack) and what to do with the answer.
 *
 * `onGeneratedDirSkip` (#1107 phase 2) fires exactly once when — and only
 * when — the `isGeneratedArtifactDirectoryName` branch is the reason this
 * directory is pruned, so a caller can count PRUNED DIRECTORIES (one event
 * per directory, regardless of how many files it contains) without
 * enumerating the directory's contents — doing that would defeat the whole
 * point of pruning it. Optional and unused by every caller except
 * `source-filter.ts`'s `classifyEntry`: the other two `shouldRecurseIntoDir`
 * callers (`language-profile.ts`, `startup-scan.ts`) always pass
 * `skipGeneratedArtifactDirs: false`, so this branch — and therefore the
 * callback — never fires for them.
 */
export function shouldRecurseIntoDir(
	entry: fs.Dirent,
	fullPath: string,
	policy: DirWalkPolicy,
	onGeneratedDirSkip?: () => void,
): boolean {
	if (isExcludedDirName(entry.name, policy.extraExcludeDirs ?? [])) {
		return false;
	}
	if (policy.ignoreMatcher.isIgnored(fullPath, true)) return false;
	if (
		policy.skipGeneratedArtifactDirs === true &&
		isGeneratedArtifactDirectoryName(entry.name)
	) {
		onGeneratedDirSkip?.();
		return false;
	}
	if (policy.followSymlinks !== true && entry.isSymbolicLink()) return false;
	return true;
}

// ---------------------------------------------------------------------------
// Bounded-walk engine (refs #761).
//
// Every recursive tree walker in the repo re-implemented the same traversal
// skeleton — the `readdirSync` + for-entry loop, the sync-recursion / async-
// stack shapes, and the `setImmediate` yield cadence — so each hardening
// episode (#747→#751/#754 home ceilings, #758/#759→#760/#764 entry budgets)
// cost O(number-of-walkers) to apply. These three drivers own the LOOP and the
// mechanical yield cadence exactly once; each walker plugs in a per-entry
// `WalkVisitor` that classifies one entry and charges its own bounds, keeping
// the classification/policy (symlink handling, artifact probes, source-file
// patterns, budget arithmetic) caller-specific by design — the bounds
// arithmetic genuinely differs by an off-by-one between the count family
// (post-classify `visited >= max`) and the collect family (pre-classify
// `visited > max`), so it stays in the visitor rather than being forced onto
// one shared comparison (#761: consolidate the loop, not the policy).
// ---------------------------------------------------------------------------

/**
 * One directory's entries, as the walk read them (#1979). Lives exactly as long
 * as the walk's snapshot of that directory; nothing outlives the visit.
 */
export class DirectoryListing {
	readonly #entries: readonly fs.Dirent[];
	#foldedNames: Set<string> | undefined;

	constructor(entries: readonly fs.Dirent[]) {
		this.#entries = entries;
	}

	/**
	 * False only when no entry of this directory could be the file at `target`
	 * on any filesystem, so a caller may treat it as absent without asking the
	 * filesystem. True means "possibly present": the caller still asks, which
	 * keeps the exact verdict for a directory-named twin, a broken symlink or a
	 * name that matches only case-sensitively. Names are case-folded and
	 * NFC-normalized so a case-insensitive filesystem (Windows, default macOS)
	 * or a normalization-insensitive one (macOS) never reports a real entry
	 * absent. `target` must lie directly in the listed directory.
	 */
	mayContain(target: string): boolean {
		this.#foldedNames ??= new Set(
			this.#entries.map((entry) => foldEntryName(entry.name)),
		);
		return this.#foldedNames.has(foldEntryName(path.basename(target)));
	}
}

function foldEntryName(name: string): string {
	return name.normalize("NFC").toLowerCase();
}

/**
 * What a {@link WalkVisitor} tells the driver to do with one directory entry
 * after it has classified (and bound-charged) it:
 *  - `"recurse"`: this entry is a directory to descend into. The driver owns
 *    the traversal order (depth-first; see each driver).
 *  - `"skip"`: nothing to do — keep walking.
 *  - `"stop"`: terminate the ENTIRE walk immediately (a bound tripped, or the
 *    walker found what it was looking for). Any state the caller needs
 *    (results collected, which bound tripped) lives in its own closure.
 */
export type WalkDisposition = "recurse" | "skip" | "stop";

/**
 * Per-entry step. Receives one directory entry and its already-joined absolute
 * path (the driver computes `path.join(dir, entry.name)` once), classifies it,
 * mutates the caller's own walk state via closure, and returns a
 * {@link WalkDisposition}. This is the single pluggable seam of the engine —
 * generalized from `visitCountEntry` (startup-scan) and
 * `chargeEntryBudget`/`classifyEntry` (source-filter).
 */
export type WalkVisitor = (
	entry: fs.Dirent,
	fullPath: string,
	/**
	 * The listing of the directory `entry` was read from (#1979): the driver
	 * already holds it, so a visitor that needs a sibling's existence can answer
	 * from memory instead of a filesystem probe per entry. The same instance is
	 * passed for every entry of one directory.
	 */
	siblings: DirectoryListing,
) => WalkDisposition;

export interface StackWalkOptions {
	/**
	 * Loop guard checked once before popping each directory (not per entry).
	 * Reproduces jscpd's per-directory entry budget (`visited < MAX_ENTRIES` as
	 * a `while` condition): the current directory's entry loop always runs to
	 * completion, but no further directory is popped once this returns true.
	 * When it stops the walk this way the driver returns `false` (the visitor
	 * never signalled `"stop"`).
	 */
	shouldStop?: () => boolean;
}

export interface AsyncStackWalkOptions extends StackWalkOptions {
	/**
	 * Yield to the macrotask queue (via `setImmediate`) when the monotonic work
	 * budget expires. `setImmediate` — not
	 * `Promise.resolve` — is required so stdin "data" events (also macrotasks)
	 * can interleave and keystrokes stay responsive during `session_start`
	 * (#703).
	 */
	/** Maximum synchronous CPU occupancy between macrotask yields. */
	budgetMs?: number;
	/**
	 * Optional async hook awaited once before the walk begins — used to prime
	 * the ignore-matcher's tracked-file index (`ensureTrackedIndex`, #703) so a
	 * tracked file matching a `.gitignore` pattern isn't dropped.
	 */
	beforeWalk?: () => Promise<void>;
	/** A directory the walk could not read (not one that is gone). */
	onUnreadable?: () => void;
}

/**
 * The one depth-first stack loop, written once as a generator so the sync and
 * async drivers below can't drift: it yields after every visited entry (the
 * async driver's chance to `setImmediate` between steps; the sync driver just
 * drains it), and its return value is true iff the visitor stopped the walk
 * via `"stop"` (vs. exhausting the tree or tripping `shouldStop`). Within each
 * directory, entries are visited left-to-right; entries the visitor marks
 * `"recurse"` are gathered and pushed in reverse after the entry loop, so the
 * pop order descends left-to-right.
 */
function* walkTreeStackSteps(
	rootDir: string,
	visit: WalkVisitor,
	shouldStop?: () => boolean,
): Generator<string | undefined, boolean, fs.Dirent[] | undefined> {
	const stack: string[] = [rootDir];
	while (stack.length > 0) {
		if (shouldStop?.()) return false;
		const dir = stack.pop();
		if (dir === undefined) continue;
		// Directory-read REQUEST (#1137): the generator never reads the
		// filesystem itself — it yields the directory path and the driver
		// supplies the entries. That is what lets the sync driver stay
		// `readdirSync` while the async driver reads via `fs.promises.readdir`
		// WITHOUT forking the traversal into two implementations that can
		// drift (the invariant this generator exists to protect).
		const entries = (yield dir) ?? [];
		const listing = new DirectoryListing(entries);
		const subDirs: string[] = [];
		for (const entry of entries) {
			const fullPath = path.join(dir, entry.name);
			const disposition = visit(entry, fullPath, listing);
			if (disposition === "stop") return true;
			if (disposition === "recurse") subDirs.push(fullPath);
			// Per-entry yield point: `undefined` distinguishes it from a
			// directory-read request above.
			yield undefined;
		}
		for (let i = subDirs.length - 1; i >= 0; i--) stack.push(subDirs[i]);
	}
	return false;
}

/**
 * Depth-first, stack-based synchronous driver — drains
 * {@link walkTreeStackSteps} with no pause between steps. Returns true iff the
 * visitor stopped the walk via `"stop"`.
 */
export function walkTreeStackSync(
	rootDir: string,
	visit: WalkVisitor,
	opts: StackWalkOptions = {},
): boolean {
	const steps = walkTreeStackSteps(rootDir, visit, opts.shouldStop);
	let step = steps.next();
	while (!step.done) {
		step = steps.next(
			step.value === undefined ? undefined : readDirEntriesSafe(step.value),
		);
	}
	return step.value;
}

/**
 * Async, chunked-yield twin of {@link walkTreeStackSync} — the identical
 * {@link walkTreeStackSteps} traversal, plus a `setImmediate` yield every
 * its monotonic budget so a large tree never holds the event loop in
 * one synchronous burst. Returns true iff the visitor stopped the walk via
 * `"stop"`.
 *
 * #1137: every per-directory read goes through {@link readDirEntriesSafeAsync},
 * so the walk is non-blocking on BOTH axes — CPU (the `setImmediate` cadence)
 * and I/O (the directory read itself). The yield cadence alone never covered
 * the I/O axis: a stalled cloud-backed `readdirSync` held the loop for the full
 * stall no matter how often the walk yielded around it.
 */
export async function walkTreeStackAsync(
	rootDir: string,
	visit: WalkVisitor,
	opts: AsyncStackWalkOptions,
): Promise<boolean> {
	await opts.beforeWalk?.();
	const steps = walkTreeStackSteps(rootDir, visit, opts.shouldStop);
	const deadline = createDeadline(opts.budgetMs ?? 8);
	let step = steps.next();
	while (!step.done) {
		if (step.value !== undefined) {
			// Directory-read request — satisfy it off the loop. No
			step = steps.next(
				await readDirEntriesSafeAsync(step.value, opts.onUnreadable),
			);
			deadline.reset();
			continue;
		}
		if (deadline.expired()) await yieldIfOverBudget(deadline);
		step = steps.next();
	}
	return step.value;
}

/**
 * Depth-first synchronous driver that descends into a `"recurse"` directory
 * IMMEDIATELY, before visiting the remaining sibling entries — the recursion
 * shape (and therefore the result-array order) of `source-filter.ts`'s sync
 * collector, which its stack-based async twin deliberately does NOT share.
 * Returns true iff the visitor stopped the walk via `"stop"`; the stop
 * propagates up through every recursion frame so the walk halts at once.
 */
export function walkTreeRecursiveSync(
	rootDir: string,
	visit: WalkVisitor,
	onUnreadable?: () => void,
): boolean {
	function scan(currentDir: string): boolean {
		const entries = readDirEntriesSafe(currentDir, onUnreadable);
		const listing = new DirectoryListing(entries);
		for (const entry of entries) {
			const fullPath = path.join(currentDir, entry.name);
			const disposition = visit(entry, fullPath, listing);
			if (disposition === "stop") return true;
			if (disposition === "recurse" && scan(fullPath)) return true;
		}
		return false;
	}
	return scan(rootDir);
}
