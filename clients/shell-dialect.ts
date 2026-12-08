import * as fs from "node:fs";
import * as path from "node:path";

/**
 * ShellCheck's supported linter dialects, pinned per defect shape 16 to
 * `bash-lsp/bash-language-server@server-5.8.1`
 * `server/src/shellcheck/config.ts` (`SHELLCHECK_DIALECTS`). A dialect
 * outside this set cannot be analyzed at all — ShellCheck refuses it
 * outright (SC1071) and, where zsh code happens to parse under bash
 * semantics, reports findings built on the wrong dialect.
 */
export const SHELLCHECK_SUPPORTED_DIALECTS: readonly string[] = [
	"sh",
	"bash",
	"dash",
	"ksh",
	"busybox",
] as const;

export function isShellcheckDialectSupported(dialect: string): boolean {
	return SHELLCHECK_SUPPORTED_DIALECTS.includes(dialect);
}

/**
 * True only for a resolved `zsh` dialect. The Bash language server's file
 * filter uses this narrow predicate, not the ShellCheck set above: the LSP lane
 * stays as it was for every other dialect (#3968 AC1) and only zsh, which the
 * server's analyzer refuses, is kept out (#5230).
 */
export function isZshDialect(dialect: string): boolean {
	return dialect === "zsh";
}

// Upstream shebang/directive parsing, pinned to
// `bash-lsp/bash-language-server@server-5.8.1` `server/src/util/shebang.ts`
// (defect shape 16 — test vectors generated from the real binary, not invented):
const SHEBANG_REGEXP = /^#!(.+)/;
// `/path/to/env [-S] <shell>` or `/path/to/<shell>`; takes the interpreter NAME
// and the word after it (`busybox sh` names the `sh` applet).
const SHEBANG_INTERPRETER_REGEXP =
	/^[/](?:[^ /]+[/])*(?:env +(?:-S +)?)?([^ /]+)(?: +([^ /]+))?/;
// The first continuous run of blank/comment lines may carry a
// `shellcheck shell=<dialect>` directive (blanked comment lines keep the
// region open; any code line closes it).
const SHELLCHECK_SHELL_OR_EMPTY_REGEXP =
	/^\s*(?:#\s*shellcheck\s+(?:\S+\s+)*shell=(\w+)|#|$)/;
/** How many leading bytes dialect resolution inspects. */
const DIALECT_SNIFF_BYTES = 4096;

/** Dialect facts for a shell file, mirroring upstream `analyzeFile`'s shape. */
export interface ShellFileDialect {
	/** The parsed shebang interpreter name, or null. */
	shebang: string | null;
	/** The parsed `shellcheck shell=` directive value, or null. */
	directive: string | null;
	/** The resolved dialect name (defaults to bash, as upstream does). */
	dialect: string;
}

/** A shebang's program: its interpreter NAME and the word after it (`busybox`, `sh`). */
export interface ShebangInterpreter {
	readonly name: string;
	readonly firstArg: string | undefined;
}

function parseShebang(content: string): ShebangInterpreter | null {
	const match = SHEBANG_REGEXP.exec(content);
	if (!match || !match[1]) return null;
	const interpreter = SHEBANG_INTERPRETER_REGEXP.exec(match[1].trim());
	if (!interpreter || !interpreter[1]) return null;
	return { name: interpreter[1].trim(), firstArg: interpreter[2] };
}

/** How many leading bytes a shebang-only read inspects (one line suffices). */
const SHEBANG_SNIFF_BYTES = 256;

/**
 * The interpreter NAME a file's shebang names (`python3`, `node`, `zsh`) and
 * the word after it, or null when the file has none, cannot be read, or is
 * not a regular file. The same pinned parser dialect resolution uses, exported
 * so a seam classifying any interpreted file (`clients/language-key.ts`)
 * shares it rather than re-deriving it. Reads at most {@link SHEBANG_SNIFF_BYTES}.
 */
export function readShebangInterpreter(
	filePath: string,
): ShebangInterpreter | null {
	// Through the safe head read: a FIFO or device named like a script never
	// blocks the process (#195 review).
	const head = readRegularFileHead(filePath, SHEBANG_SNIFF_BYTES);
	if (head === null) return null;
	// Only the first line can be a shebang.
	return parseShebang(completeTokens(head));
}

function parseShellDirective(content: string): string | null {
	for (const line of content.split("\n")) {
		const match = SHELLCHECK_SHELL_OR_EMPTY_REGEXP.exec(line);
		// A code line closes the eligible region (upstream's rule).
		if (match === null) break;
		if (match[1]) return match[1].trim();
	}
	return null;
}

/** The head of a file: its decoded first bytes, and whether the budget filled. */
export interface RegularFileHead {
	readonly text: string;
	/** True when the read filled its budget, so the file may run on past `text`. */
	readonly filled: boolean;
}

/**
 * The first `bytes` of a REGULAR file, or null for anything else (missing,
 * unreadable, a directory, a FIFO, a device). The open is non-blocking, so a
 * named pipe with no writer returns at once instead of hanging the process
 * in `openSync`, and the `fstat` check refuses it before any read.
 */
export function readRegularFileHead(
	filePath: string,
	bytes: number,
): RegularFileHead | null {
	let fd: number;
	try {
		fd = fs.openSync(
			filePath,
			fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
		);
	} catch {
		// none: a path that cannot be opened has no head to read.
		return null;
	}
	try {
		if (!fs.fstatSync(fd).isFile()) return null;
		const head = Buffer.alloc(bytes);
		const bytesRead = fs.readSync(fd, head, 0, bytes, 0);
		return {
			text: head.subarray(0, bytesRead).toString("utf8"),
			filled: bytesRead === bytes,
		};
	} catch {
		// none: a read that fails has no head to give.
		return null;
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The head's text without its cut-off last token. A read that filled its
 * budget may stop inside a token, and a prefix can name another program
 * (`/node` of `/node-unknown`), so the partial token after the last line break
 * and space is dropped. Every complete token stays, arguments included.
 */
function completeTokens(head: RegularFileHead): string {
	if (!head.filled) return head.text;
	const lineStart = head.text.lastIndexOf("\n") + 1;
	const line = head.text.slice(lineStart);
	return (
		head.text.slice(0, lineStart) + line.slice(0, line.lastIndexOf(" ") + 1)
	);
}

/**
 * Resolve a shell file's dialect: `shellcheck shell=` directive, then
 * shebang, then a file extension that carries one (upstream's `parseUri`
 * maps only `.zsh` to a name), defaulting to bash. Resolved against the
 * file's CURRENT bytes; an unreadable file fails open with the bash default
 * (pre-fix behavior — shape 48: the named harm of skipping would be silent
 * coverage loss, so we lint and let the spawn disclose).
 */
export function resolveShellFileDialect(filePath: string): ShellFileDialect {
	const head = readRegularFileHead(filePath, DIALECT_SNIFF_BYTES);
	// Unreadable (or not a regular file): best-effort sniffing retains the bash
	// default instead of dropping coverage.
	if (head === null) return { shebang: null, directive: null, dialect: "bash" };
	const content = completeTokens(head);
	const directive = parseShellDirective(content);
	const shebang = parseShebang(content)?.name ?? null;
	// Selection lower-cases the extension (`selectionReason`), so the
	// extension arm matches case-insensitively too — a `.ZSH` file must not
	// slip through to the bash fallback.
	const parsed =
		directive ??
		shebang ??
		(path.extname(filePath).toLowerCase() === ".zsh" ? "zsh" : null);
	return {
		shebang,
		directive,
		dialect: parsed ?? "bash",
	};
}
