/**
 * #2804: the result `redactToolResult` hands back to pi. Recurrence prevented:
 * the token stays in `structuredContent`, which a calling tool reads, or an
 * unchanged result is replaced and pi drops that field.
 */
import { describe, expect, it } from "vitest";
import { redactToolResult } from "../../../clients/redact/tool-result.js";

const TOKEN = ["ghp", "_", "a1".repeat(18)].join("");
const MARK = "[REDACTED:github-token]";
const result = (toolName: string, output: string) => ({
	toolName,
	content: [{ type: "text", text: output }],
	details: undefined,
	structuredContent: { output, exit_code: 0, truncated: false },
});

describe("redactToolResult (#2804)", () => {
	it.each(["bash", "powershell"])(
		"replaces every copy of %s output and keeps the other values",
		(toolName) => {
			expect(redactToolResult(result(toolName, TOKEN))).toEqual({
				content: [{ type: "text", text: MARK }],
				details: undefined,
				structuredContent: { output: MARK, exit_code: 0, truncated: false },
			});
		},
	);

	it("returns nothing when there is nothing to hide", () => {
		expect(redactToolResult(result("bash", "plain"))).toBeUndefined();
	});
});
