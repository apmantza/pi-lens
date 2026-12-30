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

/** Keeps the count line on: a user's `RUST_LOG` can turn it off. */
export const TAPLO_ENV = { RUST_LOG: "info" };

/**
 * Whether taplo's count line says it read no file; `undefined` when the run
 * printed none. The config's `include` and `exclude` can drop any file, and the
 * argument escape cannot reach them. taplo 0.10.0 can exit before writing that
 * last line (#6735), so its absence proves nothing: ask once more.
 */
export function taploReadNoFile(output: string): boolean | undefined {
	const found = /found files total=(\d+) excluded=(\d+)/.exec(output);
	return found === null ? undefined : found[1] === found[2];
}
