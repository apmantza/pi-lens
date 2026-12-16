/** Cross-process mutual exclusion for the machine-global instance registry. */

import * as fs from "node:fs";
import { randomInt } from "node:crypto";
import * as path from "node:path";

import { incrementDegradationCount } from "./degradation-ledger.js";
import {
	type GenerationHold,
	isLockContention,
	ownsTopGeneration,
	pidFileIsStale,
	pidFileOwner,
	releaseGeneration,
	tryAcquireGeneration,
} from "./generation-lock.js";
import { getProcessSingleton } from "./process-singletons.js";

const OWN_HOLDS_FAMILY = "instance-registry.lock-own-holds";
/** Bump when the cell's shape changes. */
const OWN_HOLDS_VERSION = 2; // a set of holds, was a count (#6081 r5)

interface OwnHold {
	/** `path.resolve` of the registry file the hold covers. */
	readonly target: string;
	readonly hold: GenerationHold;
	/** Taken before the attempt, so never later than the lock files' stamps. */
	readonly attemptedAt: number;
}

/**
 * The async holds of the registry lock in flight in this process, one entry
 * per hold: two can cover one target once a later op took over an aged
 * hold, and each op removes only its own. A process singleton, not module
 * scope: pi evaluates this module more than once per process (#2146), and
 * the holder and a sync waiter can sit in different evaluations.
 */
function ownAsyncHolds(): Set<OwnHold> {
	return getProcessSingleton(
		OWN_HOLDS_FAMILY,
		OWN_HOLDS_VERSION,
		() => new Set<OwnHold>(),
	);
}

/**
 * #6081 r5: an own hold on `target` that no peer can share yet: inside the
 * lease and still the top generation. An aged hold may have been taken over
 * already, and a hold on another file says nothing about this one.
 */
function holdsFresh(target: string): boolean {
	const key = path.resolve(target);
	for (const own of ownAsyncHolds()) {
		if (
			own.target === key &&
			Date.now() - own.attemptedAt < LOCK_STALE_MS &&
			ownsTopGeneration(own.hold)
		)
			return true;
	}
	return false;
}

const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_MS = 500;
const LOCK_MIN_BACKOFF_MS = 5;
const LOCK_MAX_BACKOFF_MS = 25;

function generationDir(target: string): string {
	return `${target}.locks`;
}

/**
 * The pre-#3476 lock file. Writers from older versions take only this file,
 * so while mixed versions run a generation holder holds it too: an older
 * writer blocks on it, and a live older writer blocks the holder. Only a
 * generation holder creates or removes it, so writers of this version never
 * race each other for it. A stale one is removed by path, which races only
 * an older writer's own takeover.
 */
function legacyLockPath(target: string): string {
	return `${target}.lock`;
}

function createLegacyLock(lock: string): boolean {
	try {
		fs.writeFileSync(lock, `${process.pid} ${Date.now()}\n`, { flag: "wx" });
		return true;
	} catch (error) {
		if (isLockContention(error)) return false;
		throw error;
	}
}

function takeLegacyLock(lock: string): boolean {
	if (createLegacyLock(lock)) return true;
	if (!pidFileIsStale(lock, LOCK_STALE_MS)) return false;
	try {
		fs.unlinkSync(lock);
	} catch {
		// Windows: still open elsewhere. The create below then fails and retries.
	}
	return createLegacyLock(lock);
}

function releaseLegacyLock(lock: string): void {
	// An older writer's stale takeover may have replaced it: keep theirs.
	if (pidFileOwner(lock) !== process.pid) return;
	try {
		fs.unlinkSync(lock);
	} catch {
		// Already displaced.
	}
}

/**
 * One attempt: the hold, "busy" (retry after a backoff), or "failed" (a
 * filesystem error other than contention, recorded; the caller gives up).
 * Never throws: a throw would reach session shutdown's deregisterInstance().
 */
function tryAcquire(target: string): GenerationHold | "busy" | "failed" {
	let hold: GenerationHold | undefined;
	try {
		hold = tryAcquireGeneration(generationDir(target), LOCK_STALE_MS);
		if (!hold) return "busy";
		if (hold.tookOverStale) recordStaleTakeover(target, hold);
		if (takeLegacyLock(legacyLockPath(target))) return hold;
		recordLegacyHeld(target);
		releaseGeneration(hold);
		return "busy";
	} catch (cause) {
		recordLockFailure(target, cause);
		if (hold) releaseGeneration(hold);
		return "failed";
	}
}

function release(target: string, hold: GenerationHold): void {
	releaseLegacyLock(legacyLockPath(target));
	releaseGeneration(hold);
}

function recordLockFailure(target: string, cause: unknown): void {
	const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? "unknown";
	incrementDegradationCount({
		kind: "instance-registry-lock-failed",
		subject: path.resolve(target),
		reason: `lock acquisition failed for ${path.basename(target)} (${code}); the registry write was skipped`,
	});
}

function recordStaleTakeover(target: string, hold: GenerationHold): void {
	incrementDegradationCount({
		kind: "instance-registry-lock-stale-takeover",
		subject: path.resolve(target),
		reason: `took over lock generation ${hold.generation - 1} from a dead or aged-out holder`,
	});
}

function recordLegacyHeld(target: string): void {
	const lock = legacyLockPath(target);
	incrementDegradationCount({
		kind: "instance-registry-lock-legacy-held",
		subject: path.resolve(lock),
		reason: `backed off: ${path.basename(lock)} is held by pid ${pidFileOwner(lock) ?? "unknown"}, a writer from before #3476`,
	});
}

function recordOwnHold(target: string): void {
	incrementDegradationCount({
		kind: "instance-registry-lock-own-hold",
		subject: path.resolve(target),
		reason: "did not wait: an async registry op of this process holds the lock",
	});
}

function recordLockTimeout(target: string): void {
	incrementDegradationCount({
		kind: "instance-registry-lock-timeout",
		subject: path.resolve(target),
		reason: `lock acquisition exhausted for ${path.basename(target)}`,
	});
}

function backoffMs(): number {
	return randomInt(LOCK_MIN_BACKOFF_MS, LOCK_MAX_BACKOFF_MS + 1);
}

function backoff(): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, backoffMs());
}

/**
 * A wait that outlasts any one hold (#3498): a generation, or an older
 * writer's lock file, older than the lease is taken over, so waiting the lease
 * plus one ordinary wait reaches the lock unless a filesystem error stops it.
 */
export const LOCK_WAIT_THROUGH_LEASE_MS = LOCK_STALE_MS + LOCK_WAIT_MS;

export async function withInstanceRegistryLock<T>(
	target: string,
	op: () => Promise<T>,
	waitMs = LOCK_WAIT_MS,
): Promise<T | undefined> {
	const deadline = Date.now() + waitMs;
	while (Date.now() <= deadline) {
		const attemptedAt = Date.now();
		const hold = tryAcquire(target);
		if (hold === "failed") return undefined;
		if (hold === "busy") {
			if (Date.now() <= deadline)
				await new Promise((resolve) => setTimeout(resolve, backoffMs()));
			continue;
		}
		const holds = ownAsyncHolds();
		const own = { target: path.resolve(target), hold, attemptedAt };
		holds.add(own);
		try {
			return await op();
		} finally {
			holds.delete(own);
			release(target, hold);
		}
	}
	recordLockTimeout(target);
	return undefined;
}

/**
 * The sync wait blocks the event loop, so it can never get a lock an async op
 * of this process holds: that op needs the loop to release it. It returns
 * `undefined` at once then, and the caller queues behind the holder.
 *
 * `processExiting` (#6081 r3): the caller is an `exit` listener. No later
 * turn of the loop runs, so an async op of this process that holds the lock
 * takes no further JS step, and `op` runs under that hold rather than keep
 * the row, but only under a fresh hold on this exact target (r5). Any other
 * own hold gives no exclusion here, so the listener acquires as usual, to
 * the deadline: a peer that holds the target or took over an aged hold keeps
 * the row with a lock timeout, as on master. A rename the op already queued
 * in the libuv pool can still run after the listener and bring the row back
 * (r4). The bypass records the own hold, so a row that survives names its
 * cause. The lock files stay behind as a dead holder's, which the next
 * writer takes over.
 *
 * Every call makes one attempt, even with `deadlineAt` already past: a quit
 * whose drain spent the budget still removes its row from a free lock.
 */
export function withInstanceRegistryLockSync<T>(
	target: string,
	op: () => T,
	deadlineAt = Date.now() + LOCK_WAIT_MS,
	processExiting = false,
): T | undefined {
	if (!processExiting && ownAsyncHolds().size > 0) {
		recordOwnHold(target);
		return undefined;
	}
	if (processExiting && holdsFresh(target)) {
		recordOwnHold(target);
		return op();
	}
	const deadline = deadlineAt;
	do {
		const hold = tryAcquire(target);
		if (hold === "failed") return undefined;
		if (hold === "busy") {
			if (Date.now() <= deadline) backoff();
			continue;
		}
		try {
			return op();
		} finally {
			release(target, hold);
		}
	} while (Date.now() <= deadline);
	recordLockTimeout(target);
	return undefined;
}
