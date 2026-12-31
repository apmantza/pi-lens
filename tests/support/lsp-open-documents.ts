/**
 * The one test-only way into {@link OpenDocuments}' private records (#6758),
 * for tests that seed a record or read what production code may not.
 */
import type { LSPClientState } from "../../clients/lsp/client.js";
import type { SentDocument } from "../../clients/lsp/open-documents.js";

interface PendingEntry {
	saved: boolean;
	coalescedCount: number;
	waiters: unknown[];
}

export interface OpenDocumentRecords {
	documentContentHashes: Map<
		string,
		{ -readonly [K in keyof SentDocument]: SentDocument[K] }
	>;
	incrementalTextRetainedEntries: number;
	incrementalTextRetainedBytes: number;
	incrementalTextBearingPaths: Set<string>;
	openDocuments: Set<string>;
	openDocumentUris: Map<string, string>;
	documentVersions: Map<string, number>;
	documentOpenedAt: Map<string, number>;
	closedDocuments: Set<string>;
	pendingOpens: Set<string>;
	queue: {
		notifyChangeQueues: Map<
			string,
			{
				active: PendingEntry | undefined;
				pending?: PendingEntry;
				running: boolean;
			}
		>;
		sentReadStamps: Map<string, number>;
	};
}

export function openDocumentRecords(
	state: LSPClientState,
): OpenDocumentRecords {
	return state.documents as unknown as OpenDocumentRecords;
}
