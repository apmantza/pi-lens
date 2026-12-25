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
 *   already had for a wrong-version/wrong-shape cache. It stays the read for a
 *   derived cache, which a miss only rebuilds.
 * - {@link readOwnJson}: a file pi-lens writes itself whose loss is not a
 *   rebuild (a store of marks, a gate record) (#1741). Same `validate`
 *   contract, but it answers with a kind (`missing`, `unreadable`,
 *   `unparseable`, `wrong-shape`) and records each fault once per file per
 *   session, so the caller can refuse to publish over a file it could not read.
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
import {
	type BoundedFileRead,
	readBoundedFile,
	readBoundedFileAsync,
} from "./bounded-file-read.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { errorClassName } from "./error-class.js";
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
type JsonTextRead<R> =
	| {
			readonly read: Extract<R, { readonly kind: "ok" }>;
			readonly sourceText: string;
	  }
	| {
			readonly read: Exclude<R, { readonly kind: "ok" }>;
			readonly sourceText?: undefined;
	  };

function parseProjectJsonBytesWithText<T>(
	bytes: Buffer,
	file: string,
	parse: (text: string) => T,
): JsonTextRead<ProjectJsonParsed<T>> {
	let text: string | undefined;
	try {
		text = decodeJsonText(bytes, file);
		return { read: { kind: "ok", value: parse(text) }, sourceText: text };
	} catch (error) {
		// none: the failure is the returned kind; the caller decides what a
		// refused encoding or a parse error means for its file.
		if (error instanceof ProjectJsonEncodingError) {
			return {
				read: {
					kind: "unreadable-encoding",
					encoding: error.encoding,
					error,
				},
			};
		}
		return {
			read:
				text === undefined
					? { kind: "error", error }
					: { kind: "error", error, sourceText: text },
		};
	}
}

export function parseProjectJsonBytes<T = unknown>(
	bytes: Buffer,
	file: string,
	parse: (text: string) => T = (text) => JSON.parse(text) as T,
): ProjectJsonParsed<T> {
	return parseProjectJsonBytesWithText(bytes, file, parse).read;
}

function parseBoundedRead<T>(
	read: BoundedFileRead,
	file: string,
	parse?: (text: string) => T,
): ProjectJsonRead<T> {
	if (read.kind === "ok") return parseProjectJsonBytes(read.bytes, file, parse);
	if (read.kind === "missing") return { kind: "missing" };
	return { kind: "error", error: read.error };
}

/**
 * Read and parse one user-owned JSON file. See {@link parseProjectJsonBytes}.
 * The read is bounded (`clients/bounded-file-read.ts`): a file that is not
 * regular, too large or unreadable is `error` with no `sourceText`, and that
 * module records it.
 */
export function readProjectJson<T = unknown>(
	file: string,
	parse?: (text: string) => T,
): ProjectJsonRead<T> {
	return parseBoundedRead(readBoundedFile(file), file, parse);
}

/** Async sibling of {@link readProjectJson}. */
export async function readProjectJsonAsync<T = unknown>(
	file: string,
	parse?: (text: string) => T,
): Promise<ProjectJsonRead<T>> {
	return parseBoundedRead(await readBoundedFileAsync(file), file, parse);
}

/**
 * Why a file pi-lens writes itself could not be read as itself (#1741):
 * `unreadable` is a read error other than a missing file (EACCES, a directory
 * in its place) or UTF-16 text, `unparseable` is text that is not JSON (a
 * truncated write, a trailing comma), `wrong-shape` is JSON the caller's
 * `validate` refused.
 */
export type OwnJsonFault = "unreadable" | "unparseable" | "wrong-shape";

/**
 * What reading a file pi-lens writes itself answered. `ok` and `missing` are
 * {@link ProjectJsonRead}'s; a file with no content (zero bytes, or blank) is
 * `missing` too, since it holds no record a reader could lose.
 */
export type OwnJsonRead<T> =
	| Extract<ProjectJsonRead<T>, { kind: "ok" | "missing" }>
	| { readonly kind: OwnJsonFault; readonly cause: unknown };

/**
 * A locked commit's own-store read: the `ok` answer also carries the decoded
 * text it was parsed from, so a skip can re-run the same parse and validate
 * for a fresh copy of the locked value without a deep clone.
 */
export type OwnJsonUnrecordedRead<T> =
	| {
			readonly kind: "ok";
			readonly value: T;
			readonly sourceText: string;
	  }
	| Extract<ProjectJsonRead<T>, { kind: "missing" }>
	| { readonly kind: OwnJsonFault; readonly cause: unknown };

/** What the caller did about an own-store fault, carried in the row metadata. */
export type OwnJsonFaultOutcome =
	| "refused"
	| "repair-not-published"
	| "repaired";

/**
 * Record one `own-store-unreadable` row for `file` per session (the ledger's
 * once-key is the kind plus the subject). A refusal keeps the file path as its
 * subject; a recovery outcome names `<file>:<outcome>` so a later repair is
 * recorded once beside the earlier refusal or repair-not-published row rather
 * than being swallowed by its once-key. `consequence` says what the caller does
 * with the fault, so the row tells a reader what stopped working. Exported for
 * a caller that serves a cached fault without reading the file again.
 */
export function recordOwnJsonFault(
	file: string,
	fault: OwnJsonFault,
	cause: unknown,
	consequence: string,
	outcome?: OwnJsonFaultOutcome,
): void {
	recordDegradationOnce({
		kind: "own-store-unreadable",
		subject: outcome && outcome !== "refused" ? `${file}:${outcome}` : file,
		reason: `${fault} (${faultDetail(cause)}): ${consequence}`,
		metadata: outcome ? { fault, outcome } : { fault },
	});
}

/** The errno code, the refused encoding, or the error's name. */
export function faultDetail(cause: unknown): string {
	const code = (cause as NodeJS.ErrnoException | undefined)?.code;
	if (typeof code === "string") return code;
	if (cause instanceof ProjectJsonEncodingError) return cause.encoding;
	return errorClassName(cause);
}

/**
 * Read one file pi-lens writes itself, through the same read and decode as
 * {@link readProjectJson} (a BOM is dropped, UTF-16 refused), and answer with
 * a kind. `validate` checks the parsed value: returning `undefined` or
 * throwing is `wrong-shape`. Every kind but `ok` and `missing` records one
 * {@link recordOwnJsonFault} row per file per session, with `consequence` as
 * its reason's tail.
 */
export function readOwnJson<T>(
	file: string,
	validate: (parsed: unknown) => T | undefined,
	consequence: string,
): OwnJsonRead<T> {
	const read = readOwnJsonUnrecorded(file, validate);
	if (read.kind !== "ok" && read.kind !== "missing") {
		recordOwnJsonFault(file, read.kind, read.cause, consequence);
	}
	return read;
}

/**
 * Classify one own-store read without recording a row, for a locked commit
 * that records the outcome it actually reaches (refused, repair-not-published,
 * or repaired) once after the commit decides.
 */
export function readOwnJsonUnrecorded<T>(
	file: string,
	validate: (parsed: unknown) => T | undefined,
): OwnJsonUnrecordedRead<T> {
	return classifyOwnJson(readOwnJsonFile<T>(file), validate);
}

/** Whole and unlimited: refusing a store for its size would lose its records. */
function readOwnJsonFile<T>(file: string): JsonTextRead<ProjectJsonRead<T>> {
	let bytes: Buffer;
	try {
		bytes = fs.readFileSync(file);
	} catch (error) {
		// none: the read failure is the returned kind (`missing` or `error`).
		const code = (error as NodeJS.ErrnoException | null)?.code;
		return {
			read:
				code === "ENOENT" || code === "ENOTDIR"
					? { kind: "missing" }
					: { kind: "error", error },
		};
	}
	return parseProjectJsonBytesWithText(
		bytes,
		file,
		(text) => JSON.parse(text) as T,
	);
}

function classifyOwnJson<T>(
	read: JsonTextRead<ProjectJsonRead<T>>,
	validate: (parsed: unknown) => T | undefined,
): OwnJsonUnrecordedRead<T> {
	if (read.sourceText !== undefined) {
		try {
			const value = validate(read.read.value);
			return value === undefined
				? {
						kind: "wrong-shape",
						cause: new TypeError("the value does not have the expected shape"),
					}
				: { kind: "ok", value, sourceText: read.sourceText };
		} catch (refusal) {
			// none: a throwing `validate` is the `wrong-shape` kind returned here.
			return { kind: "wrong-shape", cause: refusal };
		}
	}
	switch (read.read.kind) {
		case "missing":
			return read.read;
		case "unreadable-encoding":
			return { kind: "unreadable", cause: read.read.error };
		case "error":
			if (read.read.sourceText === undefined) {
				return { kind: "unreadable", cause: read.read.error };
			}
			return read.read.sourceText.trim() === ""
				? { kind: "missing" }
				: { kind: "unparseable", cause: read.read.error };
	}
}

/**
 * Re-run the own-store parse and validate over decoded text a locked `ok`
 * read answered, returning a fresh value. The commit passes text and validate
 * that already succeeded together under the lock.
 */
export function parseOwnJsonText<T>(
	sourceText: string,
	validate: (parsed: unknown) => T | undefined,
): T {
	const value = validate(JSON.parse(sourceText) as unknown);
	if (value === undefined) {
		throw new TypeError("the value does not have the expected shape");
	}
	return value;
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
