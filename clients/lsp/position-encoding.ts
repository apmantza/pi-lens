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

import type { ExtendsGapHolder } from "./watched-files.js";
import type { OpenDocuments } from "./open-documents.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import type { LSPDiagnostic, LSPHover } from "./client.js";
import { lspLineTextAt } from "./content-scan.js";
import { normalizeMapKey } from "./path-utils.js";
import { diskPathForSyscall, diskPathOfUri } from "../path-types.js";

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

/** What a conversion reads from a client: the encoding its server chose and the
 *  text last sent for each document. */
export interface RangeSource {
	readonly positionEncoding: PositionEncoding;
	readonly documents: Pick<OpenDocuments, "sent">;
}

export function stripDiagnosticNoiseLines(message: string): string {
	const cleaned = message
		.split(/\r?\n/)
		.filter((line) => {
			const trimmed = line.trim();
			if (/^for further information visit\b/i.test(trimmed)) return false;
			if (/^https?:\/\/\S+$/i.test(trimmed)) return false;
			return true;
		})
		.join("\n")
		.trim();
	return cleaned || message.trim() || message;
}

function normalizeLspDiagnostic(diagnostic: LSPDiagnostic): LSPDiagnostic {
	const message = stripDiagnosticNoiseLines(diagnostic.message);
	return message === diagnostic.message
		? diagnostic
		: { ...diagnostic, message };
}

/**
 * #6233 (POSITION_ENCODING spec rule): inbound diagnostic ranges arrive in the
 * encoding the server picked from the client's offer — "positions in both
 * directions use the encoding the server chose" — and every stored reader
 * (the converted `column`, the dedupe keys, the `codeAction` range) reads them
 * as UTF-16. A UTF-8 server's findings therefore landed one multibyte surplus
 * off, and `codeAction` shifted the column a SECOND time through
 * `toWirePosition`. Convert once here, at ingest — the one seam between a
 * server answer and every stored reader — so what `storePushAnswer` and the
 * pull stores hold is UTF-16, and the outbound `codeAction` context converts
 * back at its own server boundary ({@link toWireDiagnostics}).
 *
 * The line text is the content content pi-lens SENT for the answered version
 * (`state.documents`), not the file on disk: a disk change between
 * didOpen/didChange and the server's answer would otherwise convert wire
 * offsets against bytes the server never analysed. When no content exists
 * for that version, the raw wire range is kept and marked not converted, so
 * outbound conversion never shifts it twice, and one bounded degradation per
 * file records the fallback. UTF-16 servers and empty answers pay nothing.
 */
const INGESTED_RANGE_CONTENT = Symbol("lsp-ingested-range-content");

/** Reference to the sent-content binding a converted row was measured
 * against. Only the reference rides on the stored row; the binding text
 * stays in `state.documents` under its 128-entry/64 MiB bound. */
interface RangeContentRef {
	pathKey: string;
	version: number;
	hash: string;
}

type RangeContentMarker = RangeContentRef | null;
type RangeContentCarrier = { [INGESTED_RANGE_CONTENT]?: RangeContentMarker };

interface SentContentBinding {
	pathKey: string;
	version: number;
	hash: string;
	text: string;
}

interface MissingPositionContent {
	subject: string;
	reason: string;
}

function markRangeContent<T>(value: T, marker: RangeContentMarker): T {
	Object.defineProperty(value, INGESTED_RANGE_CONTENT, {
		value: marker,
		enumerable: false,
		configurable: true,
	});
	return value;
}

function rangeContentOf(value: unknown): RangeContentMarker | undefined {
	return (value as RangeContentCarrier)[INGESTED_RANGE_CONTENT];
}

function sentContentBinding(
	source: RangeSource,
	filePath: string,
	answeredVersion?: number | null,
): SentContentBinding | undefined {
	const pathKey = normalizeMapKey(filePath);
	const sent = source.documents.sent(pathKey);
	if (sent?.text === undefined) return undefined;
	if (answeredVersion != null && sent.version !== answeredVersion)
		return undefined;
	return {
		pathKey,
		version: sent.version,
		hash: sent.hash,
		text: sent.text,
	};
}

function bindingTextOf(
	source: RangeSource,
	ref: RangeContentRef,
): string | undefined {
	const sent = source.documents.sent(ref.pathKey);
	if (sent?.text === undefined) return undefined;
	if (sent.hash !== ref.hash) return undefined;
	return sent.text;
}

export function recordMissingPositionContent(
	missing: readonly MissingPositionContent[],
): void {
	for (const entry of missing) {
		recordDegradationOnce({
			kind: "lsp-position-content-missing",
			subject: entry.subject,
			reason: entry.reason,
		});
	}
}

function recordOutboundMissingContent(subject: string): void {
	recordDegradationOnce({
		kind: "lsp-position-content-missing",
		subject,
		reason:
			"no retained sent-content binding for the outbound position; keeping raw offsets",
	});
}

type CharacterDirection = "toUtf16" | "toEncoding";

/** Convert one position against `content`'s LSP line text. The same reader
 * and function serve inbound and outbound conversions, so CRLF, bare-CR and
 * the negotiated encoding behave identically in both directions. */
function convertPosition(
	encoding: PositionEncoding,
	content: string,
	position: { line: number; character: number },
	direction: CharacterDirection,
): { line: number; character: number } {
	const lineText = lspLineTextAt(content, position.line);
	return {
		line: position.line,
		character:
			direction === "toUtf16"
				? characterOffsetFromEncoding(encoding, lineText, position.character)
				: convertCharacterOffset(encoding, lineText, position.character),
	};
}

function convertRange(
	encoding: PositionEncoding,
	content: string,
	range: LSPDiagnostic["range"],
	direction: CharacterDirection,
): LSPDiagnostic["range"] {
	return {
		start: convertPosition(encoding, content, range.start, direction),
		end: convertPosition(encoding, content, range.end, direction),
	};
}

function sentRangeRef(binding: SentContentBinding): RangeContentRef {
	return {
		pathKey: binding.pathKey,
		version: binding.version,
		hash: binding.hash,
	};
}

function ingestRelatedInformation(
	source: RangeSource,
	primaryBinding: SentContentBinding,
	diagnostics: NonNullable<LSPDiagnostic["relatedInformation"]>,
	missing: MissingPositionContent[],
): NonNullable<LSPDiagnostic["relatedInformation"]> {
	return diagnostics.map((info) => {
		const relatedPath = diskPathForSyscall(diskPathOfUri(info.location.uri));
		const relatedBinding =
			normalizeMapKey(relatedPath) === primaryBinding.pathKey
				? primaryBinding
				: sentContentBinding(source, relatedPath);
		if (relatedBinding === undefined) {
			missing.push({
				subject: relatedPath,
				reason:
					"relatedInformation has no sent-content content; keeping raw server offsets",
			});
			return markRangeContent({ ...info }, null);
		}
		return markRangeContent(
			{
				...info,
				location: {
					...info.location,
					range: convertRange(
						source.positionEncoding,
						relatedBinding.text,
						info.location.range,
						"toUtf16",
					),
				},
			},
			sentRangeRef(relatedBinding),
		);
	});
}

interface IngestedDiagnostics {
	diagnostics: LSPDiagnostic[];
	missing: MissingPositionContent[];
}

export function ingestLspDiagnostics(
	source: RangeSource & ExtendsGapHolder,
	filePath: string,
	diagnostics: LSPDiagnostic[],
	answeredVersion?: number | null,
): IngestedDiagnostics {
	const ingested = toStoredDiagnostics(
		source,
		filePath,
		diagnostics,
		answeredVersion,
	);
	// #6865: marked here, where every published and pulled answer passes.
	source.watched?.extendsGaps.note(filePath, ingested.diagnostics);
	return ingested;
}

function toStoredDiagnostics(
	source: RangeSource,
	filePath: string,
	diagnostics: LSPDiagnostic[],
	answeredVersion?: number | null,
): IngestedDiagnostics {
	const normalized = diagnostics.map(normalizeLspDiagnostic);
	if (source.positionEncoding === "utf-16" || normalized.length === 0)
		return { diagnostics: normalized, missing: [] };
	const binding = sentContentBinding(source, filePath, answeredVersion);
	if (binding === undefined) {
		return {
			diagnostics: normalized.map((diagnostic) =>
				markRangeContent(diagnostic, null),
			),
			missing: [
				{
					subject: filePath,
					reason:
						"no sent-content content for the answered version; keeping raw server offsets",
				},
			],
		};
	}
	const missing: MissingPositionContent[] = [];
	const converted = normalized.map((diagnostic) => {
		const next: LSPDiagnostic = {
			...diagnostic,
			range: convertRange(
				source.positionEncoding,
				binding.text,
				diagnostic.range,
				"toUtf16",
			),
		};
		if (diagnostic.relatedInformation !== undefined) {
			next.relatedInformation = ingestRelatedInformation(
				source,
				binding,
				diagnostic.relatedInformation,
				missing,
			);
		}
		return markRangeContent(next, sentRangeRef(binding));
	});
	return { diagnostics: converted, missing };
}

export function ingestHoverResult(
	source: RangeSource,
	filePath: string,
	hover: LSPHover,
): LSPHover {
	if (source.positionEncoding === "utf-16" || hover.range === undefined)
		return hover;
	const binding = sentContentBinding(source, filePath);
	if (binding === undefined) {
		recordDegradationOnce({
			kind: "lsp-position-content-missing",
			subject: filePath,
			reason:
				"hover range has no sent-content content; keeping raw server offsets",
		});
		return hover;
	}
	return {
		...hover,
		range: convertRange(
			source.positionEncoding,
			binding.text,
			hover.range,
			"toUtf16",
		),
	};
}

/**
 * #6233: a converted row stores a reference to the sent-content binding it
 * was converted from, never the text itself, so the binding map's
 * 128-entry/64 MiB bound is the only text retention. Outbound conversion
 * resolves that reference; when the binding was evicted or replaced it keeps
 * the raw range and records the degradation once per file.
 */
export function toWireDiagnostics(
	source: RangeSource,
	diagnostics: LSPDiagnostic[],
): LSPDiagnostic[] {
	if (source.positionEncoding === "utf-16" || diagnostics.length === 0)
		return diagnostics;
	const encoding = source.positionEncoding;
	return diagnostics.map((diagnostic) => {
		const marker = rangeContentOf(diagnostic);
		if (marker === undefined || marker === null) return diagnostic;
		const content = bindingTextOf(source, marker);
		if (content === undefined) {
			recordOutboundMissingContent(marker.pathKey);
			return diagnostic;
		}
		const converted: LSPDiagnostic = {
			...diagnostic,
			range: convertRange(encoding, content, diagnostic.range, "toEncoding"),
		};
		if (diagnostic.relatedInformation !== undefined) {
			converted.relatedInformation = diagnostic.relatedInformation.map(
				(info) => {
					const infoMarker = rangeContentOf(info);
					if (infoMarker === undefined || infoMarker === null) return info;
					const infoContent = bindingTextOf(source, infoMarker);
					if (infoContent === undefined) {
						recordOutboundMissingContent(infoMarker.pathKey);
						return info;
					}
					return {
						...info,
						location: {
							...info.location,
							range: convertRange(
								encoding,
								infoContent,
								info.location.range,
								"toEncoding",
							),
						},
					};
				},
			);
		}
		return converted;
	});
}

export function comparePosition(
	a: { line: number; character: number },
	b: { line: number; character: number },
): number {
	return a.line === b.line ? a.character - b.character : a.line - b.line;
}

/**
 * #6866: the rows that belong in a codeAction request's context (LSP 3.18
 * `CodeActionContext.diagnostics`: those overlapping the asked range). A
 * server answers for each row it is given. Positions are in client (UTF-16)
 * units, the stored rows' own. Two non-empty ranges must share a character; a
 * cursor or a zero-width row also counts when it only touches an end.
 */
function diagnosticsOverlapping(
	stored: LSPDiagnostic[],
	line: number,
	character: number,
	endLine: number,
	endCharacter: number,
): LSPDiagnostic[] {
	const start = { line, character };
	const end = { line: endLine, character: endCharacter };
	return stored.filter(({ range }) => {
		const startToEnd = comparePosition(start, range.end);
		const endToStart = comparePosition(range.start, end);
		const empty =
			comparePosition(start, end) === 0 ||
			comparePosition(range.start, range.end) === 0;
		return empty
			? startToEnd <= 0 && endToStart <= 0
			: startToEnd < 0 && endToStart < 0;
	});
}

export function codeActionWireRange(
	source: RangeSource,
	filePath: string,
	stored: LSPDiagnostic[],
	line: number,
	character: number,
	endLine: number,
	endCharacter: number,
): {
	start: { line: number; character: number };
	end: { line: number; character: number };
} {
	const rawStart = { line, character };
	const rawEnd = { line: endLine, character: endCharacter };
	if (source.positionEncoding === "utf-16")
		return { start: rawStart, end: rawEnd };
	const matched = stored.find(
		(diagnostic) =>
			diagnostic.range.start.line === line &&
			diagnostic.range.start.character === character &&
			diagnostic.range.end.line === endLine &&
			diagnostic.range.end.character === endCharacter,
	);
	let content: string | undefined;
	if (matched) {
		const marker = rangeContentOf(matched);
		if (marker !== undefined && marker !== null) {
			content = bindingTextOf(source, marker);
			if (content === undefined) recordOutboundMissingContent(marker.pathKey);
		}
	} else {
		const binding = sentContentBinding(source, filePath);
		if (binding !== undefined) content = binding.text;
		else recordOutboundMissingContent(normalizeMapKey(filePath));
	}
	if (content === undefined) return { start: rawStart, end: rawEnd };
	return {
		start: convertPosition(
			source.positionEncoding,
			content,
			rawStart,
			"toEncoding",
		),
		end: convertPosition(
			source.positionEncoding,
			content,
			rawEnd,
			"toEncoding",
		),
	};
}

/** The `range` and `context` of a codeAction request, in the server's units. */
export function codeActionWireParams(
	source: RangeSource,
	filePath: string,
	stored: LSPDiagnostic[],
	line: number,
	character: number,
	endLine: number,
	endCharacter: number,
) {
	const asked = [line, character, endLine, endCharacter] as const;
	return {
		range: codeActionWireRange(source, filePath, stored, ...asked),
		context: {
			diagnostics: toWireDiagnostics(
				source,
				diagnosticsOverlapping(stored, ...asked),
			),
		},
	};
}

export async function toWirePosition(
	source: RangeSource,
	filePath: string,
	line: number,
	character: number,
): Promise<{ line: number; character: number }> {
	if (source.positionEncoding === "utf-16") return { line, character };
	const binding = sentContentBinding(source, filePath);
	if (binding === undefined) {
		recordOutboundMissingContent(normalizeMapKey(filePath));
		return { line, character };
	}
	return convertPosition(
		source.positionEncoding,
		binding.text,
		{ line, character },
		"toEncoding",
	);
}
