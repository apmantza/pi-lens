/**
 * taplo reads every file argument as a glob, so a name with brackets matches
 * nothing and exits 0 (#6558). Both `taplo check` and `taplo fmt` go through here.
 * The dialects differ: npm `@taplo/cli` 0.7.0 also globs `( )`, `{ }` and `|`, which
 * the managed 0.10.0 reads as plain characters.
 */

/** A name with none of `* ? [ ] { } ( ) |` comes back unchanged. */
export function taploFileArg(filePath: string): string {
	return filePath.replace(/[*?[\]{}()|]/g, "[$&]");
}

/** Off Windows, 0.7.0 turns a backslash into a separator under any escape. */
const GLOB_PATH =
	process.platform === "win32" ? /[*?[\]{}()|]/ : /[*?[\]{}()|\\]/;

/**
 * Whether taplo's count line says it read no file. The config's `include` and
 * `exclude` can drop any file, and the argument escape cannot reach them. When
 * no count line is there (`RUST_LOG=error` prints none), only a path with glob
 * characters is in doubt; an ordinary name keeps its verdict.
 */
export function taploReadNoFile(filePath: string, output: string): boolean {
	const found = /found files total=(\d+) excluded=(\d+)/.exec(output);
	return found === null ? GLOB_PATH.test(filePath) : found[1] === found[2];
}
