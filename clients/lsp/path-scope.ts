/**
 * #6758: which files a directory or a `paths` list stands for. Data only: what
 * is said about them is the caller's.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { getProjectIgnoreMatcher, isExcludedDirName } from "../file-utils.js";
import { resolveHostToolPath } from "../host-tool-path.js";
import {
	extensionsForLanguage,
	SCAN_LANGUAGE_PRIORITY,
} from "../language-registry.js";
import { normalizeMapKey } from "../path-utils.js";

/** The most files one directory or `paths` request reads. */
export const MAX_FILES = 100;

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
export async function expandPathsToFiles(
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
export async function collectDirectoryScanFiles(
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
