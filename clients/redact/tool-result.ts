/**
 * Known token shapes in command output are replaced before the host hands a
 * shell tool's result to the model and writes it to the session file (#2804).
 * `read` is left alone: an edit needs the file's exact text. What a secret is,
 * `redactSecrets` decides.
 */

import { recordDegradationOnce } from "../degradation-ledger.js";
import { declaredToolWrites } from "../tool-config.js";
import { redactSecrets } from "./secrets.js";

interface ShellToolResult {
	toolName: string;
	content?: unknown;
	details?: unknown;
	structuredContent?: unknown;
}

/** Every string in plain data; anything else is returned as it is. */
function redactStrings(value: unknown, found: Set<string>): unknown {
	if (typeof value === "string") return redactSecrets(value, found);
	if (Array.isArray(value))
		return value.map((item) => redactStrings(item, found));
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			redactStrings(item, found),
		]),
	);
}

/**
 * The replacement result, or `undefined` when nothing was found, so the host
 * keeps the result it had. `details` and `structuredContent` carry the same
 * output (`details.truncation.content` is saved in the session file), and pi
 * drops `structuredContent` that is not returned beside new `content`.
 */
export function redactToolResult(
	event: ShellToolResult,
): Omit<ShellToolResult, "toolName"> | undefined {
	if (declaredToolWrites(event.toolName) !== "opaque") return undefined;
	const found = new Set<string>();
	const redacted = {
		content: redactStrings(event.content, found),
		details: redactStrings(event.details, found),
		structuredContent: redactStrings(event.structuredContent, found),
	};
	for (const kind of found) {
		recordDegradationOnce({
			kind: "bash-secret-redacted",
			subject: kind,
			reason: `a known ${kind} shape in command output was replaced`,
		});
	}
	return found.size > 0 ? redacted : undefined;
}
