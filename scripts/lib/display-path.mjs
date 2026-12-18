/**
 * Host-native display spelling for a path shown to a user or agent.
 *
 * Lives in `scripts/lib/` so bare-Node scripts (`scripts/pr-worktree.mjs`)
 * and the TypeScript runtime share ONE implementation without importing
 * gitignored generated `.js` output (#6336 F3); `clients/path-utils.ts`
 * re-exports it as the typed public path.
 *
 * Pure separator conversion: on Windows it folds `/` to `\\` (idempotent on
 * an already-native spelling); on POSIX it returns the input unchanged,
 * because a backslash there is a legal filename character. It never resolves,
 * stats, lowercases or changes a drive letter, so it is safe on an
 * already-resolved display path and must never feed a map key, subject
 * identity, durable record or LSP URI: those stay posix through
 * `toPosix`/`normalizeMapKey`.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function toDisplayPath(filePath) {
	return process.platform === "win32"
		? filePath.replace(/\//g, "\\")
		: filePath;
}
