/**
 * What a language server was last sent for each document (#6758): the one
 * answer to "which bytes does this server hold?". The records and the
 * Incremental-text budget are private; callers read a record through
 * {@link OpenDocuments.sent} and change it through the methods here.
 */

import { incrementDegradationCount } from "../degradation-ledger.js";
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

export class OpenDocuments {
	/** The per-file order of the sends that change these documents. */
	readonly queue = new DocumentNotifyQueues();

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

	/** #2065: the close of a document drops its record and its text. */
	forget(normalizedPath: string): void {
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
