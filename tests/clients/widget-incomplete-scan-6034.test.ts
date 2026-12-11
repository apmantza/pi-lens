/**
 * #6034: a check that reached some of the servers that speak for a file and
 * not the others (`reconcileScanDiagnostics(..., "incomplete")`) only ADDS its
 * findings to the footer. The store cannot say which server a row came from,
 * so a row the check did not report is kept: it may be the unfinished server's.
 *
 * The recurrences these cases name: PR #6082 round 2 (F1: a timed-out touch
 * replaced the footer and dropped a second server's still-valid error;
 * F2's limit: an error stays until the next complete check) and the growth
 * the union could have shown (one row per repeat of one finding). The real
 * handler's side of the same rule is in
 * tests/tools/lsp-diagnostics-missing-primary-4322.test.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
	clearWidgetState,
	exportWidgetState,
	getFileDiagnosticSummaries,
	getFileDiagnostics,
	importWidgetState,
	reconcileScanDiagnostics,
	recordDiagnostics,
} from "../../clients/widget-state.js";

afterEach(() => clearWidgetState());

const file = "/repo/twin.css";

/** One finding as the scan reconcile hands it over (tool `lsp`, as LSP rows are). */
const finding = (
	message: string,
	severity: "error" | "warning",
	line = 1,
	column = 1,
) => ({
	tool: "lsp",
	rule: "lsp:unknown",
	message,
	severity,
	semantic: severity === "error" ? "blocking" : "warning",
	line,
	column,
});

const messages = () =>
	getFileDiagnostics(file)
		?.map((d) => d.message)
		.sort();
const finalSnapshot = () =>
	getFileDiagnosticSummaries().find((f) => f.filePath === file)
		?.hasFinalSnapshot;

describe("an incomplete scan only adds findings to the footer (#6034)", () => {
	it("keeps the row a server that did not report still holds, and replaces the one it re-reported", () => {
		// F1: the footer holds css's warning and the second server's error.
		recordDiagnostics(file, [
			finding("css warning", "warning"),
			finding("second server error", "error"),
		]);

		// The touch timed out: css answered again, the second server did not.
		const wrote = reconcileScanDiagnostics(
			file,
			[finding("css warning", "warning")],
			"incomplete",
		);

		expect(messages()).toEqual(["css warning", "second server error"]);
		// An incomplete check is never the answer: no caller retires on it.
		expect(wrote).toBe(false);
	});

	it("holds one row per place however often the check repeats a finding", () => {
		recordDiagnostics(file, [finding("second server error", "error", 3)]);

		// Ten timed-out checks in a row, the finding's message and column drifting
		// a little each time (the same tool, rule, severity and line).
		for (let attempt = 0; attempt < 10; attempt += 1) {
			reconcileScanDiagnostics(
				file,
				[finding(`css warning, attempt ${attempt}`, "warning", 1, attempt + 1)],
				"incomplete",
			);
		}

		expect(messages()).toEqual([
			"css warning, attempt 9",
			"second server error",
		]);
	});

	it("keeps two rows of one place when only one of them is re-reported", () => {
		// Two servers, one severity, one place: told apart by their messages.
		recordDiagnostics(file, [
			finding("first server's warning", "warning"),
			finding("second server's warning", "warning"),
		]);

		reconcileScanDiagnostics(
			file,
			[finding("first server's warning", "warning")],
			"incomplete",
		);
		expect(messages()).toEqual([
			"first server's warning",
			"second server's warning",
		]);

		// Only the second server re-reports: its own row is the one replaced, not
		// the first (the same message claims its row before any other of the place).
		reconcileScanDiagnostics(
			file,
			[finding("second server's warning", "warning")],
			"incomplete",
		);
		expect(messages()).toEqual([
			"first server's warning",
			"second server's warning",
		]);

		// The first server's message moved: it replaces one row of the place and
		// the count never falls.
		reconcileScanDiagnostics(
			file,
			[finding("first server's other warning", "warning")],
			"incomplete",
		);
		expect(messages()).toHaveLength(2);
	});

	it("lets two re-reports of one place each replace a row of its own", () => {
		recordDiagnostics(file, [
			finding("first server's warning", "warning"),
			finding("second server's warning", "warning"),
		]);

		// Both reworded: each claims one row, none is claimed twice.
		reconcileScanDiagnostics(
			file,
			[
				finding("first server's reworded warning", "warning"),
				finding("second server's reworded warning", "warning"),
			],
			"incomplete",
		);

		expect(messages()).toEqual([
			"first server's reworded warning",
			"second server's reworded warning",
		]);
	});

	it("adds a finding at a new place beside the old rows", () => {
		recordDiagnostics(file, [
			finding("old error", "error", 2),
			finding("old warning", "warning", 2),
		]);

		// Another line, same tool, rule and severity as the old warning: a new place.
		reconcileScanDiagnostics(
			file,
			[finding("new warning", "warning", 7)],
			"incomplete",
		);

		expect(messages()).toEqual(["new warning", "old error", "old warning"]);
	});

	it("tells two servers' rows at one line apart by severity when a message moved", () => {
		// The second server's error is stored before css's warning, so a place that
		// ignored severity would hand css's moved report the error's row.
		recordDiagnostics(file, [
			finding("second server error", "error"),
			finding("css warning", "warning"),
		]);

		reconcileScanDiagnostics(
			file,
			[finding("css warning, reworded", "warning")],
			"incomplete",
		);

		expect(messages()).toEqual([
			"css warning, reworded",
			"second server error",
		]);
	});

	it("never replaces a row a mark tagged, and still adds the finding", () => {
		// A suppressed row at the very place the finding reports. It is the mark's,
		// not a report of the finding.
		recordDiagnostics(file, [finding("dismissed warning", "warning")]);
		const saved = exportWidgetState();
		for (const row of saved.files[0]?.allDiagnostics ?? []) {
			row.disposition = "suppress";
			row.suppressedRetained = true;
		}
		importWidgetState(saved);

		reconcileScanDiagnostics(
			file,
			[finding("live warning", "warning")],
			"incomplete",
		);

		expect(getFileDiagnostics(file)).toEqual([
			expect.objectContaining({ message: "live warning" }),
			expect.objectContaining({
				message: "dismissed warning",
				disposition: "suppress",
			}),
		]);
	});

	it("leaves a record it creates unfinished, and a final one final", () => {
		reconcileScanDiagnostics(
			file,
			[finding("css warning", "warning")],
			"incomplete",
		);
		expect(messages()).toEqual(["css warning"]);
		expect(finalSnapshot()).toBe(false);

		clearWidgetState();
		recordDiagnostics(file, [finding("old error", "error")]);
		expect(finalSnapshot()).toBe(true);
		reconcileScanDiagnostics(
			file,
			[finding("css warning", "warning")],
			"incomplete",
		);
		expect(finalSnapshot()).toBe(true);
	});

	it("creates no record when it has nothing to add", () => {
		expect(reconcileScanDiagnostics(file, [], "incomplete")).toBe(false);
		expect(getFileDiagnostics(file)).toBeUndefined();
		expect(finalSnapshot()).toBeUndefined();
	});

	// The control: a complete check still replaces everything, as before.
	it("a complete check replaces every row", () => {
		recordDiagnostics(file, [
			finding("css warning", "warning"),
			finding("second server error", "error"),
		]);

		expect(
			reconcileScanDiagnostics(file, [finding("css warning", "warning")], true),
		).toBe(true);

		expect(messages()).toEqual(["css warning"]);
	});
});
