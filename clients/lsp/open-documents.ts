/**
 * What a language server was told about each file (#6758): which documents
 * are open and under which URI and version, and which bytes each was last
 * sent. The records are private; callers ask through the methods here and
 * change them through the transitions of the open, change and close sends.
 */

import { emitBounded } from "../bounded-telemetry.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "../degradation-ledger.js";
import { DocumentNotifyQueues } from "./document-notify-queue.js";
import { type LastLinePosition, scanDocumentContent } from "./content-scan.js";
import { convertCharacterOffset } from "./position-encoding.js";
import { TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL } from "./sync-kind.js";
import type { PositionEncoding } from "./position-encoding.js";

/** #2065: bound both the path count and UTF-16 heap represented by retained
 * Incremental-sync text. The map keeps the newest sent paths when evicting. */
export const MAX_INCREMENTAL_TEXT_RETAINED_ENTRIES = 128;
export const MAX_INCREMENTAL_TEXT_RETAINED_BYTES = 64 * 1024 * 1024;

/** Retain the sent content record for Incremental sync and for any server
 *  whose positionEncoding is not UTF-16 (#6233 position conversion). */
function retainsSentText(
	syncKind: number | undefined,
	positionEncoding: PositionEncoding,
): boolean {
	return (
		syncKind === TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL ||
		positionEncoding !== "utf-16"
	);
}

/**
 * #1095: the exact content fingerprint of the LAST didOpen/didChange payload
 * we sent for a path, tagged with the document version it was sent as.
 * Captured at SEND time on in-memory content (never a disk read on the
 * notification path) so a later `publishDiagnostics` echoing that version can
 * bind its diagnostics to the content they were computed against.
 *
 * #1669: `text` additionally retains that same payload's full content, for
 * Incremental sync and for any non-UTF-16 server (to convert positions against
 * the exact bytes sent, #6233). Full/None UTF-16 servers never populate it.
 *
 * #2066: `lastLine` is where that same send's `scanDocumentContent` pass left
 * the end of `text`. It travels with `text` and only with `text`: the eviction
 * rewrite drops both together.
 */
interface SentState {
	version: number;
	hash: string;
	/** Last successful didSave, owned by this document lifetime. */
	savedHash?: string | undefined;
	/** #3601: `Date.now()` when a send last CHANGED this document's bytes
	 *  on the server (a re-send of the same bytes keeps it), so a caller
	 *  can tell whether the server's copy changed after a request it made. */
	changedAtMs?: number | undefined;
	/** #3827: `Date.now()` of the FIRST send in this record's life (a
	 *  re-send and a change keep it; a close drops the record). A caller
	 *  that asks what the server held at an earlier instant reads it to
	 *  tell a file this client first opened after that instant: the
	 *  server's copy then was not this client's send. */
	openedAtMs?: number | undefined;
	/** #3827 verify r2: the hash of that first send's bytes, kept with
	 *  `openedAtMs`. A record whose `hash` differs from it changed after
	 *  its first send, which the first send's own stamp cannot show. */
	openedHash?: string | undefined;
	/** #6369: `Date.now()` of this record's didOpen or didChange; an
	 *  auxiliary's answer allowance is counted from it. */
	sentAtMs?: number | undefined;
	text?: string;
	lastLine?: LastLinePosition;
	/** #6218: set only for a `didSaveOvertakesChange` server: this
	 *  record's send was a didChange, and no publish stamped with its
	 *  version has arrived yet. Only then can a save overtake the change;
	 *  a didOpen and its save answer right at once. A new send writes a
	 *  new record. */
	changeUnanswered?: boolean | undefined;
	/** #6218: a save held for a `didSaveOvertakesChange` server while
	 *  {@link changeUnanswered}. A send of other bytes or a close drops it. */
	heldSave?: { uri: string; content: string | undefined } | undefined;
}

export type SentDocument = Readonly<SentState>;

/**
 * #5700: the cap's didClose failed for a reason other than a closed stream
 * (`safeSendNotification` rethrows only those). The document stays open, so
 * the next open past the cap retries it. The first failure per server is
 * logged; the ledger counts the rest under `<server id>:close-failed`.
 */
function recordCapCloseFailure(
	serverId: string,
	victim: string,
	err: unknown,
): void {
	emitBounded(
		"lsp_open_document_cap_close_failed",
		`${serverId}:close-failed`,
		{
			filePath: victim,
			durationMs: 0,
			metadata: { serverId, reason: String(err) },
		},
		{
			ledgerKind: "lsp-open-document-cap-close-failed",
			risingEdgePer: "identity",
			reason: "a didClose past the cap failed; the document stays open",
		},
	);
}

export class OpenDocuments {
	/** The per-file order of the sends that change these documents. */
	readonly queue = new DocumentNotifyQueues();

	/** Open at the server, least recently sent first (#5700). */
	private readonly openDocuments = new Set<string>();
	/** Original URI spelling for each open document; path keys are normalized. */
	private readonly openDocumentUris = new Map<string, string>();
	private readonly documentVersions = new Map<string, number>();
	private readonly documentOpenedAt = new Map<string, number>();
	/** Paths closed during this client lifetime; late publishes are dropped. */
	private readonly closedDocuments = new Set<string>();
	private readonly pendingOpens = new Set<string>();
	/**
	 * #5700: the registry's open-document cap for this client
	 * (`getLspOpenDocumentCap`). Absent: no cap (a client built outside the
	 * registry).
	 */
	private readonly openDocumentCap: number | undefined;
	/** #5700: cap closes queued and not yet run, so a second open landing
	 *  before they drain does not close more than the excess. */
	private budgetClosesQueued = 0;

	constructor(openDocumentCap?: number) {
		this.openDocumentCap = openDocumentCap;
	}

	/** The version last used for each path of this document lifetime. */
	readonly versions = {
		get: (normalizedPath: string): number | undefined =>
			this.documentVersions.get(normalizedPath),
	};

	versionedPaths(): Iterable<string> {
		return this.documentVersions.keys();
	}

	isOpen(normalizedPath: string): boolean {
		return this.openDocuments.has(normalizedPath);
	}

	/** Open, or with its first didOpen still to land. */
	isOpenOrOpening(normalizedPath: string): boolean {
		return this.isOpen(normalizedPath) || this.pendingOpens.has(normalizedPath);
	}

	/** A copy, least recently sent first. */
	openPaths(): string[] {
		return [...this.openDocuments];
	}

	uri(normalizedPath: string): string | undefined {
		return this.openDocumentUris.get(normalizedPath);
	}

	openedAt(normalizedPath: string): number | undefined {
		return this.documentOpenedAt.get(normalizedPath);
	}

	wasClosed(normalizedPath: string): boolean {
		return this.closedDocuments.has(normalizedPath);
	}

	/** The first didOpen of a path is about to be sent, at version 0. */
	beginOpen(normalizedPath: string): void {
		this.pendingOpens.add(normalizedPath);
		this.startLifetime(normalizedPath, 0);
	}

	/** That didOpen has been written, or has failed. */
	opened(normalizedPath: string, uri: string): void {
		this.pendingOpens.delete(normalizedPath);
		this.reopened(normalizedPath, uri);
		this.closedDocuments.delete(normalizedPath);
	}

	/** The version of a resync, which also makes the path the most recent. */
	nextVersion(normalizedPath: string): number {
		const version = (this.documentVersions.get(normalizedPath) ?? 0) + 1;
		this.documentVersions.set(normalizedPath, version);
		if (this.openDocuments.delete(normalizedPath))
			this.openDocuments.add(normalizedPath);
		return version;
	}

	/** A resync closed the document and is about to open it at `version`. */
	beginReopen(normalizedPath: string, version: number): void {
		this.openDocuments.delete(normalizedPath);
		this.openDocumentUris.delete(normalizedPath);
		this.startLifetime(normalizedPath, version);
	}

	reopened(normalizedPath: string, uri: string): void {
		this.openDocuments.add(normalizedPath);
		this.openDocumentUris.set(normalizedPath, uri);
	}

	private startLifetime(normalizedPath: string, version: number): void {
		this.documentVersions.set(normalizedPath, version);
		this.documentOpenedAt.set(normalizedPath, Date.now());
	}

	/** A close of a path that is not open: still closed for this client. */
	markClosed(normalizedPath: string): void {
		this.closedDocuments.add(normalizedPath);
	}

	/**
	 * The didClose left. The versions and the sent record stay until
	 * {@link forget}: the caller still counts this lifetime's sends.
	 */
	closedAtServer(normalizedPath: string): void {
		this.openDocuments.delete(normalizedPath);
		this.closedDocuments.add(normalizedPath);
		this.openDocumentUris.delete(normalizedPath);
	}

	/** The client is torn down: nothing is open and nothing more is sent. */
	closeAll(): void {
		this.pendingOpens.clear();
		this.openDocuments.clear();
		this.openDocumentUris.clear();
		this.queue.cancel();
	}

	/**
	 * #5700: keep at most the cap's documents open on the server. Runs after
	 * an open lands and closes the least recently sent documents first.
	 *
	 * A document with a live notify queue (the one just opened, a queued
	 * touch, a close already queued) or a publish still `settling` is skipped:
	 * a queued close supersedes an unsent touch, and a settling publish is a
	 * wait in progress. `close` queues an ordinary entry on the document's own
	 * queue, not the rename close (which refuses later touches), so a touch
	 * that arrives after it opens the document again. The closed document's
	 * last findings stay in the cache, marked `closed` by `getAllDiagnostics`;
	 * publishes for it are dropped until it is open again.
	 */
	enforceCap(
		serverId: string,
		settling: (normalizedPath: string) => boolean,
		close: (normalizedPath: string) => Promise<unknown>,
	): void {
		const cap = this.openDocumentCap;
		if (cap === undefined) return;
		let excess = this.openDocuments.size - this.budgetClosesQueued - cap;
		if (excess <= 0) return;
		for (const victim of this.openDocuments) {
			if (excess <= 0) break;
			if (this.queue.busy(victim) || settling(victim)) continue;
			excess -= 1;
			this.budgetClosesQueued += 1;
			void close(victim)
				.catch((err: unknown) => recordCapCloseFailure(serverId, victim, err))
				.finally(() => {
					this.budgetClosesQueued -= 1;
				});
			recordDegradationOnce({
				kind: "lsp-open-document-cap",
				subject: serverId,
				reason: `closed the least recently sent documents past the cap of ${cap}; their last findings stay readable, marked closed, until the next touch opens them again`,
			});
		}
	}

	private readonly documentContentHashes = new Map<string, SentState>();
	/** #2065: full Incremental-sync text is an LRU-like bounded subset of the
	 * per-path content-binding map. The binding remains after text eviction. */
	private incrementalTextRetainedEntries = 0;
	private incrementalTextRetainedBytes = 0;
	/** #2065 fix round 1 F5: insertion-ordered set of paths that currently bear
	 * retained Incremental text, oldest first, so eviction finds the oldest
	 * text-bearing entry in O(1). Kept in lockstep with the `text` field. */
	private readonly incrementalTextBearingPaths = new Set<string>();

	/** The record of the last content sent for `normalizedPath`. */
	sent(normalizedPath: string): SentDocument | undefined {
		return this.documentContentHashes.get(normalizedPath);
	}

	/** Paths and UTF-16 bytes of retained text (the memory sample). */
	retention(): { entries: number; bytes: number } {
		return {
			entries: this.incrementalTextRetainedEntries,
			bytes: this.incrementalTextRetainedBytes,
		};
	}

	/**
	 * Record a send that left the process. `false` when a newer version is
	 * already recorded: the record stays and the skew is counted.
	 */
	noteSent(
		serverId: string,
		syncKind: number | undefined,
		positionEncoding: PositionEncoding,
		normalizedPath: string,
		version: number,
		content: string,
		hash: string,
		lastLine: LastLinePosition,
	): boolean {
		const previous = this.documentContentHashes.get(normalizedPath);
		if (previous && previous.version > version) {
			incrementDegradationCount({
				kind: "lsp-document-send-order",
				subject: `${serverId}:${normalizedPath}`,
				reason: `recorded version ${version} after newer version ${previous.version}`,
			});
			return false;
		}
		// #2065 fix round 1 F5: the path is rewritten below (and possibly
		// re-marked text-bearing), so drop the stale membership first: the
		// reinsert then lands at the END of the recency order.
		this.releaseText(normalizedPath, previous);
		// The reinsert keeps "most recently sent last" for anyone who walks it.
		this.documentContentHashes.delete(normalizedPath);
		this.documentContentHashes.set(normalizedPath, {
			version,
			hash,
			// #6676 r7: a save receipt belongs to the bytes as installed now. An
			// unsaved round trip away and back must not inherit the earlier save's
			// evidence, or an owed save for the restored bytes reads satisfied.
			savedHash: previous?.hash === hash ? previous.savedHash : undefined,
			// #6222 r6 (N7): a re-send of the same bytes still owes their held save.
			heldSave: previous?.hash === hash ? previous.heldSave : undefined,
			changedAtMs: previous?.hash === hash ? previous.changedAtMs : Date.now(),
			openedAtMs: previous?.openedAtMs ?? Date.now(),
			openedHash: previous === undefined ? hash : previous.openedHash,
			sentAtMs: Date.now(),
			...(retainsSentText(syncKind, positionEncoding) && {
				text: content,
				lastLine,
			}),
		});
		if (retainsSentText(syncKind, positionEncoding))
			this.retainText(normalizedPath, content);
		return true;
	}

	/** The end of a closed document's lifetime: version, read stamp, sent
	 *  record and (#2065) retained text. */
	forget(normalizedPath: string): void {
		this.documentVersions.delete(normalizedPath);
		this.documentOpenedAt.delete(normalizedPath);
		this.queue.forgetReadStamp(normalizedPath);
		this.releaseText(
			normalizedPath,
			this.documentContentHashes.get(normalizedPath),
		);
		this.documentContentHashes.delete(normalizedPath);
	}

	private releaseText(
		normalizedPath: string,
		entry: SentState | undefined,
	): void {
		if (entry?.text === undefined) return;
		this.incrementalTextRetainedEntries = Math.max(
			0,
			this.incrementalTextRetainedEntries - 1,
		);
		this.incrementalTextRetainedBytes = Math.max(
			0,
			this.incrementalTextRetainedBytes - entry.text.length * 2,
		);
		this.incrementalTextBearingPaths.delete(normalizedPath);
	}

	private retainText(normalizedPath: string, content: string): void {
		this.incrementalTextRetainedEntries += 1;
		this.incrementalTextRetainedBytes += content.length * 2;
		this.incrementalTextBearingPaths.add(normalizedPath);
		while (
			this.incrementalTextRetainedEntries >
				MAX_INCREMENTAL_TEXT_RETAINED_ENTRIES ||
			this.incrementalTextRetainedBytes > MAX_INCREMENTAL_TEXT_RETAINED_BYTES
		) {
			const oldestPath = this.incrementalTextBearingPaths.values().next().value;
			if (oldestPath === undefined) break;
			const binding = this.documentContentHashes.get(oldestPath);
			this.incrementalTextBearingPaths.delete(oldestPath);
			if (!binding || binding.text === undefined) continue;
			// #2066: `lastLine` is dropped here with the text it describes. The
			// #1095 version/hash binding is what must survive the strip, and with
			// it the save evidence (#4532 round 8 N1, shape 55): a landed save is
			// not part of the payload, so a rebuild without `savedHash` made the
			// next saved touch of the same bytes send a second didSave.
			// #6218 (verify r2 N1): `changeUnanswered` and `heldSave` are the held-save
			// record, not payload; a rebuild without them lost the held save or
			// let the next save overtake the change still in flight.
			this.documentContentHashes.set(oldestPath, {
				version: binding.version,
				hash: binding.hash,
				savedHash: binding.savedHash,
				changedAtMs: binding.changedAtMs,
				openedAtMs: binding.openedAtMs,
				openedHash: binding.openedHash,
				sentAtMs: binding.sentAtMs,
				changeUnanswered: binding.changeUnanswered,
				heldSave: binding.heldSave,
			});
			this.incrementalTextRetainedEntries = Math.max(
				0,
				this.incrementalTextRetainedEntries - 1,
			);
			this.incrementalTextRetainedBytes = Math.max(
				0,
				this.incrementalTextRetainedBytes - binding.text.length * 2,
			);
		}
	}

	/**
	 * #1669: the `contentChanges` array for a `textDocument/didChange`.
	 *
	 * Full/None (or unrecognized) sync kind: a single whole-document `{ text }`
	 * event. Incremental: a server registering Incremental-only expects every
	 * change event to carry a `range`, so send one ranged edit spanning the
	 * entire PREVIOUS document, computed from the text retained for this path.
	 * No retained text falls back to the whole-document shape, which self-heals
	 * on the next change.
	 */
	contentChanges(
		syncKind: number | undefined,
		positionEncoding: PositionEncoding,
		normalizedPath: string,
		content: string,
	): Array<{
		range?: {
			start: { line: number; character: number };
			end: { line: number; character: number };
		};
		text: string;
	}> {
		if (syncKind !== TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL) {
			return [{ text: content }];
		}
		const previous = this.documentContentHashes.get(normalizedPath);
		if (previous?.text === undefined) {
			return [{ text: content }];
		}
		const previousText = previous.text;
		// #2066: the send already scanned this text, so read where it left the
		// last line. Text without that position goes through the SAME scanner.
		const lastLine =
			previous.lastLine ?? scanDocumentContent(previousText).lastLine;
		const lastLineText = previousText.slice(lastLine.start);
		return [
			{
				range: {
					start: { line: 0, character: 0 },
					end: {
						line: lastLine.index,
						character: convertCharacterOffset(
							positionEncoding,
							lastLineText,
							lastLineText.length,
						),
					},
				},
				text: content,
			},
		];
	}

	/** #6218: a save owed to a change the server has not answered. */
	holdSave(
		entry: SentDocument,
		uri: string,
		content: string | undefined,
	): void {
		(entry as SentState).heldSave = { uri, content };
	}

	/** #6222 r5: the save going out consumes the held one. */
	takeHeldSave(entry: SentDocument): void {
		(entry as SentState).heldSave = undefined;
	}

	/** A didSave of `record`'s bytes left the process. */
	noteSaved(entry: SentDocument): void {
		(entry as SentState).savedHash = entry.hash;
	}

	/** #6218: the didChange of `version` waits for a publish. */
	noteChangeUnanswered(normalizedPath: string, version: number): void {
		const entry = this.documentContentHashes.get(normalizedPath);
		if (entry?.version === version) entry.changeUnanswered = true;
	}

	/** #6218: a publish stamped with `record`'s version arrived. */
	noteChangeAnswered(entry: SentDocument): void {
		(entry as SentState).changeUnanswered = false;
	}
}
