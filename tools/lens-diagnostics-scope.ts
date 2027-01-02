/**
 * Which files and project rows a `lens_diagnostics` call reads: the ignore
 * matcher, the `paths` restrictor and the project rule policy.
 */
import * as fsSync from "node:fs";
import * as path from "node:path";
import {
	applyRulePolicy,
	type RulePolicy,
} from "../clients/dispatch/rule-policy.js";
import { getProjectIgnoreMatcher } from "../clients/file-utils.js";
import {
	isWithinForm,
	normalizeFilePath,
	resolveUnfolded,
} from "../clients/path-utils.js";
import type {
	ProjectDiagnostic,
	ProjectDiagnosticsDeltaReport,
	ProjectDiagnosticsSnapshot,
} from "../clients/project-diagnostics/types.js";

export function createCurrentIgnoreFilter(
	cwd: string,
): (filePath: string) => boolean {
	try {
		const matcher = getProjectIgnoreMatcher(cwd);
		return (filePath: string) =>
			!matcher.isIgnored(path.resolve(filePath), false);
	} catch {
		// Diagnostics should remain available even if an ignore config/root probe is
		// temporarily unreadable. Walkers already treat config load failures as
		// non-fatal; match that behavior for cached diagnostic presentation.
		return () => true;
	}
}

// ── paths scope restrictor (#461) ─────────────────────────────────────────────
//
// `paths` narrows any mode to an explicit file/directory list — a wrapper tool
// (e.g. "check exactly the git-staged files") passes whatever a `git diff
// --name-only` gave it. Entries may be files or directories (directories match
// as prefixes — cheap via the same predicate, and "run on src/" is a natural
// wrapper call); relative entries resolve against cwd. Deliberately NOT run
// through the project ignore matcher for explicitly-listed files, matching
// `lsp_diagnostics`' `paths` param, which also takes explicit entries as-is
// (only its directory/auto-walk mode applies the ignore matcher) — an agent
// that names a file by hand is assumed to mean it regardless of `.gitignore`.

export interface PathsScope {
	/** True when the file (or a directory prefix of it) was requested. */
	includeFile: (filePath: string) => boolean;
	/** True only when the exact file was explicitly named by the caller. */
	includeExplicitFile: (filePath: string) => boolean;
	/** Absolute paths of requested entries that don't exist on disk. */
	missing: string[];
	/**
	 * Resolved, on-disk-existing absolute FILE paths (directory entries are
	 * expanded lazily via `includeFile`'s prefix match, never eagerly listed).
	 * This is what mode=full feeds to the active LSP sweep / cheap scanner as an
	 * explicit file list — a nonexistent entry has nothing to scan.
	 */
	existingEntries: string[];
	/**
	 * True when any entry was a directory. mode=full then falls back to the
	 * normal project walk (narrowed by includeFile) — passing only
	 * `existingEntries` would silently skip every file under the requested
	 * directories, an under-scan the caller has no way to detect.
	 */
	hasDirectoryEntries: boolean;
}

/**
 * Resolves the `paths` entries into a scope predicate. Returns `undefined` when
 * the caller sent none (callers then fall back to no restriction). The entries
 * arrive from `readPathsArgument` (#5041), already admitted and host-resolved.
 */
export function resolvePathsScope(entries: string[]): PathsScope | undefined {
	if (entries.length === 0) return undefined;

	const missing: string[] = [];
	const fileEntries: string[] = [];
	const existingEntries: string[] = [];
	const dirEntries: string[] = [];
	for (const entry of entries) {
		let stat: fsSync.Stats;
		try {
			stat = fsSync.statSync(entry);
		} catch {
			// Nonexistent on disk right now — still treated as a file-key match
			// candidate for the delta/all cache filter (not just dropped): the
			// wrapper use case passes git output, where a deleted-but-staged path
			// legitimately has no on-disk file yet may still have cached findings
			// from before deletion. Excluded from `existingEntries` (nothing to
			// actively scan) and recorded in `missing` for mode=full's skipped-note.
			missing.push(entry);
			fileEntries.push(entry);
			continue;
		}
		if (stat.isDirectory()) {
			dirEntries.push(entry);
		} else {
			fileEntries.push(entry);
			existingEntries.push(entry);
		}
	}

	const fileKeys = new Set(fileEntries.map((f) => normalizeFilePath(f)));
	const dirPrefixes = dirEntries.map((d) => normalizeFilePath(d));

	const includeExplicitFile = (filePath: string): boolean =>
		fileKeys.has(normalizeFilePath(resolveUnfolded(filePath)));
	const includeFile = (filePath: string): boolean => {
		const key = normalizeFilePath(resolveUnfolded(filePath));
		if (fileKeys.has(key)) return true;
		return dirPrefixes.some((prefix) => isWithinForm(key, prefix));
	};

	return {
		includeFile,
		includeExplicitFile,
		missing,
		existingEntries,
		hasDirectoryEntries: dirEntries.length > 0,
	};
}

/** Short, honest note for delta/all when `paths` filtered everything out — these modes are cache-only, so an unseen file legitimately shows nothing. */
export function pathsScopeCacheOnlyNote(scope: PathsScope | undefined): string {
	if (!scope) return "";
	return (
		"\n\nNote: paths restricts this to cached findings for files pi-lens has " +
		"already dispatched this session — mode=delta/all can't see files it " +
		"hasn't touched. Use mode=full to actively scan exactly these paths."
	);
}

export function createScopedFileFilter(
	cwd: string,
	pathsScope?: PathsScope,
): (filePath: string) => boolean {
	const ignoreFile = createCurrentIgnoreFilter(cwd);
	return (filePath: string) => {
		if (!pathsScope) return ignoreFile(filePath);
		if (!pathsScope.includeFile(filePath)) return false;
		return pathsScope.includeExplicitFile(filePath) || ignoreFile(filePath);
	};
}

export function filterProjectDiagnosticsSnapshot(
	snapshot: ProjectDiagnosticsSnapshot | undefined,
	includeFile: (filePath: string) => boolean,
): ProjectDiagnosticsSnapshot | undefined {
	if (!snapshot) return undefined;
	return {
		...snapshot,
		diagnostics: snapshot.diagnostics.filter((d) => includeFile(d.filePath)),
	};
}

export function filterProjectDiagnosticsDeltaReport(
	report: ProjectDiagnosticsDeltaReport | undefined,
	includeFile: (filePath: string) => boolean,
): ProjectDiagnosticsDeltaReport | undefined {
	if (!report) return undefined;
	return {
		...report,
		diagnostics: report.diagnostics.filter((d) => includeFile(d.filePath)),
	};
}

/**
 * Apply the project rule policy to a project-diagnostics snapshot/delta
 * report's `diagnostics` list, in place of the collection's shape. Used by
 * `formatFullMode` so `projectSnapshot.diagnostics.length` /
 * `projectDelta.diagnostics.length` — which feed both the merged summaries
 * and the `details.projectDiagnostics`/`details.projectDiagnosticsDelta`
 * counts — already reflect the policy instead of reporting a pre-policy
 * count that disagrees with the rendered text.
 */
export function applyProjectRulePolicy<
	T extends { diagnostics: ProjectDiagnostic[] },
>(
	value: T | undefined,
	policyMap: RulePolicy | undefined,
	root: string,
): T | undefined {
	if (!value) return undefined;
	return {
		...value,
		diagnostics: applyRulePolicy(value.diagnostics, policyMap, {
			root,
			filePath: value.diagnostics[0]?.filePath ?? root,
		}),
	};
}
