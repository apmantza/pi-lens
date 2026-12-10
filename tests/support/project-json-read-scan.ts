/**
 * The matcher of the `project-json-read` row of the kernel registry
 * (`tests/support/kernel-registry.ts`, #5980, #6001).
 *
 * Question: which production files can hold file text AND parse JSON, so a
 * project file's bytes could reach `JSON.parse` without the reader's BOM and
 * UTF-16 handling (`clients/json-cache-read.ts`)?
 *
 * The scan does not trace a value. A traced scan lists the spellings it
 * understands (`JSON.parse(readFileSync(...))`, then `const raw = ...`, then a
 * helper) and passes the next one (AGENTS.md shape 69). This one decides per
 * FILE, on comment-and-string-blanked source, with two sets:
 *
 * - CAN-READ: the file imports or requires `fs` in any spelling, or names a
 *   function whose identifier holds `read` and `File`, `Text` or `Sync`, or
 *   loads a module through a specifier it cannot see (a computed `require`
 *   or `import(`). Nothing else makes a file CAN-READ.
 * - SINK: `JSON.parse(`, or the identifier `JSON` used any other way than
 *   `JSON.stringify` (an alias, a bracket, a bare `JSON.parse` reference, a
 *   destructure). Every unrecognised use of `JSON` counts.
 *
 * A CAN-READ file with a sink is a hit unless its kernel registry row pins
 * the sink count and gives the reason. A file that is not
 * CAN-READ is admitted: it holds no file text of its own, and a parse of text
 * another module read is that module's read, scanned there.
 *
 * Residual, named as an admitted form that is too broad, not a spelling that
 * is unread: a file that imports no `fs`, names no read function, and parses
 * text handed in by another module's read. Its text is the other module's read.
 */

import { stripSource } from "./sweep-kit.js";

export interface JsonSink {
	/** 1-based line of the `JSON` identifier. */
	readonly line: number;
	/** The trimmed source line, for a legible failure. */
	readonly text: string;
}

export interface FileJsonScan {
	/** The file can hold file text (see the module doc). */
	readonly canRead: boolean;
	/** Why `canRead` is true, for a legible failure. Empty when it is false. */
	readonly readReasons: readonly string[];
	/** Every use of the `JSON` identifier that is not `JSON.stringify`. */
	readonly sinks: readonly JsonSink[];
}

/** A string literal that names `fs`, in any of its four module spellings. */
const FS_SPECIFIER = /["'](?:node:)?fs(?:\/promises)?["']/;
/** `require(` or `import(` whose first argument is not a string literal. */
const COMPUTED_LOAD = /\b(?:require|import)\s*\(\s*(?!["'`\s])/;
/** An identifier naming a read: `readFileSync`, `readWalkedFile`, `readTextIfExists`. */
const READ_NAME = /\b\w*[rR]ead\w*(?:File|Text|Sync)\w*\b/;
/** Every `JSON` identifier; the text after it decides whether it is a sink. */
const JSON_IDENT = /\bJSON\b/g;
/** What follows a `JSON` that is not a sink. */
const STRINGIFY_AFTER = /^\s*(?:\?\.|\.)\s*stringify\b/;

/** Scan one source text. Pure: no file access. */
export function scanFileSource(source: string): FileJsonScan {
	const blanked = stripSource(source, { strings: "blank" });
	// Strings kept: an `fs` specifier is itself a string literal.
	const kept = stripSource(source, { strings: "keep" });

	const readReasons: string[] = [];
	if (FS_SPECIFIER.test(kept)) readReasons.push("imports fs");
	if (COMPUTED_LOAD.test(kept)) {
		readReasons.push("loads a module through a computed specifier");
	}
	const readName = READ_NAME.exec(blanked);
	if (readName) readReasons.push(`names ${readName[0]}`);

	const lines = blanked.split("\n");
	const sinks: JsonSink[] = [];
	for (const match of blanked.matchAll(JSON_IDENT)) {
		const index = match.index ?? 0;
		const after = blanked.slice(index + match[0].length, index + 40);
		if (STRINGIFY_AFTER.test(after)) continue;
		const line = blanked.slice(0, index).split("\n").length;
		sinks.push({ line, text: (lines[line - 1] ?? "").trim() });
	}
	return { canRead: readReasons.length > 0, readReasons, sinks };
}

/** Whether a scan is a hit before any registry row is applied. */
export function isUnadmittedShape(scan: FileJsonScan): boolean {
	return scan.canRead && scan.sinks.length > 0;
}
