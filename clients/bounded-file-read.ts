/**
 * The one place a project file is opened with a limit (#6585).
 *
 * A path in a project can name anything: a link to a device, a named pipe, a
 * file far larger than its reader expects. `fs.readFileSync` reads until the
 * file ends or memory does, and blocks on a pipe with no writer. Every read
 * here opens without blocking, asks the OPEN descriptor whether it is a
 * regular file, and never holds more than the limit plus one byte, so the
 * answer does not depend on a size or type read earlier from the path. A link
 * to a regular file reads like the file.
 *
 * A refused read is its own answer, never an empty or absent file, and leaves
 * one `project-file-unreadable` record per file per session unless the caller
 * reports the failure itself (`ownRecord`).
 *
 * Files pi-lens writes itself are not read here: refusing a large store of
 * marks would lose them (`clients/json-cache-read.ts`, `readOwnJson`).
 */

import * as fs from "node:fs";
import { promises as fsPromises } from "node:fs";
import { recordDegradationOnce } from "./degradation-ledger.js";

/**
 * The limit for a manifest, a tsconfig, an ignore file or a source file read at
 * session start (8 MiB). The largest cost behind it is the JSONC reader, which
 * takes about 1 s and 440 MiB on 8 MiB of text and 1.2 GiB on 16 MiB.
 */
export const PROJECT_FILE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The limit for a TypeScript build cache (64 MiB): it lists every file and
 * diagnostic of a program, so a large repository's runs to many MiB. Past it
 * the cache is left in place and not checked for deleted roots.
 */
export const TSBUILDINFO_MAX_BYTES = 64 * 1024 * 1024;

/** Why a path that exists was not read. */
export type FileReadRefusal = "too-large" | "not-regular" | "unreadable";

/** What a bounded read answered. `text` is the UTF-8 text, or `undefined` for every kind but `ok`. */
export type BoundedFileRead =
	| { readonly kind: "ok"; readonly bytes: Buffer; readonly text: string }
	| {
			/** `missing` is ENOENT, or a path under a file (ENOTDIR). */
			readonly kind: "missing" | FileReadRefusal;
			readonly error: unknown;
			readonly text?: undefined;
	  };

export interface BoundedReadOptions {
	/** Defaults to {@link PROJECT_FILE_MAX_BYTES}. */
	readonly maxBytes?: number;
	/** The caller reports a refusal in its own record, so none is left here. */
	readonly ownRecord?: boolean;
}

class FileReadRefusedError extends Error {
	readonly refusal: "too-large" | "not-regular";
	constructor(refusal: "too-large" | "not-regular", message: string) {
		super(message);
		this.name = "FileReadRefusedError";
		this.refusal = refusal;
	}
}

// `O_NONBLOCK` does not exist on Windows, which has no FIFO in the file tree.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

/** The bytes read so far; throws on what the read must refuse. */
class BoundedBytes {
	private readonly maxBytes: number;
	buffer: Buffer;
	total = 0;

	constructor(stat: fs.Stats, maxBytes: number) {
		if (!stat.isFile()) {
			throw new FileReadRefusedError("not-regular", "not a regular file");
		}
		this.maxBytes = maxBytes;
		this.refuseOver(stat.size);
		// One byte past the reported size, so an unchanged file ends inside it.
		this.buffer = Buffer.allocUnsafe(stat.size + 1);
	}

	/** Count one read. False at the end of the file. */
	take(bytesRead: number): boolean {
		if (bytesRead === 0) return false;
		this.total += bytesRead;
		this.refuseOver(this.total);
		// The file holds more than `fstat` reported: it grew, or it is a kernel
		// file that reports 0.
		if (this.total === this.buffer.length) {
			const larger = Buffer.allocUnsafe(
				Math.min(Math.max(this.total * 2, 4096), this.maxBytes + 1),
			);
			this.buffer.copy(larger, 0, 0, this.total);
			this.buffer = larger;
		}
		return true;
	}

	private refuseOver(size: number): void {
		if (size <= this.maxBytes) return;
		throw new FileReadRefusedError(
			"too-large",
			`file exceeds maximum size of ${this.maxBytes} bytes (${size} bytes)`,
		);
	}
}

function okRead(bytes: BoundedBytes): BoundedFileRead {
	const content = bytes.buffer.subarray(0, bytes.total);
	return {
		kind: "ok",
		bytes: content,
		get text() {
			return content.toString("utf8");
		},
	};
}

function failedRead(
	file: string,
	error: unknown,
	options: BoundedReadOptions,
): BoundedFileRead {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	if (code === "ENOENT" || code === "ENOTDIR") {
		return { kind: "missing", error };
	}
	const kind =
		error instanceof FileReadRefusedError ? error.refusal : "unreadable";
	if (!options.ownRecord) {
		recordDegradationOnce({
			kind: "project-file-unreadable",
			subject: file,
			reason: `${error instanceof Error ? error.message : String(error)}; the file was not read, so nothing in it applies`,
			metadata: { fault: kind },
		});
	}
	return { kind, error };
}

/** Read one whole project file, or say why not. Never throws. */
export function readBoundedFile(
	file: string,
	options: BoundedReadOptions = {},
): BoundedFileRead {
	try {
		const fd = fs.openSync(file, OPEN_FLAGS);
		try {
			const bytes = new BoundedBytes(
				fs.fstatSync(fd),
				options.maxBytes ?? PROJECT_FILE_MAX_BYTES,
			);
			while (
				bytes.take(
					fs.readSync(
						fd,
						bytes.buffer,
						bytes.total,
						bytes.buffer.length - bytes.total,
						null,
					),
				)
			);
			return okRead(bytes);
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		// none: the failure is the returned kind, which `failedRead` records.
		return failedRead(file, error, options);
	}
}

/** {@link readBoundedFile} for a caller that must not hold the event loop. */
export async function readBoundedFileAsync(
	file: string,
	options: BoundedReadOptions = {},
): Promise<BoundedFileRead> {
	try {
		const handle = await fsPromises.open(file, OPEN_FLAGS);
		try {
			const bytes = new BoundedBytes(
				await handle.stat(),
				options.maxBytes ?? PROJECT_FILE_MAX_BYTES,
			);
			let more = true;
			while (more) {
				const { bytesRead } = await handle.read(
					bytes.buffer,
					bytes.total,
					bytes.buffer.length - bytes.total,
					null,
				);
				more = bytes.take(bytesRead);
			}
			return okRead(bytes);
		} finally {
			await handle.close();
		}
	} catch (error) {
		// none: the failure is the returned kind, which `failedRead` records.
		return failedRead(file, error, options);
	}
}

/** The head of a file: its decoded first bytes, and whether the budget filled. */
export interface RegularFileHead {
	readonly text: string;
	/** True when the read filled its budget, so the file may run on past `text`. */
	readonly filled: boolean;
}

/**
 * The first `bytes` of a REGULAR file, or null for anything else (missing,
 * unreadable, a directory, a FIFO, a device). For a caller that wants a prefix
 * of a file of any size, where {@link readBoundedFile} refuses a long one.
 */
export function readRegularFileHead(
	filePath: string,
	bytes: number,
): RegularFileHead | null {
	let fd: number;
	try {
		fd = fs.openSync(filePath, OPEN_FLAGS);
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
