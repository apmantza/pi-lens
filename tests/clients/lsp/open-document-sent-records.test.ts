/**
 * The sent-content owner's two record rules no client-level test pinned
 * (#6758 slice 9a: neutering either stayed green).
 */
import { describe, expect, it } from "vitest";
import { OpenDocuments } from "../../../clients/lsp/open-documents.js";

const KEY = "/repo/a.ts";

function send(documents: OpenDocuments, version: number, text: string): void {
	documents.noteSent("x", 1, "utf-16", KEY, version, text, "hash-" + text, {
		index: 0,
		start: 0,
	});
}

describe("OpenDocuments sent records", () => {
	// Recurrence: #6676 r7. A save receipt carried across an unsaved round trip
	// made an owed save for the restored bytes read as done.
	it("drops a save receipt once other bytes were sent", () => {
		const documents = new OpenDocuments();
		send(documents, 0, "A");
		documents.noteSaved(documents.sent(KEY)!);
		send(documents, 1, "B");
		send(documents, 2, "A");
		expect(documents.sent(KEY)?.savedHash).toBeUndefined();
	});

	// Recurrence: #6218. Marking the record of another version as unanswered
	// holds a later save for a publish that never comes.
	it("marks only the named version as awaiting its answer", () => {
		const documents = new OpenDocuments();
		send(documents, 2, "A");
		documents.noteChangeUnanswered(KEY, 1);
		expect(documents.sent(KEY)?.changeUnanswered).toBeUndefined();
		documents.noteChangeUnanswered(KEY, 2);
		expect(documents.sent(KEY)?.changeUnanswered).toBe(true);
	});
});
