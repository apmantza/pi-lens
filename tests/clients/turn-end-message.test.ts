import { describe, expect, it } from "vitest";
import { TurnEndMessage } from "../../clients/turn-end/message.js";

// Recurrence (#4617, #4954, #6758): a part reached the message without saying
// what it speaks for, and a turn that wrote no file read as historical.
describe("TurnEndMessage", () => {
	it("refuses a part that does not say what it speaks for", () => {
		const message = new TurnEndMessage("/repo", undefined);
		// @ts-expect-error speaksFor is required
		const add = () => message.addPart("advisory", { text: "undeclared" });
		expect(add).toBeTypeOf("function");
	});

	// Two producers can word one text; the stamp sees one of it, and carried
	// evidence must not be upgraded by a later part of this turn (#4617 F3).
	it("keeps carried evidence when an equal text is added for this turn", () => {
		const message = new TurnEndMessage("/repo", undefined);
		message.addPart("advisory", {
			text: "same",
			speaksFor: { noFile: "carried" },
		});
		message.addPart("advisory", {
			text: "same",
			speaksFor: { noFile: "this-turn" },
		});
		expect(message.speaksFor("same").noFile).toBe("carried");
	});
});
