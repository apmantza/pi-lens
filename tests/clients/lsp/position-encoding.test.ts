/**
 * #269 — position-encoding negotiation core. Verifies we pick the server's
 * encoding correctly and translate UTF-16 character offsets to UTF-8 (byte) and
 * UTF-32 (code-point) offsets using the line text. UTF-16 must be the identity.
 */

import { describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import * as fc from "fast-check";
import {
	ADVERTISED_POSITION_ENCODINGS,
	codeActionWireRange,
	characterOffsetFromEncoding,
	convertCharacterOffset,
	ingestHoverResult,
	ingestLspDiagnostics,
	negotiatePositionEncoding,
	type PositionEncoding,
	type RangeSource,
	toWireDiagnostics,
	toWirePosition,
} from "../../../clients/lsp/position-encoding.js";

describe("negotiatePositionEncoding (#269)", () => {
	it("returns the server's advertised encoding", () => {
		expect(negotiatePositionEncoding({ positionEncoding: "utf-8" })).toBe(
			"utf-8",
		);
		expect(negotiatePositionEncoding({ positionEncoding: "utf-16" })).toBe(
			"utf-16",
		);
		expect(negotiatePositionEncoding({ positionEncoding: "utf-32" })).toBe(
			"utf-32",
		);
	});

	it("defaults to utf-16 when absent, null, or unrecognised", () => {
		expect(negotiatePositionEncoding(undefined)).toBe("utf-16");
		expect(negotiatePositionEncoding(null)).toBe("utf-16");
		expect(negotiatePositionEncoding({})).toBe("utf-16");
		expect(negotiatePositionEncoding({ positionEncoding: "latin1" })).toBe(
			"utf-16",
		);
	});

	it("advertises utf-16 first (preserve the historical default)", () => {
		expect(ADVERTISED_POSITION_ENCODINGS[0]).toBe("utf-16");
		expect(ADVERTISED_POSITION_ENCODINGS).toContain("utf-8");
	});
});

describe("convertCharacterOffset (#269)", () => {
	it("is the identity for utf-16", () => {
		expect(convertCharacterOffset("utf-16", "café", 4)).toBe(4);
		expect(convertCharacterOffset("utf-16", "a😀b", 3)).toBe(3);
	});

	it("converts utf-16 offsets to utf-8 byte offsets across a multibyte glyph", () => {
		// "café": é is 1 UTF-16 unit but 2 UTF-8 bytes.
		expect(convertCharacterOffset("utf-8", "café", 3)).toBe(3); // before é
		expect(convertCharacterOffset("utf-8", "café", 4)).toBe(5); // after é
		// ASCII-only is unchanged.
		expect(convertCharacterOffset("utf-8", "const x = 1", 6)).toBe(6);
	});

	it("handles surrogate pairs for utf-8 (emoji = 2 UTF-16 units, 4 bytes)", () => {
		// "a😀b": offset of 'b' is 3 in UTF-16, 5 in UTF-8.
		expect(convertCharacterOffset("utf-8", "a😀b", 3)).toBe(5);
	});

	it("converts to utf-32 code-point offsets", () => {
		// "a😀b": 'b' is at UTF-16 offset 3 but code-point offset 2.
		expect(convertCharacterOffset("utf-32", "a😀b", 3)).toBe(2);
	});

	it("clamps an offset past the end of the line and floors at zero", () => {
		expect(convertCharacterOffset("utf-8", "café", 99)).toBe(5); // whole line
		expect(convertCharacterOffset("utf-8", "café", 0)).toBe(0);
		expect(convertCharacterOffset("utf-8", "café", -3)).toBe(0);
	});
});

describe("characterOffsetFromEncoding (#6233 — the inbound inverse)", () => {
	it("is the identity for utf-16", () => {
		expect(characterOffsetFromEncoding("utf-16", "café", 4)).toBe(4);
		expect(characterOffsetFromEncoding("utf-16", "a\u{1F600}b", 3)).toBe(3);
	});

	it("converts utf-8 byte offsets back to UTF-16 across a multibyte glyph", () => {
		// "café": é is 1 UTF-16 unit but 2 UTF-8 bytes.
		expect(characterOffsetFromEncoding("utf-8", "café", 5)).toBe(4); // after é
		expect(characterOffsetFromEncoding("utf-8", "café", 3)).toBe(3); // before é
		// "a\u{1F600}b": 'b' is at UTF-16 offset 3, UTF-8 byte 5.
		expect(characterOffsetFromEncoding("utf-8", "a\u{1F600}b", 5)).toBe(3);
	});

	it("clamps a mid-sequence utf-8 offset to the code point that contains it", () => {
		// Byte 2 of "a\u{1F600}b" is inside the emoji (bytes 1-4); the code
		// point starts at byte 1 = UTF-16 offset 1.
		expect(characterOffsetFromEncoding("utf-8", "a\u{1F600}b", 2)).toBe(1);
		// Byte 3 is also inside it.
		expect(characterOffsetFromEncoding("utf-8", "a\u{1F600}b", 3)).toBe(1);
	});

	it("clamps past the end of the line and floors at zero", () => {
		expect(characterOffsetFromEncoding("utf-8", "café", 99)).toBe(4);
		expect(characterOffsetFromEncoding("utf-8", "", 5)).toBe(0);
		expect(characterOffsetFromEncoding("utf-8", "café", 0)).toBe(0);
		expect(characterOffsetFromEncoding("utf-8", "café", -3)).toBe(0);
	});

	it("converts utf-32 code-point offsets back to UTF-16", () => {
		// "a\u{1F600}b": code-point offset 2 ('b') is UTF-16 offset 3.
		expect(characterOffsetFromEncoding("utf-32", "a\u{1F600}b", 2)).toBe(3);
		expect(characterOffsetFromEncoding("utf-32", "café", 4)).toBe(4);
		expect(characterOffsetFromEncoding("utf-32", "a\u{1F600}b", 99)).toBe(4);
	});

	it("round-trips every code-point boundary of a generated line", async () => {
		// The inverse must return exactly the offset the outbound conversion
		// produced, for every code-point boundary of every generated line.
		await fc.assert(
			fc.asyncProperty(
				fc.string({ minLength: 0, maxLength: 40 }),
				fc.constantFrom("utf-8", "utf-32"),
				(line, encoding) => {
					let utf16 = 0;
					for (const ch of line) {
						const wire = convertCharacterOffset(encoding, line, utf16);
						expect(characterOffsetFromEncoding(encoding, line, wire)).toBe(
							utf16,
						);
						utf16 += ch.length;
					}
					const endWire = convertCharacterOffset(encoding, line, line.length);
					expect(characterOffsetFromEncoding(encoding, line, endWire)).toBe(
						line.length,
					);
				},
			),
		);
	});
});

// Recurrence (#6233): a UTF-8 server's offsets converted against text it never
// saw, or a UTF-16 server paying for a conversion it does not need.
describe("conversion against the sent text (#6233)", () => {
	const file = "/project/a.ts";
	const source = (
		positionEncoding: PositionEncoding,
		sent?: { version: number; hash: string; text: string },
	): RangeSource => ({
		positionEncoding,
		documents: {
			sent: (key: string) =>
				sent && key === normalizeMapKey(file) ? sent : undefined,
		},
	});
	const diagnostic = () => ({
		severity: 1 as const,
		message: "m",
		range: {
			start: { line: 0, character: 3 },
			end: { line: 0, character: 3 },
		},
	});
	const sent = { version: 2, hash: "h", text: "é = 1" };

	it("leaves a UTF-16 server's answers alone and records nothing", async () => {
		resetDegradationLedger();
		const utf16 = source("utf-16");
		const row = diagnostic();
		const ingested = ingestLspDiagnostics(utf16, file, [row]);
		expect(ingested).toEqual({ diagnostics: [row], missing: [] });
		const hover = { contents: "c", range: row.range };
		expect(ingestHoverResult(utf16, file, hover)).toBe(hover);
		expect(codeActionWireRange(utf16, file, [], 0, 3, 0, 3)).toEqual(row.range);
		expect(await toWirePosition(utf16, file, 0, 3)).toEqual(row.range.start);
		expect(getDegradationSummary()).toEqual([]);
	});

	it("converts only against the answered version of the sent text", () => {
		const utf8 = source("utf-8", sent);
		const current = ingestLspDiagnostics(utf8, file, [diagnostic()], 2);
		expect(current.diagnostics[0]?.range.start.character).toBe(2);
		const older = ingestLspDiagnostics(utf8, file, [diagnostic()], 1);
		expect(older.diagnostics[0]?.range.start.character).toBe(3);
		expect(older.missing).toHaveLength(1);
	});

	it("keeps the stored range when the text it was measured on was replaced", () => {
		const [row] = ingestLspDiagnostics(source("utf-8", sent), file, [
			diagnostic(),
		]).diagnostics;
		const replaced = source("utf-8", { ...sent, hash: "other" });
		expect(toWireDiagnostics(replaced, [row!])[0]).toBe(row);
	});
});
