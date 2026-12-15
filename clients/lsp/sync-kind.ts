/**
 * LSP `textDocument/didChange` sync-kind negotiation (#1669).
 *
 * A server advertises how it wants document changes described via
 * `ServerCapabilities.textDocumentSync`, either as a bare
 * `TextDocumentSyncKind` number (the legacy pre-3.0 shape) or as a
 * `TextDocumentSyncOptions` object whose `change` field carries the kind.
 * pi-lens always sent a single whole-document `{ text }` change event — valid
 * for `Full` (1) and harmless for `None` (0, since the server ignores content
 * changes entirely), but out of spec for `Incremental` (2): an
 * Incremental-only server expects every change event to carry a `range`.
 *
 * This module is the pure negotiation core, mirroring `position-encoding.ts`'s
 * shape: read the kind from the server's `initialize` reply, defaulting to
 * `Full` when the server doesn't advertise one — the same shape pi-lens has
 * always sent, so an unrecognized/absent value never regresses `Full`/`None`
 * behavior.
 */

export type TextDocumentSyncKind = 0 | 1 | 2;

export const TEXT_DOCUMENT_SYNC_KIND_FULL: TextDocumentSyncKind = 1;
export const TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL: TextDocumentSyncKind = 2;

function isSyncKind(value: unknown): value is TextDocumentSyncKind {
	return value === 0 || value === 1 || value === 2;
}

/**
 * The `change` sync kind the server negotiated, read from its `initialize`
 * reply. Defaults to `Full` (pi-lens's historical always-whole-document
 * behavior) when the server omits `textDocumentSync` entirely, or advertises
 * a shape/value this function doesn't recognize.
 */
export function negotiateSyncKind(
	serverCapabilities: unknown,
): TextDocumentSyncKind {
	const sync = (
		serverCapabilities as { textDocumentSync?: unknown } | null | undefined
	)?.textDocumentSync;
	// Legacy shape: the whole field IS the kind.
	if (isSyncKind(sync)) return sync;
	// 3.0+ shape: `TextDocumentSyncOptions.change`.
	if (sync && typeof sync === "object") {
		const change = (sync as { change?: unknown }).change;
		if (isSyncKind(change)) return change;
	}
	return TEXT_DOCUMENT_SYNC_KIND_FULL;
}

/**
 * #3405: the `save` half of the same `TextDocumentSyncOptions` object.
 *
 * `ServerCapabilities.textDocumentSync.save` is `boolean | SaveOptions`, and
 * upstream states the rule this module has to encode: "If present save
 * notifications are sent to the server. If omitted the notification should not
 * be sent." (`microsoft/vscode-languageserver-node@4f782ce`
 * `protocol/src/common/protocol.ts:1751-1755`). `SaveOptions.includeText` — "The
 * client is supposed to include the content on save." (`:1038-1043`) — decides
 * whether the notification carries the document text.
 *
 * `undefined` therefore means "this server did not ask for didSave", and is
 * returned for the legacy bare-number `textDocumentSync` shape too: that shape
 * carries a change kind and nothing else, so it declares no save. Fail-closed is
 * the safe default here for the same reason #278 made the client capability set
 * complete: a notification a server never advertised is one it may not have a
 * handler for.
 */
export interface TextDocumentSaveOptions {
	/** Send the document text with `textDocument/didSave`. */
	includeText: boolean;
}

export interface NegotiateSaveOptionsTraits {
	/**
	 * #6173: the server's wait-strategy row says its answer to a `didChange`
	 * arrives only via a following `didSave`
	 * (`changeAnsweredOnSave`, clients/lsp/wait-policy/strategies.ts),
	 * measured against the real binary. Only the legacy bare-number shape
	 * gets the override: that shape cannot express save options at all, so
	 * the measured trait is the server's only way to declare one. The object
	 * shape CAN express it, so an omitted or refused `save` there still
	 * fails closed. The caller reads the trait through
	 * `getStrategy(serverId, launchVariant)`, so a command-override launch
	 * (trait reset) never receives the exception; an object-shaped
	 * declaration from such a binary is still honored below.
	 *
	 * Deliberately NOT `rescansOnSave`: that trait is publication counting
	 * (a save brings one MORE publication than the send's own), and letting
	 * it grant negotiation re-conflates permission with expectation (#6173
	 * r2, fallow's save answers its own send).
	 */
	readonly changeAnsweredOnSave?: boolean | undefined;
}

export function negotiateSaveOptions(
	serverCapabilities: unknown,
	traits?: NegotiateSaveOptionsTraits,
): TextDocumentSaveOptions | undefined {
	const sync = (
		serverCapabilities as { textDocumentSync?: unknown } | null | undefined
	)?.textDocumentSync;
	if (isSyncKind(sync)) {
		return traits?.changeAnsweredOnSave === true
			? { includeText: false }
			: undefined;
	}
	if (!sync || typeof sync !== "object") return undefined;
	const save = (sync as { save?: unknown }).save;
	if (save === true) return { includeText: false };
	if (save && typeof save === "object") {
		return {
			includeText: (save as { includeText?: unknown }).includeText === true,
		};
	}
	return undefined;
}
