import { describe, expect, it } from "vitest";
import { readEntries } from "../../../support/runner-double.js";
import {
	normalizeClippyLevel,
	parseClippyOutput,
} from "../../../../clients/dispatch/runners/rust-clippy.js";

/**
 * #1802 fix round: the PR originally claimed rustc/clippy's top-level
 * `compiler-message.level` is genuinely two-valued (error/warning) and left
 * the mapping unchanged. A live `cargo clippy --message-format=json` repro
 * falsified that claim during review — rustc_errors's `Level` serializes six
 * values, and top-level messages with a real primary span are not limited
 * to error/warning. These tests reproduce the review's repro shapes against
 * the REAL `normalizeClippyLevel`/`parseClippyOutput` (not an inlined copy).
 */
function clippyMessage(
	level: string,
	message: string,
	spans: Array<{
		file?: string;
		line_start?: number;
		column_start?: number;
	}>,
	code?: string,
): string {
	return JSON.stringify({
		reason: "compiler-message",
		message: {
			code: code ? { code } : undefined,
			message,
			level,
			spans,
		},
	});
}

describe("normalizeClippyLevel", () => {
	it("maps error to error", () => {
		expect(normalizeClippyLevel("error")).toBe("error");
	});

	it("maps warning to warning", () => {
		expect(normalizeClippyLevel("warning")).toBe("warning");
	});

	it("maps a top-level note to hint (previously collapsed to warning)", () => {
		expect(normalizeClippyLevel("note")).toBe("hint");
	});

	it("maps a top-level help to info", () => {
		expect(normalizeClippyLevel("help")).toBe("info");
	});

	it("maps an internal compiler error to error, never under-reporting", () => {
		expect(normalizeClippyLevel("error: internal compiler error")).toBe(
			"error",
		);
	});

	it("falls back to warning for an unrecognized value", () => {
		expect(normalizeClippyLevel(undefined)).toBe("warning");
		expect(normalizeClippyLevel("bogus")).toBe("warning");
	});
});

describe("parseClippyOutput — six-level severity (#1802 fix round)", () => {
	it("reports a top-level note with a primary span as hint, not warning", () => {
		// Reviewer's repro shape: an erroneous-constant note pointing at the
		// offending expression, carrying its own primary span.
		const raw = clippyMessage(
			"note",
			"erroneous constant used",
			[{ file: "src/main.rs", line_start: 4, column_start: 2 }],
			"erroneous_constant",
		);
		const diags =
			readEntries(raw, (o, s) =>
				parseClippyOutput(o, "src/main.rs", undefined, s),
			) ?? [];
		expect(diags).toHaveLength(1);
		expect(diags[0].severity).toBe("hint");
		expect(diags[0].semantic).toBe("warning");
	});

	it("reports a top-level help with a primary span as info", () => {
		const raw = clippyMessage(
			"help",
			"consider using `?` operator",
			[{ file: "src/main.rs", line_start: 8, column_start: 1 }],
			"question_mark",
		);
		const diags =
			readEntries(raw, (o, s) =>
				parseClippyOutput(o, "src/main.rs", undefined, s),
			) ?? [];
		expect(diags).toHaveLength(1);
		expect(diags[0].severity).toBe("info");
		expect(diags[0].semantic).toBe("warning");
	});

	it("classifies an internal compiler error as blocking, not warning", () => {
		const raw = clippyMessage(
			"error: internal compiler error",
			"ICE while type-checking",
			[{ file: "src/main.rs", line_start: 1, column_start: 1 }],
		);
		const diags =
			readEntries(raw, (o, s) =>
				parseClippyOutput(o, "src/main.rs", undefined, s),
			) ?? [];
		expect(diags).toHaveLength(1);
		expect(diags[0].severity).toBe("error");
		expect(diags[0].semantic).toBe("blocking");
	});

	it("skips a failure-note carrying no spans (verified, not just filtered by luck)", () => {
		const raw = JSON.stringify({
			reason: "compiler-message",
			message: {
				message: "failed to write output",
				level: "failure-note",
				spans: [],
			},
		});
		const diags =
			readEntries(raw, (o, s) =>
				parseClippyOutput(o, "src/main.rs", undefined, s),
			) ?? [];
		expect(diags).toHaveLength(0);
	});

	it("still reports plain error/warning diagnostics unchanged", () => {
		const raw = [
			clippyMessage(
				"error",
				"mismatched types",
				[{ file: "src/main.rs", line_start: 2, column_start: 1 }],
				"mismatched_types",
			),
			clippyMessage(
				"warning",
				"unused variable",
				[{ file: "src/main.rs", line_start: 6, column_start: 5 }],
				"unused_variables",
			),
		].join("\n");
		const diags =
			readEntries(raw, (o, s) =>
				parseClippyOutput(o, "src/main.rs", undefined, s),
			) ?? [];
		expect(diags).toHaveLength(2);
		expect(diags[0].severity).toBe("error");
		expect(diags[0].semantic).toBe("blocking");
		expect(diags[1].severity).toBe("warning");
		expect(diags[1].semantic).toBe("warning");
	});
});

// #6216: a `compiler-message` line without its `message` was skipped, so a
// stream of such lines beside cargo's own `build-finished` read as a clean
// crate. It makes the stream unreadable; cargo's clean stream stays clean.
describe("parseClippyOutput reads cargo's stream through the owner (#6216)", () => {
	const read = (lines: unknown[]) =>
		readEntries(
			lines.map((line) => JSON.stringify(line)).join("\n"),
			(output, sink) =>
				parseClippyOutput(output, "src/main.rs", undefined, sink),
		);
	const FINISHED = { reason: "build-finished", success: true };

	it("reads a compiler-message without its message as no report", () => {
		expect(read([{ reason: "compiler-message" }, FINISHED])).toBeNull();
		expect(
			read([{ reason: "compiler-message", message: { level: 3 } }, FINISHED]),
		).toBeNull();
		// A finding is never built with a made-up message ("Clippy warning"). A
		// blank message is text (#6250 r4), and with no span it is no finding: the
		// cargo clean stream, as the next cell reads a spanless message.
		expect(
			read([
				{ reason: "compiler-message", message: { message: " ", spans: [] } },
				FINISHED,
			]),
		).toEqual([]);
	});

	it("reads cargo's clean stream, and a message with no span, as clean", () => {
		expect(read([FINISHED])).toEqual([]);
		expect(
			read([
				{
					reason: "compiler-message",
					message: {
						message: "aborting due to 1 previous error",
						level: "failure-note",
						code: null,
						spans: [],
					},
				},
				FINISHED,
			]),
		).toEqual([]);
	});

	it("reads a stream with no line cargo prints on every run as no report", () => {
		expect(read([{ reason: "other" }])).toBeNull();
		expect(read([{ message: "x" }])).toBeNull();
	});
});

// #6250 r5 F1: cargo checks the whole crate and the runner keeps only the edited
// file's findings. A compiler-message the owner rejected was skipped while a
// crate-mate's message kept the stream readable, so the edited file read clean
// where master reported it ("Clippy warning"). Every field of the message is one
// class of that false clean; each makes the stream unreadable.
describe("a malformed compiler-message beside a crate-mate's makes the stream unreadable (#6250 r5)", () => {
	const MATE = {
		reason: "compiler-message",
		message: {
			code: { code: "clippy::needless_return" },
			message: "mate warning",
			level: "warning",
			spans: [{ file_name: "src/b.rs", line_start: 1, column_start: 1 }],
		},
	};
	const target = (fields: Record<string, unknown>) => ({
		reason: "compiler-message",
		message: {
			code: { code: "clippy::unwrap_used" },
			message: "target warning",
			level: "warning",
			spans: [{ file_name: "src/a.rs", line_start: 1, column_start: 1 }],
			...fields,
		},
	});
	const read = (lines: unknown[]) =>
		readEntries(
			lines.map((line) => JSON.stringify(line)).join("\n"),
			(output, sink) => parseClippyOutput(output, "src/a.rs", "/crate", sink),
		);
	const FINISHED = { reason: "build-finished", success: true };

	it("reads the crate-mate's message and a valid target message (the control)", () => {
		expect(read([MATE, target({}), FINISHED])?.map((d) => d.message)).toEqual([
			"mate warning",
			"target warning",
		]);
	});

	it.each([
		["an empty message", { message: "" }],
		["no message text", { message: undefined }],
		["a numeric message", { message: 5 }],
		["a numeric level", { level: 3 }],
		["a code that is a string", { code: "E0308" }],
		["a numeric code.code", { code: { code: 5 } }],
		["spans that are a string", { spans: "abc" }],
		[
			"a line_start that is a string",
			{ spans: [{ file_name: "src/a.rs", line_start: "3", column_start: 1 }] },
		],
		[
			"a numeric suggested_replacement",
			{
				spans: [
					{
						file_name: "src/a.rs",
						line_start: 1,
						column_start: 1,
						suggested_replacement: 5,
					},
				],
			},
		],
	])("%s", (_label, fields) => {
		expect(read([MATE, target(fields), FINISHED])).toBeNull();
	});
});
