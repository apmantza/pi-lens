/**
 * The per-file queue of a client's document notifications (#6758): which send
 * of a path runs, which waits, and the read stamp of the last one that ran.
 * The maps are private; {@link DocumentNotifyQueues} is owned by
 * `OpenDocuments`.
 */

import type { NotifyDelivery } from "./notify-delivery.js";

export type DocumentNotifyRun = (
	coalescedCount: number,
	saved: boolean,
	onlyIfOwed?: boolean,
) => Promise<NotifyDelivery | boolean | void>;

/**
 * One document-notification queue entry. A queued entry has not started its
 * transport write yet, so replacing it cannot leave the server with a partial
 * protocol message. Once `run` starts, the entry is never replaced; a newer
 * document state waits behind it and supersedes only the still-pending entry.
 */
interface PendingDocumentNotify {
	/**
	 * #4532 gap 9 round 4: this run is `sendDidSaveForHeldDocument` alone, so it
	 * can neither change the document's bytes nor remove it. It must stay paired
	 * with `run`: a stale save retains the run it coalesces onto, and with it
	 * that run's kind, so a save-only flag can never describe a content send.
	 * The touch gate reads it through `hasNotifyInFlightFor`.
	 */
	saveOnly: boolean;
	/** Resolves `false` when it sent nothing for the path (#3477). */
	onlyIfOwed?: boolean;
	run: DocumentNotifyRun;
	waiters: Array<{
		/**
		 * `content: false`: this caller's content was not sent, because a later
		 * read superseded it (#3481) or the path was closed first (#3477).
		 */
		resolve: (delivery: NotifyDelivery) => void;
		reject: (error: unknown) => void;
		/** #3481: kept out by a pending entry that was read later. */
		stale?: boolean;
	}>;
	coalescedCount: number;
	/** #6538: the close of a deleted file, run before `run`; carried on replacement. */
	closeFirst?: (() => Promise<void>) | undefined;
	/**
	 * #3481: when the caller read the content (`performance.now()` taken
	 * before the read). Undefined for a caller that does not say.
	 */
	readStamp?: number | undefined;
	/**
	 * #3405: sticky across coalescing. A superseded entry's save intent carries
	 * onto its replacement — otherwise the post-write sync's save is silently
	 * dropped whenever the dispatch runner's unsaved touch for the same path
	 * replaces it before it starts writing, which is the common case when the
	 * pipeline's write has not landed yet (so no debounce entry exists to skip
	 * the runner's notify). The replacement carries NEWER disk bytes, which is
	 * exactly what the save should describe.
	 */
	saved: boolean;
}

/**
 * Per-file queue state. The map is per LSP client, so the key pair is
 * effectively (client, normalized path). Different files retain independent
 * queues and therefore retain the existing parallel-send behavior.
 */
interface DocumentNotifyQueue {
	/**
	 * The entry whose `run` is on the wire now. Held separately from `pending`
	 * because the gate needs the KIND of the send still to come, not only that
	 * one exists: a running save never blocks a skip, a running content send
	 * does. Cleared only after the run settles. Required with an `undefined`
	 * member (not optional): the settle path assigns `undefined`, and
	 * `exactOptionalPropertyTypes` refuses that on an optional field.
	 */
	active: PendingDocumentNotify | undefined;
	pending?: PendingDocumentNotify;
	running: boolean;
	/**
	 * #3477: a close was queued. Touches that arrive before the queue drains
	 * are for a document being closed (renamed away) and are not sent.
	 */
	closing?: boolean;
}

export class DocumentNotifyQueues {
	/** #2113/#2357: latest-pending same-path document sends; different paths stay parallel. */
	private readonly notifyChangeQueues = new Map<string, DocumentNotifyQueue>();
	/**
	 * #3481: read stamp of the entry the notify queue last ran for a path. It
	 * outlives the queue object, so a stale entry that arrives after a newer
	 * one was sent and its queue retired is still dropped. An unstamped send
	 * leaves it unchanged; it is cleared with the document on close.
	 */
	private readonly sentReadStamps = new Map<string, number>();
	/** Does the path have an entry running or waiting? */
	busy(normalizedPath: string): boolean {
		return this.notifyChangeQueues.has(normalizedPath);
	}

	/** Does any path? */
	anyBusy(): boolean {
		return this.notifyChangeQueues.size > 0;
	}

	/**
	 * #4532 gap 9 F1: is a content send for this document running or queued?
	 *
	 * `sentContentFor` says what the server has LANDED. `enqueueDocumentNotify`
	 * works one entry at a time and coalesces an unstarted entry with the last one
	 * enqueued for the same path, so while this is true the record is not the
	 * server's final state: the send still running, or the entry behind it, is
	 * what the server ends on. Same export reason as `sentContentFor`.
	 *
	 * #4532 gap 9 round 4: a save-only entry is `sendDidSaveForHeldDocument`,
	 * which writes no content and closes nothing, so it leaves the record as the
	 * server's final state and does not answer here. Counting it did exactly the
	 * harm this gate exists to prevent: a slow `didSave` made the next identical
	 * touch look uncovered, and its redundant `didChange` cleared the cached
	 * diagnostics. A didClose is NOT save-only: removing the document is the
	 * strongest change to it, so it always answers true, as does the close of a
	 * deleted file that a save-only entry carries (#6538).
	 */
	sendInFlight(normalizedPath: string): boolean {
		const queue = this.notifyChangeQueues.get(normalizedPath);
		return [queue?.active, queue?.pending].some(
			(entry) =>
				entry !== undefined &&
				(!entry.saveOnly || entry.closeFirst !== undefined),
		);
	}

	/** The close of a document drops its read stamp. */
	forgetReadStamp(normalizedPath: string): void {
		this.sentReadStamps.delete(normalizedPath);
	}

	/**
	 * Replace only notifications that have not started a transport write. A
	 * microtask starts the first entry so a synchronous burst of callers installs
	 * one latest entry before any bytes are handed to vscode-jsonrpc. Once an
	 * entry starts, it runs to completion; LSP has no cancellation/acknowledgement
	 * for notifications, so dropping a started write could violate didOpen before
	 * didChange ordering or leave a partial message in the pipe.
	 */
	enqueue(
		normalizedPath: string,
		/** A didSave for the document the server holds (a stale entry's save). */
		saveHeld: () => Promise<unknown>,
		run: DocumentNotifyRun,
		saved = false,
		readStamp?: number,
		close = false,
		/**
		 * #3405: a save with no content (`handleNotifySave`). It never replaces a
		 * pending entry: it hands that entry its save and keeps the entry's run,
		 * stamp and count, as a stale read does, so the bytes the server ends with
		 * cannot change.
		 */
		saveOnly = false,
		onlyIfOwed = false,
		/**
		 * #6538: the close of a deleted file. It runs before this entry's send, and
		 * a replacing entry carries it, as it carries `saved`.
		 */
		closeFirst?: () => Promise<void>,
	): Promise<NotifyDelivery> {
		let queue = this.notifyChangeQueues.get(normalizedPath);
		if (!queue) {
			queue = { running: false, active: undefined };
			this.notifyChangeQueues.set(normalizedPath, queue);
		}
		return new Promise<NotifyDelivery>((resolve, reject) => {
			// #3477: sending this touch after the queued close would re-open the
			// path, or reach the server as a didChange for a closed document.
			if (queue!.closing && !close) {
				resolve({ content: false, save: "none" });
				return;
			}
			const previous = queue?.pending;
			// Keep superseded callers attached to the replacement's completion. The
			// notification is dropped, but callers such as the auxiliary backlog
			// ledger must not observe completion before the newest content is sent.
			const waiters = previous?.waiters ?? [];
			if (close) {
				// The close supersedes unsent touches: their content is never sent.
				for (const waiter of waiters) waiter.stale = true;
				queue!.closing = true;
			}
			// #3481: last-READ-wins. An entry read before the pending one does not
			// replace it; its caller waits on the newer send and learns it was stale.
			// #3544: nor does one read before the content this path last sent. The
			// runner drops it, and with it the unstamped touch it would replace.
			const lastSent = this.sentReadStamps.get(normalizedPath);
			const before = (a: number | undefined, b: number | undefined) =>
				a !== undefined && b !== undefined && a < b;
			const stale =
				previous !== undefined &&
				(saveOnly ||
					before(readStamp, previous.readStamp) ||
					before(readStamp, lastSent));
			// #3544: a pending stamp older than the last send belongs to bytes the
			// runner drops; an unstamped replacement must not inherit it.
			const heldStamp = before(previous?.readStamp, lastSent)
				? undefined
				: previous?.readStamp;
			waiters.push({ resolve, reject, stale });
			queue!.pending = {
				closeFirst: closeFirst ?? previous?.closeFirst,
				run: stale ? previous!.run : run,
				saveOnly: stale ? previous!.saveOnly : saveOnly,
				waiters,
				// A save-only entry coalesces no content send.
				coalescedCount:
					(previous?.coalescedCount ?? 0) + (previous && !saveOnly ? 1 : 0),
				saved: saved || previous?.saved === true,
				// An explicit save in either entry keeps its notification request.
				onlyIfOwed:
					onlyIfOwed &&
					(previous === undefined || previous.onlyIfOwed === true),
				// An unstamped replacement cannot say how old its bytes are; keeping the
				// pending stamp keeps an older read arriving next out (#3481 round 1).
				// A close carries no content, so it never inherits a stamp: the
				// runner's stale-read drop must not drop the didClose (#3477).
				readStamp: close
					? undefined
					: stale
						? previous!.readStamp
						: (readStamp ?? heldStamp),
			};
			if (queue!.running) return;
			queue!.running = true;
			// Let same-turn callers replace the unwritten entry before the runner
			// invokes the transport. Different path queues still start independently.
			void Promise.resolve().then(async () => {
				try {
					for (;;) {
						const next = queue!.pending;
						if (!next) break;
						queue!.pending = undefined;
						queue!.active = next;
						// Read before the close, which drops the stamp: a read older than
						// the last send stays stale after it (#6538).
						const lastSent = this.sentReadStamps.get(normalizedPath);
						// #6538: first, so no drop or send below can skip the close.
						if (next.closeFirst) await next.closeFirst();
						// #3481: an entry read before the content this path last sent
						// would replace newer bytes with older ones. Drop it; its
						// callers resolve without claiming a send.
						if (
							next.readStamp !== undefined &&
							lastSent !== undefined &&
							next.readStamp < lastSent
						) {
							// #3405: the save still happened. The server holds newer bytes,
							// so the save goes out for the document it holds.
							if (next.saved) await saveHeld();
							for (const waiter of next.waiters)
								waiter.resolve({ content: false, save: "none" });
							continue;
						}
						// An unstamped send (a warm-up, an explicit query) cannot say how
						// old its bytes are, so it leaves the last stamp in place.
						if (next.readStamp !== undefined)
							this.sentReadStamps.set(normalizedPath, next.readStamp);
						try {
							const raw = await next.run(
								next.coalescedCount,
								next.saved,
								next.onlyIfOwed,
							);
							const delivery: NotifyDelivery =
								typeof raw === "boolean"
									? { content: raw, save: "none" }
									: raw === undefined
										? { content: true, save: "none" }
										: raw;
							for (const waiter of next.waiters)
								waiter.resolve(
									waiter.stale ? { content: false, save: "none" } : delivery,
								);
						} catch (error) {
							for (const waiter of next.waiters) waiter.reject(error);
						}
					}
				} finally {
					queue!.active = undefined;
					queue!.running = false;
					if (
						!queue!.pending &&
						this.notifyChangeQueues.get(normalizedPath) === queue
					) {
						this.notifyChangeQueues.delete(normalizedPath);
					}
				}
			});
		});
	}

	/** Drop unwritten document notifications when a client is torn down. */
	cancel(): void {
		for (const queue of this.notifyChangeQueues.values()) {
			// Never sent: not a landed write, so `touchFile` records nothing for it.
			for (const waiter of queue.pending?.waiters ?? [])
				waiter.resolve({ content: false, save: "none" });
			queue.pending = undefined;
		}
		this.notifyChangeQueues.clear();
	}
}
