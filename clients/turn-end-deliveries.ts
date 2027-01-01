/**
 * #5999 S1: one turn-end delivery slot per addressee, in one project file.
 *
 * The `turn-end-findings` record holds one message for the whole project, so
 * another session's turn end (or its commit-gate write) replaces a message its
 * addressee has not read. Each turn end therefore also keeps its message and
 * its last-delivery signature here, under its own address. No other actor puts
 * anything in that slot; the commit gate takes out a blocker it retires
 * (`retireFromSlots`). The address is the one the record's `deliverTo` carries: a
 * pi session id, or the MCP host's constant, which outlives a server restart.
 *
 * A file of its own, not a field of the record: a 4.6.0 process rewrites the
 * record whole and would drop a field it does not know, and every commit-gate
 * writer clears or replaces that record.
 *
 * A message therefore has two copies, and taking it is two writes. A slot write that
 * fails (a held lock, a full disk, an unreadable file) stays in this process
 * (`unwrittenSlots`): its own reads apply the change over the file, and its next
 * write stores it. If it dies first, a message it took is delivered once more,
 * and a message it staged has only the record, which another session's turn end
 * can replace unread.
 *
 * A slot part ends when its message is taken, when a session that is not the
 * project's primary leaves (`session_shutdown`), or `DEFAULT_MAX_AGE_MS` after
 * it was written, the window the record's own reads apply. The store keeps the
 * `MAX_DELIVERY_SLOTS` most recently written slots. An unread message the
 * window or the cap drops leaves one ledger row, written by the process that
 * drops it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { BoundedFifoMap } from "./bounded-cache.js";
import { DEFAULT_MAX_AGE_MS } from "./cache-manager.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import {
	commitDurableStore,
	type DurableStoreShape,
	jsonObjectStore,
	readDurableStore,
} from "./durable-store.js";
import { getProjectDataDir } from "./file-utils.js";
import { hashText } from "./finding-identity.js";
import type { TurnEndFindingsCache } from "./git-guard.js";
import { recordOwnJsonFault } from "./json-cache-read.js";
import { getProcessSingleton } from "./process-singletons.js";

/** What a reader takes from a staged turn-end message, wherever it is staged. */
export type StagedTurnEnd = Pick<
	TurnEndFindingsCache,
	| "content"
	| "deliveryId"
	| "provenance"
	| "blockerDeliveries"
	| "resolvedFiles"
	| "rows"
	| "skipCauses"
> & {
	/**
	 * #6623: the turn end knows that `content` holds no blocker and no error, so
	 * the line about blockers stays out. The slot's copy alone says it: a message
	 * read from the record, or from an older slot, keeps the line.
	 */
	noBlocker?: true | undefined;
};

/** The content key of the last full delivery, and the session it was told to. */
export interface LastDelivery {
	signature: string;
	/** #6815: digest of the message as the cap cut it; absent when sent whole. */
	cut?: string | undefined;
	sessionId: string;
	/** The message's own `deliveryId`; absent on a slot from before #5905. */
	deliveryId?: string | undefined;
}

/**
 * #5905: the id of a message told to `address`, made once at `at`. The slot,
 * the record and `last` all carry it, so whichever copy a crash or a refused
 * write leaves, the branch is asked for the same entry.
 */
export const deliveryId = (address: string, at: number): string =>
	hashText(`${address}\0${at}`);

interface DeliverySlot {
	staged?: (StagedTurnEnd & { at: number }) | undefined;
	last?: (LastDelivery & { at: number }) | undefined;
}

interface DeliveryStore {
	slots?: Record<string, DeliverySlot>;
}

/** Sessions that deliver into one project inside the window; subagents leave theirs. */
export const MAX_DELIVERY_SLOTS = 16;
const LOCK_WAIT_MS = 500;
const LOCK_RETRY_MS = 5;

/** A slot as this process left it, while the file does not hold it. */
interface UnwrittenSlot {
	target: string;
	address: string;
	/** `lastWritten` of the file's slot it replaces; 0 when the file had none. */
	replaces: number;
	slot: DeliverySlot;
}

/** Process-wide: a `/reload` re-evaluates this module in the same process. */
const unwrittenSlots = (): BoundedFifoMap<string, UnwrittenSlot> =>
	getProcessSingleton(
		"turn-end-unwritten-slots",
		1,
		() => new BoundedFifoMap<string, UnwrittenSlot>(MAX_DELIVERY_SLOTS),
	);

function storePath(cwd: string): string {
	return path.join(getProjectDataDir(cwd), "cache", "turn-end-deliveries.json");
}

export const isFields = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const isListOf = (value: unknown, admits: (item: unknown) => boolean) =>
	value === undefined || (Array.isArray(value) && value.every(admits));

export const isText = (value: unknown): value is string =>
	typeof value === "string";

/** Every field a reader dereferences; `provenance` has its own total judge. */
function isStaged(part: unknown): boolean {
	return (
		isFields(part) &&
		typeof part.at === "number" &&
		isText(part.content) &&
		part.content !== "" &&
		(part.deliveryId === undefined || isText(part.deliveryId)) &&
		isListOf(
			part.blockerDeliveries,
			(item) => isFields(item) && isText(item.filePath),
		) &&
		isListOf(part.resolvedFiles, isText) &&
		isListOf(part.rows, isFields) &&
		isListOf(part.skipCauses, isText)
	);
}

const isLast = (part: unknown): boolean =>
	isFields(part) &&
	typeof part.at === "number" &&
	isText(part.signature) &&
	(part.cut === undefined || isText(part.cut)) &&
	isText(part.sessionId) &&
	(part.deliveryId === undefined || isText(part.deliveryId));

/**
 * The store's shape. A root or a `slots` that is no object is the whole file's
 * fault: refused, as every gate store. A damaged part of one slot is dropped
 * alone, with the same once-per-file ledger row, so one addressee's damage
 * never costs another its message, and the next write removes it.
 */
function storeShape(target: string): DurableStoreShape<DeliveryStore> {
	const file = jsonObjectStore<{ slots?: Record<string, unknown> }>(["slots"]);
	return {
		empty: () => ({}),
		validate: (parsed) => {
			const slots: Record<string, DeliverySlot> = {};
			for (const [address, raw] of Object.entries(
				file.validate(parsed)?.slots ?? {},
			)) {
				const { staged, last } = isFields(raw) ? raw : {};
				const keep = {
					...(isStaged(staged) ? { staged } : {}),
					...(isLast(last) ? { last } : {}),
				} as DeliverySlot;
				const damaged =
					!isFields(raw) ||
					(staged !== undefined && !keep.staged) ||
					(last !== undefined && !keep.last);
				if (damaged)
					recordOwnJsonFault(
						target,
						"wrong-shape",
						new TypeError("a delivery slot does not have the expected shape"),
						`the damaged part of slot ${address} is dropped; every other slot is kept`,
					);
				slots[address] = keep;
			}
			return { slots };
		},
	};
}

const expired = (part: { at: number } | undefined, now: number): boolean =>
	part !== undefined && now - part.at > DEFAULT_MAX_AGE_MS;

/** The store's slots as this process last left them (`unwrittenSlots`). */
function currentSlots(
	target: string,
	store: DeliveryStore,
): Record<string, DeliverySlot> {
	const slots = { ...store.slots };
	for (const own of unwrittenSlots().values()) {
		if (own.target !== target) continue;
		const stored = slots[own.address];
		// Another process of the same address (a second MCP server) staged since:
		// the file's is the newer one. A part another process took out (pruned,
		// retired) only makes the file's older.
		if (stored === undefined || lastWritten(stored) <= own.replaces)
			slots[own.address] = own.slot;
	}
	return slots;
}

interface LostMessage {
	subject: string;
	reason: string;
}

/** `slots` inside the window and the cap, and the unread messages that fell out. */
function prune(
	slots: Record<string, DeliverySlot>,
	now: number,
): { kept: Record<string, DeliverySlot>; lost: LostMessage[] } {
	const lost: LostMessage[] = [];
	const live = Object.entries(slots)
		.map(([id, { staged, last }]) => {
			if (staged && expired(staged, now)) lost.push(expiredMessage(id, staged));
			return {
				id,
				slot: {
					...(staged && !expired(staged, now) ? { staged } : {}),
					...(last && !expired(last, now) ? { last } : {}),
				},
			};
		})
		.filter(({ slot }) => slot.staged || slot.last)
		.sort((a, b) => lastWritten(b.slot) - lastWritten(a.slot));
	for (const { id, slot } of live.slice(MAX_DELIVERY_SLOTS))
		if (slot.staged) lost.push(cappedMessage(id, slot.staged));
	return {
		kept: Object.fromEntries(
			live.slice(0, MAX_DELIVERY_SLOTS).map(({ id, slot }) => [id, slot]),
		),
		lost,
	};
}

// The stage time names the message, so a second loss of one address is its own
// row (the ledger records each subject once).
const expiredMessage = (id: string, staged: { at: number }): LostMessage => ({
	subject: `expired:${id}:${staged.at}`,
	reason: `no request of this session took its turn-end message within ${DEFAULT_MAX_AGE_MS / 60_000} minutes; it was dropped unread`,
});
const cappedMessage = (id: string, staged: { at: number }): LostMessage => ({
	subject: `cap:${id}:${staged.at}`,
	reason: `more than ${MAX_DELIVERY_SLOTS} sessions hold a delivery slot in this project; the oldest slot's unread message was dropped`,
});

/**
 * The addressee's own slot: its waiting message and its last delivery. An
 * unread message past the window is dropped here, with its row.
 */
export function readDeliverySlot(cwd: string, address: string): DeliverySlot {
	const target = storePath(cwd);
	const store = readDurableStore(target, storeShape(target));
	const slot = currentSlots(target, store)[address] ?? {};
	const now = Date.now();
	if (expired(slot.staged, now)) updateDeliverySlot(cwd, address, {});
	return prune({ [address]: slot }, now).kept[address] ?? {};
}

/**
 * Take what is no longer true out of `owner`'s waiting message (every waiting
 * message when no owner is named). `retire` returns the message it was given
 * when nothing in it is gone, and `undefined` when nothing is left. `last`
 * names the owner of an MCP host's slot, whose address no session id is.
 *
 * The slot is chosen from an unlocked read, so the edit under the lock acts
 * only on the message that was chosen: one its owner staged since (its time
 * differs) was not judged, and stays.
 */
export function retireFromSlots(
	cwd: string,
	owner: string | undefined,
	retire: (waiting: StagedTurnEnd) => StagedTurnEnd | undefined,
): void {
	const target = storePath(cwd);
	const slots = currentSlots(
		target,
		readDurableStore(target, storeShape(target)),
	);
	for (const [address, { staged, last }] of Object.entries(slots))
		if (
			staged &&
			(owner === undefined || address === owner || last?.sessionId === owner) &&
			retire(staged) !== staged
		)
			updateDeliverySlot(cwd, address, {
				staged: (waiting) =>
					waiting.at === staged.at ? retire(waiting) : waiting,
			});
}

/**
 * Set or remove (`undefined`) the named parts of one addressee's slot; the
 * rest of the store stays as the locked read found it, so two processes that
 * write different slots keep both. Expired parts go with any write.
 *
 * A write that fails still holds for this process (`unwrittenSlots`), and one
 * ledger row says the file was not updated. A `staged` function edits the
 * message that waits under the lock and keeps its time. When that write fails,
 * this process holds the edit only for a message it already holds: the slot may
 * be another process's, and an edit held here could undo its later take.
 */
export function updateDeliverySlot(
	cwd: string,
	address: string,
	change: {
		staged?:
			| StagedTurnEnd
			| ((waiting: StagedTurnEnd & { at: number }) => StagedTurnEnd | undefined)
			| undefined;
		last?: LastDelivery | undefined;
	},
): void {
	const target = storePath(cwd);
	const store = readDurableStore(target, storeShape(target));
	const held = currentSlots(target, store)[address] ?? {};
	// Nothing to set and nothing to remove: no lock, and no empty store.
	if (
		change.staged === undefined &&
		change.last === undefined &&
		!("staged" in change && held.staged) &&
		!("last" in change && held.last) &&
		!expired(held.staged, Date.now())
	)
		return;
	const { staged } = change;
	let lost: LostMessage[] = [];
	const apply = (
		slots: Record<string, DeliverySlot>,
	): Record<string, DeliverySlot> => {
		const at = Date.now();
		// Before the change too: a message it replaces may have expired unread.
		const live = prune(slots, at);
		const next = { ...live.kept[address] };
		if (typeof staged === "function") {
			const kept = next.staged && staged(next.staged);
			next.staged = kept && { ...kept, at: next.staged?.at ?? at };
		} else if ("staged" in change) next.staged = staged && { ...staged, at };
		if ("last" in change) next.last = change.last && { ...change.last, at };
		const { kept, lost: capped } = prune({ ...live.kept, [address]: next }, at);
		lost = [...live.lost, ...capped];
		return kept;
	};
	try {
		fs.mkdirSync(path.dirname(target), { recursive: true });
		const outcome = commitDurableStore<DeliveryStore>({
			path: target,
			shape: storeShape(target),
			merge: (locked) => ({ slots: apply(currentSlots(target, locked)) }),
			serialize: (value) => JSON.stringify(value, null, 2),
			waitMs: LOCK_WAIT_MS,
			retryMs: LOCK_RETRY_MS,
			timeoutMessage: "timed out acquiring the turn-end delivery slot lock",
		});
		if (outcome.kind !== "written") {
			if (
				outcome.kind === "contention" ||
				outcome.kind === "refused" ||
				outcome.kind === "failed" ||
				outcome.kind === "hook-failed"
			)
				throw outcome.error;
			throw new Error(`delivery slot commit unexpectedly ${outcome.kind}`);
		}
		for (const [key, own] of unwrittenSlots())
			if (own.target === target) unwrittenSlots().delete(key);
	} catch (failure) {
		const key = `${target}\0${address}`;
		const holds = typeof staged !== "function" || unwrittenSlots().has(key);
		recordDegradationOnce({
			kind: "turn-end-delivery-slot-lost",
			subject: `write:${address}`,
			reason: `this session's turn-end delivery slot was not written, so ${holds ? "only this process holds the change" : "its next request may be told a resolved blocker"}: ${failure instanceof Error ? failure.message : String(failure)}`,
		});
		if (!holds) return;
		const slot = apply({ [address]: held })[address] ?? {};
		unwrittenSlots().delete(key);
		const replaces = lastWritten(store.slots?.[address] ?? {});
		// An ended subagent whose slot never reached the file leaves nothing to
		// hold or to hide: kept, 16 of them would push out a live session's take.
		// What its clear's own prune dropped is still recorded below.
		if (replaces !== 0 || lastWritten(slot) !== 0) {
			const evicted = unwrittenSlots().set(key, {
				target,
				address,
				replaces,
				slot,
			});
			for (const [, gone] of evicted)
				if (gone.slot.staged)
					lost.push(cappedMessage(gone.address, gone.slot.staged));
		}
	}
	for (const { subject, reason } of lost)
		recordDegradationOnce({
			kind: "turn-end-delivery-slot-lost",
			subject,
			reason,
		});
}

function lastWritten(slot: DeliverySlot): number {
	return Math.max(slot.staged?.at ?? 0, slot.last?.at ?? 0);
}
