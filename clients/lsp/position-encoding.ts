/**
 * LSP position-encoding negotiation (#269).
 *
 * LSP positions are `(line, character)` where `character` is an offset into the
 * line measured in code units of the negotiated `positionEncoding`. The pre-3.17
 * default — and what callers hand us — is UTF-16. LSP 3.17 lets a server pick a
 * different encoding via `ServerCapabilities.positionEncoding`; some servers
 * (rust-analyzer ≥ 2024, recent gopls) prefer UTF-8. If we keep sending UTF-16
 * offsets to a UTF-8 server, every `character` past a multibyte glyph on the
 * line is wrong, and navigation silently lands on the wrong column.
 *
 * This module is the pure core: pick the encoding from the server's reply, and
 * translate a UTF-16 character offset to the negotiated encoding using the
 * line's text. UTF-16 is the identity (and the hot path — no work, no I/O).
 */

export type PositionEncoding = "utf-8" | "utf-16" | "utf-32";

/** Encodings we advertise to servers, in preference order (UTF-16 first to keep
 *  the historical default unless a server explicitly wants otherwise). */
export const ADVERTISED_POSITION_ENCODINGS: readonly PositionEncoding[] = [
	"utf-16",
	"utf-8",
];

/**
 * The encoding the server will use, read from its initialize reply. Defaults to
 * UTF-16 when the server doesn't advertise one (pre-3.17 behaviour). An
 * unrecognised value also falls back to UTF-16 — safer than guessing.
 */
export function negotiatePositionEncoding(
	serverCapabilities: unknown,
): PositionEncoding {
	const raw = (
		serverCapabilities as { positionEncoding?: unknown } | null | undefined
	)?.positionEncoding;
	if (raw === "utf-8" || raw === "utf-16" || raw === "utf-32") return raw;
	return "utf-16";
}

/**
 * Convert a UTF-16 character offset within `lineText` to the negotiated
 * encoding's offset. UTF-16 is the identity. UTF-8 counts bytes; UTF-32 counts
 * Unicode code points. An offset past the end of the line is clamped to the
 * line length (in the source UTF-16 units) before conversion.
 */
export function convertCharacterOffset(
	encoding: PositionEncoding,
	lineText: string,
	utf16Character: number,
): number {
	if (encoding === "utf-16") return utf16Character;
	if (utf16Character <= 0) return 0;
	// Slice in UTF-16 units (JS string semantics), then re-measure the prefix in
	// the target encoding's units.
	const clamped = Math.min(utf16Character, lineText.length);
	const prefix = lineText.slice(0, clamped);
	if (encoding === "utf-8") return Buffer.byteLength(prefix, "utf8");
	// utf-32: number of Unicode code points (spread iterates by code point).
	return [...prefix].length;
}

/**
 * The inverse of {@link convertCharacterOffset}: a character offset in the
 * negotiated encoding (what the server sent) translated to the UTF-16 offset
 * pi-lens consumers read. Inbound diagnostic ranges use it once, at ingest
 * (#6233, the POSITION_ENCODING spec rule: positions in BOTH directions use
 * the encoding the server chose).
 *
 * UTF-16 is the identity (the hot path — no work, no I/O). Unlike the edit
 * path, which throws on an offset that is not a code-point boundary, this is
 * total and clamps: an offset past the end of the line clamps to the line's
 * UTF-16 length, and a UTF-8 offset inside a multi-byte sequence clamps down
 * to the code point that contains it. A malformed inbound offset therefore
 * degrades to the nearest honest column instead of dropping the finding or
 * failing the ingest.
 */
export function characterOffsetFromEncoding(
	encoding: PositionEncoding,
	lineText: string,
	encodingCharacter: number,
): number {
	if (encoding === "utf-16") return encodingCharacter;
	if (encodingCharacter <= 0) return 0;
	if (encoding === "utf-8") {
		const buffer = Buffer.from(lineText, "utf8");
		// Clamp into the line, then walk back over continuation bytes (10xxxxxx)
		// to the start of the code point containing the offset, so a
		// mid-sequence offset lands on that code point's UTF-16 start.
		let target = Math.min(encodingCharacter, buffer.length);
		while (target > 0 && ((buffer[target] ?? 0) & 0xc0) === 0x80) target -= 1;
		// The prefix now ends on a code-point boundary, so the decode is
		// lossless and its length is the UTF-16 offset.
		return buffer.toString("utf8", 0, target).length;
	}
	// utf-32: the offset counts code points; walk that many code points and
	// report the UTF-16 length of the prefix. A lone high surrogate without a
	// low partner is one code unit (the string holds what it holds).
	let seen = 0;
	let offset = 0;
	while (offset < lineText.length && seen < encodingCharacter) {
		const code = lineText.charCodeAt(offset);
		const next =
			offset + 1 < lineText.length ? lineText.charCodeAt(offset + 1) : 0;
		const isPair =
			code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
		offset += isPair ? 2 : 1;
		seen += 1;
	}
	return offset;
}
