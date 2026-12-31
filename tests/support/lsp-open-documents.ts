/**
 * The one test-only way into {@link OpenDocuments}' private records (#6758),
 * for tests that seed a record or read what production code may not.
 */
import type { LSPClientState } from "../../clients/lsp/client.js";
import type { SentDocument } from "../../clients/lsp/open-documents.js";

export interface OpenDocumentRecords {
	documentContentHashes: Map<
		string,
		{ -readonly [K in keyof SentDocument]: SentDocument[K] }
	>;
	incrementalTextRetainedEntries: number;
	incrementalTextRetainedBytes: number;
	incrementalTextBearingPaths: Set<string>;
}

export function openDocumentRecords(
	state: LSPClientState,
): OpenDocumentRecords {
	return state.documents as unknown as OpenDocumentRecords;
}
