/**
 * #5999 S1: one turn-end delivery slot per addressee, in one project file.
 *
 * The `turn-end-findings` record holds one message for the whole project, so
 * another session's turn end (or its commit-gate write) replaces a message its
 * addressee has not read. Each turn end therefore also keeps its message and
 * its last-delivery signature here, under its own address, and no other actor
 * writes that slot. The address is the one the record's `deliverTo` carries: a
 * pi session id, or the MCP host's constant, which outlives a server restart.
 *
 * A file of its own, not a field of the record: a 4.6.0 process rewrites the
 * record whole and would drop a field it does not know, and every commit-gate
 * writer clears or replaces that record.
 *
 * A slot part ends when its message is taken, when a session that is not the
 * project's primary leaves (`session_shutdown`), or `DEFAULT_MAX_AGE_MS` after
 * it was written, the window the record's own reads apply. The store keeps the
 * `MAX_DELIVERY_SLOTS` most recently written slots.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_MAX_AGE_MS } from "./cache-manager.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import {
	commitDurableStore,
	jsonObjectStore,
	readDurableStore,
} from "./durable-store.js";
import { getProjectDataDir } from "./file-utils.js";
import type { TurnEndFindingsCache } from "./git-guard.js";

/** What a reader takes from a staged turn-end message, wherever it is staged. */
export type StagedTurnEnd = Pick<
	TurnEndFindingsCache,
	"content" | "provenance" | "repeat" | "repeatBodies" | "blockerDeliveries"
>;

/** The content key of the last full delivery, and the session it was told to. */
export interface LastDelivery {
	signature: string;
	sessionId: string;
}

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
const STORE_SHAPE = jsonObjectStore<DeliveryStore>(["slots"]);

function storePath(cwd: string): string {
	return path.join(getProjectDataDir(cwd), "cache", "turn-end-deliveries.json");
}

/** `slot` without the parts older than the delivery window. */
function liveSlot(slot: DeliverySlot | undefined, now: number): DeliverySlot {
	const live = (part: { at: number } | undefined): boolean =>
		part !== undefined && now - part.at <= DEFAULT_MAX_AGE_MS;
	return {
		...(live(slot?.staged) ? { staged: slot?.staged } : {}),
		...(live(slot?.last) ? { last: slot?.last } : {}),
	};
}

/** The addressee's own slot: its waiting message and its last delivery. */
export function readDeliverySlot(cwd: string, address: string): DeliverySlot {
	const store = readDurableStore(storePath(cwd), STORE_SHAPE);
	return liveSlot(store.slots?.[address], Date.now());
}

/**
 * Set or remove (`undefined`) the named parts of one addressee's slot; the
 * rest of the store stays as the locked read found it, so two processes that
 * write different slots keep both. Expired parts go with any write.
 *
 * @returns false when the store could not be written. The message is then only
 * in the project's one record, and one ledger row says so.
 */
export function updateDeliverySlot(
	cwd: string,
	address: string,
	change: {
		staged?: StagedTurnEnd | undefined;
		last?: LastDelivery | undefined;
	},
): boolean {
	const held = readDeliverySlot(cwd, address);
	// Nothing to set and nothing to remove: no lock, and no empty store.
	if (
		change.staged === undefined &&
		change.last === undefined &&
		!("staged" in change && held.staged) &&
		!("last" in change && held.last)
	)
		return true;
	const target = storePath(cwd);
	let evicted: string[] = [];
	try {
		fs.mkdirSync(path.dirname(target), { recursive: true });
		commitDurableStore<DeliveryStore>({
			path: target,
			shape: STORE_SHAPE,
			merge: (store) => {
				const at = Date.now();
				const stamped: DeliverySlot = {};
				if ("staged" in change)
					stamped.staged = change.staged && { ...change.staged, at };
				if ("last" in change)
					stamped.last = change.last && { ...change.last, at };
				const slots = Object.entries({
					...store.slots,
					[address]: { ...store.slots?.[address], ...stamped },
				})
					.map(([id, slot]) => ({ id, slot: liveSlot(slot, at) }))
					.filter(({ slot }) => slot.staged || slot.last)
					.sort((a, b) => lastWritten(b.slot) - lastWritten(a.slot));
				evicted = slots
					.slice(MAX_DELIVERY_SLOTS)
					.flatMap(({ id, slot }) => (slot.staged ? [id] : []));
				return {
					slots: Object.fromEntries(
						slots
							.slice(0, MAX_DELIVERY_SLOTS)
							.map(({ id, slot }) => [id, slot]),
					),
				};
			},
			serialize: (store) => JSON.stringify(store, null, 2),
			waitMs: LOCK_WAIT_MS,
			retryMs: LOCK_RETRY_MS,
			timeoutMessage: "timed out acquiring the turn-end delivery slot lock",
		});
	} catch (failure) {
		recordDegradationOnce({
			kind: "turn-end-delivery-slot-lost",
			subject: `write:${address}`,
			reason: `this session's turn-end delivery slot was not updated: ${failure instanceof Error ? failure.message : String(failure)}`,
		});
		return false;
	}
	for (const id of evicted)
		recordDegradationOnce({
			kind: "turn-end-delivery-slot-lost",
			subject: `cap:${id}`,
			reason: `more than ${MAX_DELIVERY_SLOTS} sessions hold a delivery slot in this project; the oldest slot's unread message was dropped`,
		});
	return true;
}

function lastWritten(slot: DeliverySlot): number {
	return Math.max(slot.staged?.at ?? 0, slot.last?.at ?? 0);
}
