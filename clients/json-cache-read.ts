/**
 * The one place JSON file text becomes a value (#676, #5980).
 *
 * Two families read through here, and nothing else in `clients/`, `tools/`,
 * `mcp/` or `index.ts` parses the text of a file it read (the kernel
 * registry's `project-json-read` row, `tests/support/kernel-registry.ts`):
 *
 * - {@link readJsonCache} and {@link readJsonCacheAsync}: pi-lens's own cache
 *   and state files (#676). At least 7 sites hand-duplicated
 *   `JSON.parse(fs.readFileSync(path, "utf-8"))` → structural/version guard →
 *   the parsed value, or `undefined`/`null` on ANY throw (missing file,
 *   unreadable, corrupt JSON, or a `validate` callback itself throwing). This
 *   module owns only the read/parse/try-catch mechanics; every call site's own
 *   "is this actually a valid, current-version cache?" logic stays put, as the
 *   `validate` callback. `validate` returning `undefined` means "treat this
 *   like a parse failure": the same fail-open posture every existing site
 *   already had for a wrong-version/wrong-shape cache.
 * - {@link readProjectJson}, {@link readProjectJsonAsync} and
 *   {@link parseProjectJsonBytes}: a JSON file the USER owns (`tsconfig.json`,
 *   `package.json`, `.pi-lens.json`). It answers with a kind, not a
 *   fail-open `undefined`, because "missing", "unreadable" and "does not
 *   parse" decide different verdicts at the callers (#5980).
 *
 * Both decode the bytes first. A leading UTF-8 BOM is dropped (Visual Studio
 * and Windows PowerShell 5.1 write one, tsc and npm accept it, `JSON.parse`
 * throws on it), and UTF-16 text is refused as its own state with one
 * `project-json-unreadable-encoding` record per file: read as UTF-8 it is NUL
 * interleaved garbage, which every caller would otherwise report as "invalid
 * JSON" or, behind a bare catch, as an absent file.
 */

import * as fs from "node:fs";
import { promises as fsPromises } from "node:fs";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { stripBom } from "./host-edit-normalize.js";

/** The UTF-16 byte order `pi-lens` recognised in a file it refuses to read. */
export type JsonUnreadableEncoding = "UTF-16LE" | "UTF-16BE";

/**
 * Thrown by the decode step for UTF-16 text. A named class, so a caller that
 * holds a thrown error (not a {@link ProjectJsonRead}) can still tell the
 * encoding refusal from a syntax error.
 */
export class ProjectJsonEncodingError extends Error {
	readonly encoding: JsonUnreadableEncoding;
	constructor(encoding: JsonUnreadableEncoding) {
		super(
			`the file is encoded as ${encoding}, not UTF-8; pi-lens reads UTF-8 JSON only, so it was not read. Re-save it as UTF-8`,
		);
		this.name = "ProjectJsonEncodingError";
		this.encoding = encoding;
	}
}

/**
 * The UTF-16 byte order of `bytes`, or `undefined` for anything else. A BOM
 * names it; without one, JSON text opens with an ASCII character (RFC 8259
 * section 8.1), so a NUL right beside the first byte can only be UTF-16.
 */
function utf16Encoding(bytes: Uint8Array): JsonUnreadableEncoding | undefined {
	const first = bytes[0];
	const second = bytes[1];
	if (first === undefined || second === undefined) return undefined;
	if (first === 0xff && second === 0xfe) return "UTF-16LE";
	if (first === 0xfe && second === 0xff) return "UTF-16BE";
	if (first !== 0 && second === 0) return "UTF-16LE";
	if (first === 0 && second !== 0) return "UTF-16BE";
	return undefined;
}

/**
 * The text of a JSON file: UTF-8 with a leading BOM dropped. Throws
 * {@link ProjectJsonEncodingError} for UTF-16, after recording it once for
 * `file` this session.
 */
function decodeJsonText(bytes: Buffer, file: string): string {
	const encoding = utf16Encoding(bytes);
	if (encoding !== undefined) {
		const error = new ProjectJsonEncodingError(encoding);
		recordDegradationOnce({
			kind: "project-json-unreadable-encoding",
			subject: file,
			reason: error.message,
			metadata: { encoding },
		});
		throw error;
	}
	return stripBom(bytes.toString("utf8")).text;
}

/**
 * What reading a user-owned JSON file answered. `missing` is the file not being
 * there (ENOENT, or a path under a file); `unreadable-encoding` is UTF-16;
 * `error` is everything else (a read failure, or text that does not parse, in
 * which case `sourceText` is the decoded text the parser saw).
 */
export type ProjectJsonRead<T = unknown> =
	| ProjectJsonParsed<T>
	| { readonly kind: "missing" };

/** What parsing bytes already in hand answered: everything but `missing`. */
export type ProjectJsonParsed<T = unknown> =
	| { readonly kind: "ok"; readonly value: T }
	| {
			readonly kind: "unreadable-encoding";
			readonly encoding: JsonUnreadableEncoding;
			readonly error: ProjectJsonEncodingError;
	  }
	| {
			readonly kind: "error";
			readonly error: unknown;
			readonly sourceText?: string;
	  };

/**
 * Decode and parse the bytes of the JSON file `file`. `parse` is the caller's
 * grammar over the decoded text: the default is strict JSON, and `tsconfig.json`
 * passes its JSONC reader, so comments and trailing commas stay each caller's
 * own rule while the BOM and UTF-16 rules stay here.
 */
export function parseProjectJsonBytes<T = unknown>(
	bytes: Buffer,
	file: string,
	parse: (text: string) => T = (text) => JSON.parse(text) as T,
): ProjectJsonParsed<T> {
	let text: string | undefined;
	try {
		text = decodeJsonText(bytes, file);
		return { kind: "ok", value: parse(text) };
	} catch (error) {
		// none: the failure is the returned kind; the caller decides what a
		// refused encoding or a parse error means for its file.
		if (error instanceof ProjectJsonEncodingError) {
			return {
				kind: "unreadable-encoding",
				encoding: error.encoding,
				error,
			};
		}
		return text === undefined
			? { kind: "error", error }
			: { kind: "error", error, sourceText: text };
	}
}

function isMissingFile(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

function failedRead<T>(error: unknown): ProjectJsonRead<T> {
	return isMissingFile(error) ? { kind: "missing" } : { kind: "error", error };
}

/** Read and parse one user-owned JSON file. See {@link parseProjectJsonBytes}. */
export function readProjectJson<T = unknown>(
	file: string,
	parse?: (text: string) => T,
): ProjectJsonRead<T> {
	let bytes: Buffer;
	try {
		bytes = fs.readFileSync(file);
	} catch (error) {
		// none: the read failure is the returned kind (`missing` or `error`).
		return failedRead(error);
	}
	return parseProjectJsonBytes(bytes, file, parse);
}

/** Async sibling of {@link readProjectJson}. */
export async function readProjectJsonAsync<T = unknown>(
	file: string,
	parse?: (text: string) => T,
): Promise<ProjectJsonRead<T>> {
	let bytes: Buffer;
	try {
		bytes = await fsPromises.readFile(file);
	} catch (error) {
		// none: the read failure is the returned kind (`missing` or `error`).
		return failedRead(error);
	}
	return parseProjectJsonBytes(bytes, file, parse);
}

/**
 * Synchronous read: `JSON.parse(fs.readFileSync(path, "utf-8"))`, run through
 * `validate`, with any failure (missing file, unreadable, corrupt JSON,
 * `validate` throwing) swallowed to `undefined`.
 *
 * `onError`, when provided, is invoked with the caught error BEFORE
 * `undefined` is returned — for sites that log a read failure today (e.g.
 * `CacheManager`'s verbose `this.log(...)`) rather than silently swallowing
 * it. `onError` itself is never allowed to throw the failure back out.
 */
export function readJsonCache<T>(
	file: string,
	validate: (parsed: unknown) => T | undefined,
	onError?: (err: unknown) => void,
): T | undefined {
	try {
		const parsed = JSON.parse(
			decodeJsonText(fs.readFileSync(file), file),
		) as unknown;
		return validate(parsed);
	} catch (err) {
		try {
			onError?.(err);
		} catch {
			/* onError must never mask the original fail-open behavior */
		}
		return undefined;
	}
}

/**
 * Async sibling of {@link readJsonCache}, for call sites already on the
 * `fs.promises` API (e.g. `session-state-store.ts`). Same fail-open contract.
 */
export async function readJsonCacheAsync<T>(
	file: string,
	validate: (parsed: unknown) => T | undefined,
	onError?: (err: unknown) => void,
): Promise<T | undefined> {
	try {
		const raw = decodeJsonText(await fsPromises.readFile(file), file);
		const parsed = JSON.parse(raw) as unknown;
		return validate(parsed);
	} catch (err) {
		try {
			onError?.(err);
		} catch {
			/* onError must never mask the original fail-open behavior */
		}
		return undefined;
	}
}
