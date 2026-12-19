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
	type OwnJsonFaultOutcome,
	parseOwnJsonText,
	readOwnJsonUnrecorded,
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

/**
 * What a commit physically did, returned instead of inferred from the value.
 * Skip and delete leave the caller's prior value in `current`; a hook failure
 * reports `dataPublished: true` because the bytes already landed.
 */
export type DurableStoreCommitOutcome<T> =
	| { readonly kind: "written"; readonly value: T }
	| { readonly kind: "skipped"; readonly current: T }
	| { readonly kind: "deleted" }
	| {
			readonly kind: "contention";
			readonly deferred: boolean;
			readonly error: unknown;
	  }
	| { readonly kind: "refused"; readonly error: unknown }
	| {
			readonly kind: "failed";
			readonly phase:
				| "lock"
				| "read"
				| "merge"
				| "serialize"
				| "write"
				| "delete";
			readonly error: unknown;
			readonly dataPublished: false;
	  }
	| {
			readonly kind: "hook-failed";
			readonly error: unknown;
			readonly value: T;
			readonly dataPublished: true;
	  };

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
	outcome: OwnJsonFaultOutcome = "refused",
): void {
	recordOwnJsonFault(storePath, fault, cause, STORE_FAULT_CONSEQUENCE, outcome);
}

const RECOVERED_REPAIRED_CONSEQUENCE =
	"recovered and replaced with a valid store during this commit";
const RECOVERY_NOT_PUBLISHED_CONSEQUENCE =
	"recovery was considered, but this commit published no repair and left the damaged file unchanged";

function lookupFaultConsequence<T>(
	shape: DurableStoreShape<T>,
	fault: OwnJsonFault,
): string {
	return shape.recoverFaults?.includes(fault)
		? "what this store holds is not applied; a later commit may replace this certified fault"
		: STORE_FAULT_CONSEQUENCE;
}

function recordRecoveryOutcome(
	storePath: string,
	recovered: { fault: OwnJsonFault; cause: unknown },
	outcome: "repaired" | "repair-not-published",
): void {
	recordOwnJsonFault(
		storePath,
		recovered.fault,
		recovered.cause,
		outcome === "repaired"
			? RECOVERED_REPAIRED_CONSEQUENCE
			: RECOVERY_NOT_PUBLISHED_CONSEQUENCE,
		outcome,
	);
}

interface LockedStoreLoad<T> {
	readonly value: T;
	/** Decoded text of an existing valid store; absent for a missing store. */
	readonly sourceText?: string;
}

/**
 * The store's content for a locked commit or a lookup: the validated value, or
 * `shape.empty()` for a missing or blank file. Every other kind is a
 * {@link DurableStoreUnreadableError}; the caller records the outcome it
 * actually reaches (a commit records repaired, repair-not-published, or
 * refused once the decision is made).
 */
function loadStoreSync<T>(
	storePath: string,
	shape: DurableStoreShape<T>,
): LockedStoreLoad<T> {
	const read = readOwnJsonUnrecorded(storePath, shape.validate);
	if (read.kind === "ok")
		return { value: read.value, sourceText: read.sourceText };
	if (read.kind === "missing") return { value: shape.empty() };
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
		return loadStoreSync(storePath, shape).value;
	} catch (err) {
		// none: the failure is recorded as refused here, and returned as empty.
		if (err instanceof DurableStoreUnreadableError) {
			recordOwnJsonFault(
				storePath,
				err.fault,
				err.cause,
				lookupFaultConsequence(shape, err.fault),
				"refused",
			);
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
): DurableStoreCommitOutcome<T>;
export function commitDurableStore<T>(
	options: DurableStoreCommitBase<T> & {
		onContention: "skip-log";
		logContention: () => void;
	},
): DurableStoreCommitOutcome<T>;
export function commitDurableStore<T>(
	options: DurableStoreCommitBase<T> &
		(
			| { onContention?: "throw" }
			| { onContention: "skip-log"; logContention: () => void }
		),
): DurableStoreCommitOutcome<T> {
	let release: (() => void) | null;
	try {
		release =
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
	} catch (error) {
		// none: the failure is carried in the explicit commit outcome
		if (error instanceof Error && error.message === options.timeoutMessage)
			return { kind: "contention", deferred: false, error };
		return { kind: "failed", phase: "lock", error, dataPublished: false };
	}
	if (!release) return { kind: "contention", deferred: true, error: undefined };
	try {
		let current: T;
		let lockedText: string | undefined;
		let recovered: { fault: OwnJsonFault; cause: unknown } | undefined;
		try {
			try {
				const loaded = loadStoreSync(options.path, options.shape);
				current = loaded.value;
				lockedText = loaded.sourceText;
			} catch (err) {
				// none: the failure is carried in the explicit commit outcome
				if (
					err instanceof DurableStoreUnreadableError &&
					options.shape.recoverFaults?.includes(err.fault)
				) {
					recovered = { fault: err.fault, cause: err.cause };
					current = options.shape.empty();
				} else if (err instanceof DurableStoreUnreadableError) {
					recordOwnJsonFault(
						options.path,
						err.fault,
						err.cause,
						lookupFaultConsequence(options.shape, err.fault),
						"refused",
					);
					return { kind: "refused", error: err };
				} else throw err;
			}
		} catch (error) {
			// none: the read error is carried; a started recovery records its own outcome
			if (recovered)
				recordRecoveryOutcome(options.path, recovered, "repair-not-published");
			return { kind: "failed", phase: "read", error, dataPublished: false };
		}
		let merged: DurableStoreMergeResult<T>;
		try {
			merged = options.merge(current);
		} catch (error) {
			// none: the failure is carried in the explicit commit outcome
			if (recovered)
				recordRecoveryOutcome(options.path, recovered, "repair-not-published");
			return { kind: "failed", phase: "merge", error, dataPublished: false };
		}
		if (merged === DURABLE_STORE_SKIP) {
			if (recovered)
				recordRecoveryOutcome(options.path, recovered, "repair-not-published");
			return {
				kind: "skipped",
				current:
					lockedText === undefined
						? options.shape.empty()
						: parseOwnJsonText(lockedText, options.shape.validate),
			};
		}
		if (merged === DURABLE_STORE_DELETE) {
			try {
				fs.rmSync(options.path, { force: true });
			} catch (error) {
				// none: the failure is carried in the explicit commit outcome
				if (recovered)
					recordRecoveryOutcome(
						options.path,
						recovered,
						"repair-not-published",
					);
				return { kind: "failed", phase: "delete", error, dataPublished: false };
			}
			if (recovered) recordRecoveryOutcome(options.path, recovered, "repaired");
			return { kind: "deleted" };
		}
		let serialized: string | Uint8Array;
		try {
			serialized = options.serialize(merged);
		} catch (error) {
			// none: the failure is carried in the explicit commit outcome
			if (recovered)
				recordRecoveryOutcome(options.path, recovered, "repair-not-published");
			return {
				kind: "failed",
				phase: "serialize",
				error,
				dataPublished: false,
			};
		}
		try {
			writeFileAtomic(options.path, serialized, { bestEffort: false });
		} catch (error) {
			// none: the failure is carried in the explicit commit outcome
			if (recovered)
				recordRecoveryOutcome(options.path, recovered, "repair-not-published");
			return { kind: "failed", phase: "write", error, dataPublished: false };
		}
		if (recovered) recordRecoveryOutcome(options.path, recovered, "repaired");
		try {
			options.afterWriteLocked?.(merged);
		} catch (error) {
			// none: the failure is carried in the explicit commit outcome
			return {
				kind: "hook-failed",
				error,
				value: merged,
				dataPublished: true,
			};
		}
		return { kind: "written", value: merged };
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
): Promise<DurableStoreCommitOutcome<T>>;
export async function commitDurableStoreAsync<T>(
	options: AsyncDurableStoreCommitBase<T> & {
		onContention: "skip-log";
		logContention: () => void;
	},
): Promise<DurableStoreCommitOutcome<T>>;
export async function commitDurableStoreAsync<T>(
	options: AsyncDurableStoreCommitBase<T> &
		(
			| { onContention?: "throw" }
			| { onContention: "skip-log"; logContention: () => void }
		),
): Promise<DurableStoreCommitOutcome<T>> {
	let release: (() => Promise<void>) | null;
	try {
		release =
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
	} catch (error) {
		// none: the failure is carried in the explicit commit outcome
		if (error instanceof Error && error.message === options.timeoutMessage)
			return { kind: "contention", deferred: false, error };
		return { kind: "failed", phase: "lock", error, dataPublished: false };
	}
	if (!release) return { kind: "contention", deferred: true, error: undefined };
	try {
		let current: T;
		let lockedText: string | undefined;
		try {
			lockedText = await readLockedAsync(options.path);
			current = options.deserialize(lockedText);
		} catch (error) {
			// none: the failure is carried in the explicit commit outcome
			return { kind: "refused", error };
		}
		let merged: DurableStoreMergeResult<T>;
		try {
			merged = options.merge(current);
		} catch (error) {
			// none: the failure is carried in the explicit commit outcome
			return { kind: "failed", phase: "merge", error, dataPublished: false };
		}
		if (merged === DURABLE_STORE_SKIP)
			return { kind: "skipped", current: options.deserialize(lockedText) };
		if (merged === DURABLE_STORE_DELETE) {
			try {
				await fsp.rm(options.path, { force: true });
			} catch (error) {
				// none: the failure is carried in the explicit commit outcome
				return { kind: "failed", phase: "delete", error, dataPublished: false };
			}
			return { kind: "deleted" };
		}
		let serialized: string | Uint8Array;
		try {
			serialized = options.serialize(merged);
		} catch (error) {
			// none: the failure is carried in the explicit commit outcome
			return {
				kind: "failed",
				phase: "serialize",
				error,
				dataPublished: false,
			};
		}
		try {
			await writeFileAtomicAsync(options.path, serialized, {
				bestEffort: false,
			});
		} catch (error) {
			// none: the failure is carried in the explicit commit outcome
			return { kind: "failed", phase: "write", error, dataPublished: false };
		}
		try {
			await options.afterWriteLocked?.(merged);
		} catch (error) {
			// none: the failure is carried in the explicit commit outcome
			return {
				kind: "hook-failed",
				error,
				value: merged,
				dataPublished: true,
			};
		}
		return { kind: "written", value: merged };
	} finally {
		await release();
	}
}
