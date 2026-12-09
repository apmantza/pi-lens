/**
 * Synchronous locked read-modify-write commit seam for behavior-gating JSON
 * stores shared by multiple pi-lens processes.
 *
 * The authoritative read happens only after the bounded PID lock is held; the
 * caller merges only its delta, publication is a throwing atomic replacement,
 * and success telemetry runs only after publication succeeds.
 *
 * The synchronous commit refuses to publish over a store it cannot read as
 * itself (#5983): ENOENT is an absent store, every other read error and every
 * throw from `deserialize` is a {@link DurableStoreUnreadableError}, recorded
 * once per store per session, with the file left untouched. Lookup readers
 * take the same classification through {@link readDurableStore}. The async
 * commit keeps its raw read errors and its stores' own recover-as-empty
 * deserializers (`recent-touches`, the probe cache, the refresh stamp: derived
 * or cadence state, not a gate).
 *
 * Short synchronous commits use a file lock. Awaited commits use the shared
 * quarantine directory lock, preserving bounded contention and stale-owner
 * recovery without allowing a late release to delete a replacement owner.
 */

import * as fs from "node:fs";
import fsp from "node:fs/promises";
import { writeFileAtomic, writeFileAtomicAsync } from "./atomic-write.js";
import {
	acquireBoundedPidFileLock,
	acquireQuarantinePidFileLock,
} from "./bounded-pid-file-lock.js";
import { recordDegradationOnce } from "./degradation-ledger.js";

// Shared fields WITHOUT the post-write callback: the sync and async commit
// variants declare their own callback signatures (void vs void|Promise<void>)
// so neither widens the other's contract (sonar S6544 — a Promise-returning
// callback behind a void-typed field is an unawaited-work hazard at the type
// level; the async variant awaits its callback inside the lock).
interface DurableStoreCommitCore<T> {
	path: string;
	deserialize: (contents: string | undefined) => T;
	merge: (current: T) => T;
	serialize: (value: T) => string | Uint8Array;
	waitMs: number;
	retryMs: number;
	timeoutMessage: string;
}

interface DurableStoreCommitBase<T> extends DurableStoreCommitCore<T> {
	afterWriteLocked?: (value: T) => void;
}

interface AsyncDurableStoreCommitBase<T> extends DurableStoreCommitCore<T> {
	staleMs: number;
	afterWriteLocked?: (value: T) => void | Promise<void>;
}

/**
 * Why a gate store could not be read as itself (#5983): `unreadable` is any
 * read error but ENOENT (EACCES, EISDIR, ...), `unparseable` is content the
 * store's `deserialize` refused (a trailing comma, a truncated write, the
 * wrong shape).
 */
export type DurableStoreFault = "unreadable" | "unparseable";

/**
 * The store could not be read as itself, so the sync commit refused to publish
 * over it. The file was not touched. Absent (ENOENT) and blank are NOT this:
 * they hold nothing a publish could destroy.
 */
export class DurableStoreUnreadableError extends Error {
	readonly storePath: string;
	readonly fault: DurableStoreFault;
	constructor(storePath: string, fault: DurableStoreFault, cause: unknown) {
		const what =
			fault === "unparseable" ? "not valid store content" : "unreadable";
		super(
			`${storePath} is ${what} (${faultDetail(cause)}). It was left unchanged, and the marks in it are not applied while it stays this way. Repair it (fix the JSON or its permissions) or move it aside to start a fresh store.`,
			{ cause },
		);
		this.name = "DurableStoreUnreadableError";
		this.storePath = storePath;
		this.fault = fault;
	}
}

function faultDetail(cause: unknown): string {
	const code = (cause as NodeJS.ErrnoException | undefined)?.code;
	if (typeof code === "string") return code;
	return cause instanceof Error ? cause.name : "error";
}

/**
 * One ledger row per store per session, whichever operation meets the fault
 * first and however often a hot-path reader or a retried mark meets it again
 * (the ledger's once-key is the kind plus the store path).
 */
export function recordDurableStoreFault(
	storePath: string,
	fault: DurableStoreFault,
	cause: unknown,
	operation: "read" | "commit",
): void {
	recordDegradationOnce({
		kind: "durable-store-unreadable",
		subject: storePath,
		reason: `${operation} ${fault} (${faultDetail(cause)}): marks in this store are not applied, and a commit refuses to overwrite it`,
		metadata: { fault, operation },
	});
}

/**
 * The store's content for a locked commit or a lookup: `deserialize(undefined)`
 * for an absent file, `deserialize(text)` otherwise. Every other read error
 * (the distinction `readLockedAsync` below already makes) and every throw from
 * `deserialize` is a {@link DurableStoreUnreadableError}, recorded once. A
 * `deserialize` that must refuse content throws; one that recovers by design
 * returns.
 */
function loadStoreSync<T>(
	storePath: string,
	deserialize: (contents: string | undefined) => T,
	operation: "read" | "commit",
): T {
	let contents: string | undefined;
	try {
		contents = fs.readFileSync(storePath, "utf8");
	} catch (err) {
		// none: ENOENT is an absent store, which holds nothing a publish could
		// destroy; every other read error records and throws just below.
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			recordDurableStoreFault(storePath, "unreadable", err, operation);
			throw new DurableStoreUnreadableError(storePath, "unreadable", err);
		}
	}
	try {
		return deserialize(contents);
	} catch (err) {
		recordDurableStoreFault(storePath, "unparseable", err, operation);
		throw new DurableStoreUnreadableError(storePath, "unparseable", err);
	}
}

/**
 * Lookup read of a gate store: the value, or the store's own empty value
 * (`deserialize(undefined)`) when the file cannot be read as itself, with the
 * fault recorded once. Nothing is invented from a broken file, so no mark it
 * held applies and the findings it would have hidden are shown; the same
 * classification makes a commit refuse instead of publishing over it. A caller
 * that caches the empty value passes `onFault` to keep the fault with it.
 */
export function readDurableStore<T>(
	storePath: string,
	deserialize: (contents: string | undefined) => T,
	onFault?: (fault: DurableStoreUnreadableError) => void,
): T {
	try {
		return loadStoreSync(storePath, deserialize, "read");
	} catch (err) {
		// none: `loadStoreSync` recorded this fault before it threw.
		if (err instanceof DurableStoreUnreadableError) {
			onFault?.(err);
			return deserialize(undefined);
		}
		throw err;
	}
}

/**
 * `deserialize` for a JSON-object gate store: absent or blank content is the
 * empty store (a zero-byte file holds nothing a publish could destroy); any
 * other content must parse to a plain object whose `recordFields`, when
 * present, are plain objects too. Anything else throws, so a trailing comma, a
 * truncated write or a wrong-typed file is refused rather than read as empty.
 */
export function parseJsonObjectStore<T extends object>(
	contents: string | undefined,
	recordFields: readonly string[],
): T {
	if (contents === undefined || contents.trim() === "") return {} as T;
	const parsed: unknown = JSON.parse(contents);
	if (!isPlainObject(parsed)) {
		throw new TypeError("store root is not an object");
	}
	for (const field of recordFields) {
		if (parsed[field] !== undefined && !isPlainObject(parsed[field])) {
			throw new TypeError(`store field ${field} is not an object`);
		}
	}
	return parsed as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function commitDurableStore<T>(
	options: DurableStoreCommitBase<T> & { onContention?: "throw" },
): T;
export function commitDurableStore<T>(
	options: DurableStoreCommitBase<T> & {
		onContention: "skip-log";
		logContention: () => void;
	},
): T | undefined;
export function commitDurableStore<T>(
	options: DurableStoreCommitBase<T> &
		(
			| { onContention?: "throw" }
			| { onContention: "skip-log"; logContention: () => void }
		),
): T | undefined {
	const release =
		options.onContention === "skip-log"
			? acquireBoundedPidFileLock(`${options.path}.lock`, {
					waitMs: options.waitMs,
					retryMs: options.retryMs,
					timeoutMessage: options.timeoutMessage,
					onContention: "skip-log",
					logContention: options.logContention,
				})
			: acquireBoundedPidFileLock(`${options.path}.lock`, {
					waitMs: options.waitMs,
					retryMs: options.retryMs,
					timeoutMessage: options.timeoutMessage,
					onContention: "throw",
				});
	if (!release) return undefined;
	let committed: T;
	try {
		const current = loadStoreSync(options.path, options.deserialize, "commit");
		committed = options.merge(current);
		writeFileAtomic(options.path, options.serialize(committed), {
			bestEffort: false,
		});
		options.afterWriteLocked?.(committed);
	} finally {
		release();
	}
	return committed;
}

async function readLockedAsync(path: string): Promise<string | undefined> {
	try {
		return await fsp.readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function commitDurableStoreAsync<T>(
	options: AsyncDurableStoreCommitBase<T> & { onContention?: "throw" },
): Promise<T>;
export async function commitDurableStoreAsync<T>(
	options: AsyncDurableStoreCommitBase<T> & {
		onContention: "skip-log";
		logContention: () => void;
	},
): Promise<T | undefined>;
export async function commitDurableStoreAsync<T>(
	options: AsyncDurableStoreCommitBase<T> &
		(
			| { onContention?: "throw" }
			| { onContention: "skip-log"; logContention: () => void }
		),
): Promise<T | undefined> {
	const release =
		options.onContention === "skip-log"
			? await acquireQuarantinePidFileLock(`${options.path}.lock`, {
					waitMs: options.waitMs,
					retryMs: options.retryMs,
					staleMs: options.staleMs,
					timeoutMessage: options.timeoutMessage,
					onContention: "skip-log",
					logContention: options.logContention,
				})
			: await acquireQuarantinePidFileLock(`${options.path}.lock`, {
					waitMs: options.waitMs,
					retryMs: options.retryMs,
					staleMs: options.staleMs,
					timeoutMessage: options.timeoutMessage,
					onContention: "throw",
				});
	if (!release) return undefined;
	try {
		const current = options.deserialize(await readLockedAsync(options.path));
		const committed = options.merge(current);
		await writeFileAtomicAsync(options.path, options.serialize(committed), {
			bestEffort: false,
		});
		await options.afterWriteLocked?.(committed);
		return committed;
	} finally {
		await release();
	}
}
