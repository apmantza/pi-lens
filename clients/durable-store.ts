/**
 * Synchronous locked read-modify-write commit seam for behavior-gating JSON
 * stores shared by multiple pi-lens processes.
 *
 * The authoritative read happens only after the bounded PID lock is held; the
 * caller merges only its delta, publication is a throwing atomic replacement,
 * and success telemetry runs only after publication succeeds.
 *
 * The synchronous commit refuses to publish over a store it cannot read as
 * itself (#5983). It reads through `readOwnJson` (#1741), the one read of a
 * file pi-lens writes itself: a missing or blank file is the empty store, a
 * BOM is dropped, and every other kind (`unreadable`, `unparseable`,
 * `wrong-shape`) is a {@link DurableStoreUnreadableError}, recorded once per
 * store per session as `own-store-unreadable`, with the file left untouched.
 * Lookup readers take the same classification through
 * {@link readDurableStore}. The async commit keeps its raw read errors and its
 * stores' own recover-as-empty deserializers (`recent-touches`, the probe
 * cache, the refresh stamp: derived or cadence state, not a gate).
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
import {
	faultDetail,
	type OwnJsonFault,
	readOwnJson,
	recordOwnJsonFault,
} from "./json-cache-read.js";

// Shared fields WITHOUT the post-write callback: the sync and async commit
// variants declare their own callback signatures (void vs void|Promise<void>)
// so neither widens the other's contract (sonar S6544 — a Promise-returning
// callback behind a void-typed field is an unawaited-work hazard at the type
// level; the async variant awaits its callback inside the lock).
/** The merge declines the write and leaves the locked file as read. */
export const DURABLE_STORE_SKIP = Symbol("pi-lens.durable-store.skip-write");
/** The merge emptied the family's stored record; the commit removes the file. */
export const DURABLE_STORE_DELETE = Symbol("pi-lens.durable-store.delete");

export type DurableStoreMergeResult<T> =
	| T
	| typeof DURABLE_STORE_SKIP
	| typeof DURABLE_STORE_DELETE;

interface DurableStoreCommitCore<T> {
	path: string;
	merge: (current: T) => DurableStoreMergeResult<T>;
	serialize: (value: T) => string | Uint8Array;
	waitMs: number;
	retryMs: number;
	timeoutMessage: string;
}

/**
 * What a sync gate store is: `validate` admits a parsed value as the store
 * (returning `undefined` or throwing refuses it as `wrong-shape`), `empty` is
 * the store a missing or blank file stands for, and `recoverFaults` names the
 * read faults this family certifies are safe to replace with `empty()` under
 * the lock. One declaration per family.
 */
export interface DurableStoreShape<T> {
	validate: (parsed: unknown) => T | undefined;
	empty: () => T;
	recoverFaults?: readonly OwnJsonFault[];
}

interface DurableStoreCommitBase<T> extends DurableStoreCommitCore<T> {
	shape: DurableStoreShape<T>;
	afterWriteLocked?: (value: T) => void;
}

interface AsyncDurableStoreCommitBase<T> extends DurableStoreCommitCore<T> {
	deserialize: (contents: string | undefined) => T;
	staleMs: number;
	afterWriteLocked?: (value: T) => void | Promise<void>;
}

/**
 * The store could not be read as itself, so the sync commit refused to publish
 * over it. The file was not touched. Missing and blank are NOT this: they hold
 * nothing a publish could destroy.
 */
export class DurableStoreUnreadableError extends Error {
	readonly storePath: string;
	readonly fault: OwnJsonFault;
	constructor(storePath: string, fault: OwnJsonFault, cause: unknown) {
		const what =
			fault === "unreadable" ? "unreadable" : "not valid store content";
		super(
			`${storePath} is ${what} (${faultDetail(cause)}). It was left unchanged, and what it holds is not applied while it stays this way. Repair it (fix the JSON or its permissions) or move it aside to start a fresh store.`,
			{ cause },
		);
		this.name = "DurableStoreUnreadableError";
		this.storePath = storePath;
		this.fault = fault;
	}
}

/** The tail of a gate store's `own-store-unreadable` row. */
const STORE_FAULT_CONSEQUENCE =
	"what this store holds is not applied, and a commit refuses to overwrite it";

/**
 * Record a gate store's fault the way {@link readDurableStore} does, for a
 * caller that serves a cached fault or met it in a stat: one row per store per
 * session.
 */
export function recordDurableStoreFault(
	storePath: string,
	fault: OwnJsonFault,
	cause: unknown,
): void {
	recordOwnJsonFault(storePath, fault, cause, STORE_FAULT_CONSEQUENCE);
}

/**
 * The store's content for a locked commit or a lookup: the validated value, or
 * `shape.empty()` for a missing or blank file. Every other kind is a
 * {@link DurableStoreUnreadableError}, recorded once by `readOwnJson`.
 */
function loadStoreSync<T>(storePath: string, shape: DurableStoreShape<T>): T {
	const read = readOwnJson(storePath, shape.validate, STORE_FAULT_CONSEQUENCE);
	if (read.kind === "ok") return read.value;
	if (read.kind === "missing") return shape.empty();
	throw new DurableStoreUnreadableError(storePath, read.kind, read.cause);
}

/**
 * Lookup read of a gate store: the value, or the store's own empty value when
 * the file cannot be read as itself, with the fault recorded once. Nothing is
 * invented from a broken file, so no mark it held applies and the findings it
 * would have hidden are shown; the same classification makes a commit refuse
 * instead of publishing over it. A caller that caches the empty value passes
 * `onFault` to keep the fault with it.
 */
export function readDurableStore<T>(
	storePath: string,
	shape: DurableStoreShape<T>,
	onFault?: (fault: DurableStoreUnreadableError) => void,
): T {
	try {
		return loadStoreSync(storePath, shape);
	} catch (err) {
		// none: `readOwnJson` recorded this fault before `loadStoreSync` threw.
		if (err instanceof DurableStoreUnreadableError) {
			onFault?.(err);
			return shape.empty();
		}
		throw err;
	}
}

/**
 * The shape of a JSON-object gate store: the root is a plain object whose
 * `recordFields`, when present, are plain objects too. Anything else throws,
 * so a wrong-typed file is refused rather than read as empty. The empty store
 * is `{}`.
 */
export function jsonObjectStore<T extends object>(
	recordFields: readonly string[],
): DurableStoreShape<T> {
	return {
		validate: (parsed) => {
			if (!isPlainObject(parsed)) {
				throw new TypeError("store root is not an object");
			}
			for (const field of recordFields) {
				if (parsed[field] !== undefined && !isPlainObject(parsed[field])) {
					throw new TypeError(`store field ${field} is not an object`);
				}
			}
			return parsed as T;
		},
		empty: () => ({}) as T,
	};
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
	try {
		let current: T;
		try {
			current = loadStoreSync(options.path, options.shape);
		} catch (err) {
			// none: readOwnJson already recorded the store fault; the matching
			// recoverFaults kind is certified by the caller as safe to replace.
			if (
				err instanceof DurableStoreUnreadableError &&
				options.shape.recoverFaults?.includes(err.fault)
			)
				current = options.shape.empty();
			else throw err;
		}
		const merged = options.merge(current);
		if (merged === DURABLE_STORE_SKIP) return current;
		if (merged === DURABLE_STORE_DELETE) {
			fs.rmSync(options.path, { force: true });
			return current;
		}
		writeFileAtomic(options.path, options.serialize(merged), {
			bestEffort: false,
		});
		// Runs only after a real publish, never on skip or delete.
		options.afterWriteLocked?.(merged);
		return merged;
	} finally {
		release();
	}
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
		const merged = options.merge(current);
		if (merged === DURABLE_STORE_SKIP) return current;
		if (merged === DURABLE_STORE_DELETE) {
			await fsp.rm(options.path, { force: true });
			return current;
		}
		await writeFileAtomicAsync(options.path, options.serialize(merged), {
			bestEffort: false,
		});
		await options.afterWriteLocked?.(merged);
		return merged;
	} finally {
		await release();
	}
}
