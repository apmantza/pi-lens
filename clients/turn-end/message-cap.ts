import { RUNTIME_CONFIG } from "../runtime-config.js";

export function capTurnEndMessage(
	content: string,
	held = 0,
	keepChars?: number,
): string {
	const maxLines = RUNTIME_CONFIG.turnEnd.maxLines;
	const maxChars = RUNTIME_CONFIG.turnEnd.maxChars;
	// #3813: when the cap cuts a part a producer is holding for the next turn,
	// the marker says how many, in the one line the cap already appends.
	const marker =
		held > 0
			? `... (truncated; ${held} held for the next turn)`
			: "... (truncated)";

	// Both axes cut the CONTENT, then ONE marker is appended. Appending it after
	// the line cut and letting the char axis cut that again left a half-printed
	// marker before a second one (#3813 review r1 F5).
	let kept = content;
	let cut = false;
	const lines = kept.split("\n");
	if (lines.length > maxLines) {
		kept = lines.slice(0, maxLines).join("\n");
		cut = true;
	}
	if (kept.length > maxChars) {
		kept = sliceAtCodePointBoundaries(kept, 0, maxChars);
		cut = true;
	}
	if (keepChars !== undefined && kept.length > keepChars) {
		kept = sliceAtCodePointBoundaries(kept, 0, keepChars);
		cut = true;
	}

	return cut ? `${kept}\n${marker}` : content;
}

/** One paragraph of a capped text without the marker line the cap appended. */
export const withoutCapMarker = (paragraph: string): string =>
	paragraph.replace(
		/\n\.\.\. \(truncated(?:; \d+ held for the next turn)?\)$/,
		"",
	);

/**
 * #3813: how many chars of `content` `capTurnEndMessage` keeps (all of it when
 * nothing is cut). The same two axes as the cap, so what a hold is judged
 * against is exactly what the agent receives.
 */
export function turnEndKeptChars(content: string): number {
	const maxLines = RUNTIME_CONFIG.turnEnd.maxLines;
	const maxChars = RUNTIME_CONFIG.turnEnd.maxChars;
	const lines = content.split("\n");
	const kept =
		lines.length > maxLines
			? lines.slice(0, maxLines).join("\n").length
			: content.length;
	return Math.min(
		kept,
		sliceAtCodePointBoundaries(content, 0, maxChars).length,
	);
}

export function sliceAtCodePointBoundaries(
	value: string,
	start: number,
	end: number,
): string {
	if (
		start > 0 &&
		start < value.length &&
		isLowSurrogate(value.charCodeAt(start)) &&
		isHighSurrogate(value.charCodeAt(start - 1))
	) {
		start += 1;
	}
	if (
		end > 0 &&
		end < value.length &&
		isLowSurrogate(value.charCodeAt(end)) &&
		isHighSurrogate(value.charCodeAt(end - 1))
	) {
		end -= 1;
	}
	return value.slice(start, end);
}

function isHighSurrogate(codeUnit: number): boolean {
	return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
	return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}
