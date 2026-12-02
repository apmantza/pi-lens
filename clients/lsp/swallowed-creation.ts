/**
 * #5835: a created module whose creation the server swallowed.
 *
 * Classic `typescript-language-server` drops `workspace/didChangeWatchedFiles`
 * unless it runs client-side file watching, so tsserver hears of a new file
 * only from its own directory watcher, and that watcher skips a file that is
 * already open (`resolutionCache.fileIsOpen`, TypeScript 5.9.3). A `didOpen`
 * that beats the watcher, which is what pi-lens sends for a file it has just
 * seen written, therefore leaves every importer's failed lookup cached for the
 * server's life. Measured on the real server: a comment edit, a reopen of the
 * importer, a close or rewrite of the module and a sibling creation do not
 * clear it; the tsserver request `reloadProjects` does. TypeScript 7's native
 * server resolved every one of the same cases.
 *
 * The reload costs seconds on a large project (6.7 s to 13.8 s on this
 * repository), so it is never sent on a creation alone: only when the server
 * reports a module missing whose name is a creation it was told about.
 */
import { basename, dirname } from "node:path";

/** "Cannot find module 'x'": the resolver's two codes. */
const MODULE_NOT_FOUND_CODES = new Set(["2307", "2792"]);

const SOURCE_EXTENSION = /(\.d)?\.[cm]?[jt]sx?$/i;

/** The name an import of `file` ends with, without its extension. */
function moduleStem(file: string): string {
	return basename(file).replace(SOURCE_EXTENSION, "").toLowerCase();
}

/**
 * The most distinct module names kept per path. A path past it is a file with
 * more broken imports than a reload could answer one by one; the rest are
 * dropped and counted (`missingModuleNames`), never kept without bound.
 */
export const MISSING_MODULE_NAMES_MAX = 64;

/** The most characters (summed over the names) kept per path. */
export const MISSING_MODULE_NAMES_CHARS_MAX = 2048;

/**
 * The module names a publication's module-not-found diagnostics report: the
 * last segment of each import specifier, so a relative import and a path alias
 * read alike. Each name once, in report order, at most
 * `MISSING_MODULE_NAMES_MAX` of them within `MISSING_MODULE_NAMES_CHARS_MAX`
 * characters; `dropped` counts the distinct names left out, so the caller can
 * say that a creation it never tracked cannot reload anything.
 */
export function missingModuleNames(
	diagnostics: ReadonlyArray<{ code?: string | number; message: string }>,
): { names: string[]; dropped: number } {
	const kept: string[] = [];
	const seen = new Set<string>();
	let chars = 0;
	for (const { code, message } of diagnostics) {
		if (!MODULE_NOT_FOUND_CODES.has(String(code))) continue;
		const specifier = /'([^']+)'/.exec(message)?.[1];
		if (!specifier) continue;
		const name = moduleStem(specifier);
		if (seen.has(name)) continue;
		seen.add(name);
		if (
			kept.length >= MISSING_MODULE_NAMES_MAX ||
			chars + name.length > MISSING_MODULE_NAMES_CHARS_MAX
		)
			continue;
		kept.push(name);
		chars += name.length;
	}
	return { names: kept, dropped: seen.size - kept.length };
}

/**
 * Module specifiers a TS/JS source file imports, re-exports, requires, or
 * references (`/// <reference path="..." />`, JSDoc `@import`). Linear-time:
 * no nested quantifiers.
 */
const IMPORT_SPECIFIER =
	/\b(?:from|import|require)\s*(?:\(\s*)?['"]([^'"\r\n]+)['"]|\/\/\/\s*<reference\s+path\s*=\s*['"]([^'"\r\n]+)['"]/g;

/**
 * The distinct module stems `content` imports, in source order. Used before a
 * never-opened importer's first `didOpen` so a creation it already predates
 * triggers `reloadProjects` ahead of `didOpen` instead of returning one stale
 * TS2307 first.
 */
export function importedModuleNames(content: string): string[] {
	const names: string[] = [];
	const seen = new Set<string>();
	for (const match of content.matchAll(IMPORT_SPECIFIER)) {
		const specifier = match[1] ?? match[2];
		if (!specifier) continue;
		const name = moduleStem(specifier);
		if (!name || seen.has(name)) continue;
		seen.add(name);
		names.push(name);
	}
	return names;
}

/**
 * The members of `creations` that `reports` name as missing. An `index` file
 * also answers for its directory. A namesake elsewhere in the project matches
 * too; the caller spends each creation once, so that costs one reload.
 */
export function creationsReportedMissing(
	creations: Iterable<string>,
	reports: Iterable<readonly string[]>,
): string[] {
	const missing = new Set<string>();
	for (const names of reports) for (const name of names) missing.add(name);
	if (missing.size === 0) return [];
	const answered: string[] = [];
	for (const file of creations) {
		const stem = moduleStem(file);
		if (
			missing.has(stem) ||
			(stem === "index" && missing.has(moduleStem(dirname(file))))
		)
			answered.push(file);
	}
	return answered;
}
