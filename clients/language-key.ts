/**
 * THE language key of a file (#195): the language-registry id
 * (`resolveLanguage`: `typescript`, `python`, `c`), which is what users
 * write, never a dispatch kind (`jsts`, `cxx`). Two additions:
 *
 * - SHEBANG FALLBACK. An extensionless file the registry cannot place takes
 *   its language from its shebang interpreter (the pinned parser in
 *   `clients/shell-dialect.ts`). A file with an extension never does.
 * - SHELL DIALECT. A shell file that states a dialect (directive, shebang,
 *   `.zsh`/`.bash`) is keyed by it first (`zsh`, then `shell`). One that
 *   states none (`Makefile`) gets no dialect key, so `bash` never captures
 *   it through the resolver's bash default.
 */

import { extname } from "node:path";
import type { FileKind } from "./file-kinds.js";
import {
	LANGUAGES,
	type LanguageEntry,
	resolveLanguage,
} from "./language-registry.js";
import {
	readShebangInterpreter,
	resolveShellFileDialect,
} from "./shell-dialect.js";

/** The registry's shell language id. */
const SHELL_LANGUAGE_ID = "shell";

/**
 * Shell dialects that are language keys of their own, looked up before
 * `shell`. None collides with a registry id (pinned by test).
 */
export const SHELL_DIALECT_KEYS: readonly string[] = [
	"sh",
	"bash",
	"zsh",
	"dash",
	"ash",
	"ksh",
	"mksh",
	"busybox",
];

/** What decided a file's language. */
export type LanguageSource = "name" | "shebang";

/** Where a resolved dialect came from, most authoritative first. */
export type DialectSource = "directive" | "shebang" | "extension" | "default";

/** A dialect and the evidence that decided it. */
export interface ResolvedDialect {
	readonly dialect: string;
	readonly source: DialectSource;
}

/** A file's registry language and the evidence that decided it. */
export interface ResolvedFileLanguage {
	readonly entry: LanguageEntry;
	readonly source: LanguageSource;
}

/** A file's language key and how it was reached. */
export interface ResolvedLanguageKey {
	/** The registry language id, or undefined for an unplaced file. */
	readonly language: string | undefined;
	/** The coarse dispatch kind the registry maps the language onto. */
	readonly kind?: FileKind;
	/** What decided the language; absent for an unplaced file. */
	readonly languageSource?: LanguageSource;
	/** The shell dialect, when the language is shell and the file states one. */
	readonly dialect?: ResolvedDialect;
	/**
	 * Keys to look a setting up by, most specific first: the dialect key,
	 * then the language id. Empty for an unplaced file.
	 */
	readonly candidates: readonly string[];
}

/** A parsed language key. */
export interface ParsedLanguageKey {
	/** The registry language id the key belongs to. */
	readonly language: string;
	/** The shell dialect, for a dialect key (`zsh` -> shell, zsh). */
	readonly dialect?: string;
}

const LANGUAGE_IDS: ReadonlySet<string> = new Set(
	LANGUAGES.map((entry) => entry.id),
);
const BY_ID: ReadonlyMap<string, LanguageEntry> = new Map(
	LANGUAGES.map((entry) => [entry.id, entry]),
);
const DIALECT_KEYS: ReadonlySet<string> = new Set(SHELL_DIALECT_KEYS);

/** A registry language id or a shell dialect key; undefined otherwise. */
export function parseLanguageKey(key: string): ParsedLanguageKey | undefined {
	if (LANGUAGE_IDS.has(key)) return { language: key };
	if (DIALECT_KEYS.has(key))
		return { language: SHELL_LANGUAGE_ID, dialect: key };
	return undefined;
}

/**
 * Shebang interpreter names and the registry language each runs, after a
 * trailing version is stripped (`python3.12` -> `python`, `pypy3` ->
 * `pypy`). An interpreter whose language the registry lacks, or a launcher
 * that can run anything (`uv run`, `env` alone), leaves the file unplaced.
 */
export const INTERPRETER_LANGUAGES: ReadonlyMap<string, string> = new Map([
	["python", "python"],
	["pypy", "python"],
	["node", "javascript"],
	["nodejs", "javascript"],
	["bun", "javascript"],
	["deno", "typescript"],
	["ts-node", "typescript"],
	["tsx", "typescript"],
	...SHELL_DIALECT_KEYS.map((name) => [name, SHELL_LANGUAGE_ID] as const),
	["fish", "fish"],
	["ruby", "ruby"],
	["jruby", "ruby"],
	["perl", "perl"],
	["lua", "lua"],
	["luajit", "lua"],
	["php", "php"],
	["pwsh", "powershell"],
	["elixir", "elixir"],
	["swift", "swift"],
	["groovy", "groovy"],
	["julia", "julia"],
	["rscript", "r"],
]);

/**
 * Names whose trailing digits are part of a different language, not a
 * version: `perl6` is Raku, which the registry does not have.
 */
const NOT_A_VERSION: ReadonlySet<string> = new Set(["perl6"]);

/** BusyBox runs every applet; only its shell applets make a script a shell. */
const BUSYBOX_SHELL_APPLETS: ReadonlySet<string> = new Set(["sh", "ash"]);

/** A name without its trailing version digits: `python3.12` -> `python`. */
function stripTrailingDigits(name: string): string {
	return name.replace(/[\d.]+$/, ""); // NOSONAR S8786: an interpreter name from a shebang line, read from at most the first 4096 bytes of the file (the shell-dialect read; the language read takes 256); quadratic on a long digit run (4096 chars 7 ms) (#6253)
}

/**
 * The registry language a shebang interpreter name runs, if known. `firstArg`
 * is the word after the name: `busybox awk` runs awk, so BusyBox counts only
 * with a shell applet (#195 review G1).
 */
export function languageForInterpreter(
	interpreter: string,
	firstArg?: string,
): string | undefined {
	const name = interpreter.toLowerCase();
	// Only the dotted version is removed here (`perl6.0` -> `perl6`): the digits
	// of a name like `perl6` are part of it, so the bare-digit strip below
	// would read it as `perl`.
	if (NOT_A_VERSION.has(name.replace(/\.[\d.]+$/, ""))) return undefined; // NOSONAR S8786: an interpreter name from a shebang line, read from the first 256 bytes of the file; quadratic on a long dot run (#6253)
	const key = INTERPRETER_LANGUAGES.has(name)
		? name
		: stripTrailingDigits(name);
	if (key === "busybox" && !BUSYBOX_SHELL_APPLETS.has(firstArg ?? ""))
		return undefined;
	return INTERPRETER_LANGUAGES.get(key);
}

/**
 * A file's registry language: `resolveLanguage`'s answer, else, for an
 * extensionless file only, its shebang interpreter's language. Reads at most
 * a shebang line from disk, and only for an extensionless file the registry
 * cannot place.
 */
export function resolveFileLanguage(
	filePath: string,
): ResolvedFileLanguage | undefined {
	const byName = resolveLanguage(filePath);
	if (byName) return { entry: byName, source: "name" };
	if (extname(filePath) !== "") return undefined;
	const program = readShebangInterpreter(filePath);
	const id =
		program === null
			? undefined
			: languageForInterpreter(program.name, program.firstArg);
	const entry = id === undefined ? undefined : BY_ID.get(id);
	return entry === undefined ? undefined : { entry, source: "shebang" };
}

/** Dialect-bearing shell extensions (upstream maps only `.zsh` to a name). */
const SHELL_DIALECT_EXTENSIONS: ReadonlyMap<string, string> = new Map([
	[".zsh", "zsh"],
	[".bash", "bash"],
]);

/** The dialect a shell file states (`resolveShellFileDialect`), with its evidence. */
function shellDialect(filePath: string): ResolvedDialect | undefined {
	const resolved = resolveShellFileDialect(filePath);
	if (resolved.directive !== null)
		return { dialect: resolved.dialect, source: "directive" };
	if (resolved.shebang !== null) {
		// A versioned shell interpreter (`zsh5`) runs the dialect its name strips
		// to (`zsh`), as `languageForInterpreter` reads it (#195 review G2). The
		// directive above keeps its own spelling.
		const stripped = stripTrailingDigits(resolved.shebang);
		return {
			dialect: DIALECT_KEYS.has(stripped) ? stripped : resolved.dialect,
			source: "shebang",
		};
	}
	const ext = extname(filePath).toLowerCase();
	// The extension's own dialect: the resolver's bash default for an
	// unreadable `.zsh` is not extension evidence (#195 review).
	const byExtension = SHELL_DIALECT_EXTENSIONS.get(ext);
	if (byExtension !== undefined)
		return { dialect: byExtension, source: "extension" };
	// `.sh` with no shebang or directive: the resolver's bash default is
	// upstream's own answer for it, so it is stated as such.
	if (ext === ".sh") return { dialect: resolved.dialect, source: "default" };
	return undefined;
}

/**
 * Resolve a file's language key. Reads up to the dialect owner's sniff
 * budget (4 KB) for a shell file, a shebang line for an extensionless file
 * the registry cannot place, and nothing otherwise.
 */
export function resolveLanguageKey(filePath: string): ResolvedLanguageKey {
	const resolved = resolveFileLanguage(filePath);
	if (resolved === undefined) return { language: undefined, candidates: [] };
	const { entry, source: languageSource } = resolved;
	const base = {
		language: entry.id,
		...(entry.kind === undefined ? {} : { kind: entry.kind }),
		languageSource,
	};
	if (entry.id !== SHELL_LANGUAGE_ID)
		return { ...base, candidates: [entry.id] };
	const dialect = shellDialect(filePath);
	if (dialect === undefined) return { ...base, candidates: [entry.id] };
	return {
		...base,
		dialect,
		candidates: DIALECT_KEYS.has(dialect.dialect)
			? [dialect.dialect, entry.id]
			: [entry.id],
	};
}
