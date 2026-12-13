/**
 * #5970: a Windows-shaped path or file URI keeps one spelling on every host.
 *
 * Recurrence it prevents: `pathToFileURL` and `fileURLToPath` use the HOST's
 * rules, so on Linux `C:\Users\dev\a.ts` became a URI under the process cwd and
 * `file:///C:/Users/dev/a.ts` decoded to `/C:/Users/dev/a.ts`. Code that built
 * or read a URI that way was right only on a Windows host, and the class
 * shipped #5943 (tsserver read a raw path as scheme `c`) and #5954. Each case
 * below goes through the shipped reader or builder, with the expected value
 * written out by hand, never derived from the helper under test.
 */
import { describe, expect, it } from "vitest";
import {
	decodeFileUri,
	uriKey,
	uriToDiskPath,
	uriToPath,
} from "../../clients/path-utils.js";
import { widgetDiagnosticUri } from "../../clients/widget-state.js";
import { buildLspNavigationEnvelope } from "../../tools/lsp-structured-output.js";

describe("Windows file URIs decode with Windows rules on every host (#5970)", () => {
	it.each([
		["a drive URI", "file:///C:/Users/dev/a.ts", "C:\\Users\\dev\\a.ts"],
		[
			"an encoded drive colon",
			"file:///c%3A/Users/dev/a.ts",
			"c:\\Users\\dev\\a.ts",
		],
		[
			"a UNC URI",
			"file://server/share/repo/a.ts",
			"\\\\server\\share\\repo\\a.ts",
		],
		[
			"an 8.3 short name",
			"file:///C:/Users/RUNNER%7E1/a.ts",
			"C:\\Users\\RUNNER~1\\a.ts",
		],
	])("decodes %s to its Windows path", (_name, uri, expected) => {
		expect(decodeFileUri(uri)).toBe(expected);
		expect(uriToDiskPath(uri)).toBe(expected);
	});

	it("answers undefined for a URI that is not a decodable file URI", () => {
		expect(decodeFileUri("jdt://contents/a.class")).toBeUndefined();
		expect(decodeFileUri("not a uri")).toBeUndefined();
		// uriToDiskPath keeps its documented fallback: the input as spelled.
		expect(uriToDiskPath("jdt://contents/a.class")).toBe(
			"jdt://contents/a.class",
		);
	});

	it("keys two spellings of one Windows file as one identity", () => {
		expect(uriToPath("file:///c%3A/Users/dev/a.ts")).toBe(
			uriToPath("file:///C:/Users/dev/a.ts"),
		);
		expect(uriKey("file:///c%3A/Users/dev/a.ts")).toBe(
			uriKey("file:///C:/Users/dev/a.ts"),
		);
		expect(uriKey("file:///C:/Users/dev/a.ts")).not.toBe(
			uriKey("file:///C:/Users/dev/b.ts"),
		);
		// Any other scheme is its own spelling.
		expect(uriKey("jdt://contents/a.class")).toBe("jdt://contents/a.class");
	});
});

describe("tool and widget URIs for a Windows-shaped path (#5970)", () => {
	it("links a widget diagnostic row to the Windows file URI", () => {
		expect(widgetDiagnosticUri("C:\\Users\\dev\\a.ts", 3, 7)).toBe(
			"file:///C:/Users/dev/a.ts#L3:7",
		);
		expect(widgetDiagnosticUri("\\\\server\\share\\a.ts")).toBe(
			"file://server/share/a.ts",
		);
	});

	it("reports one structured location when the server spells the drive another way", () => {
		const range = {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 4 },
		};
		const envelope = buildLspNavigationEnvelope({
			operation: "documentSymbol",
			failureKind: "",
			resultCount: 2,
			filePath: "C:\\Users\\dev\\repo\\a.ts",
			text: JSON.stringify([
				{ name: "a", uri: "file:///c%3A/Users/dev/repo/a.ts", range },
				{ name: "b", range },
			]),
		});
		expect(envelope.locations).toEqual([
			{
				uri: "file:///c%3A/Users/dev/repo/a.ts",
				filePath: "c:\\Users\\dev\\repo\\a.ts",
				range: {
					start: { line: 1, character: 1 },
					end: { line: 1, character: 5 },
				},
			},
		]);
	});

	it("builds a local structured location as the Windows file URI", () => {
		const envelope = buildLspNavigationEnvelope({
			operation: "documentSymbol",
			failureKind: "",
			resultCount: 1,
			filePath: "C:\\Users\\RUNNER~1\\repo\\a.ts",
			text: JSON.stringify([
				{
					name: "b",
					range: {
						start: { line: 2, character: 0 },
						end: { line: 2, character: 1 },
					},
				},
			]),
		});
		expect(envelope.locations?.map((location) => location.uri)).toEqual([
			"file:///C:/Users/RUNNER%7E1/repo/a.ts",
		]);
	});
});
