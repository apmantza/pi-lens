/**
 * #6034: a check that reached some of the servers that speak for a file and
 * not the others (`reconcileScanDiagnostics(..., incomplete)`) only ADDS its
 * findings to the footer. The store cannot say which server a row came from,
 * so a row the check did not report is kept: it may be the unfinished server's.
 * A finding the check re-reports with the same message replaces its own row. A
 * finding whose message moved shows beside its old row until a complete check.
 *
 * The recurrences these cases name: PR #6082 round 2 (F1: a timed-out touch
 * replaced the footer and dropped a second server's still-valid error; F2's
 * limit: an error stays until the next complete check; F3: a reworded row
 * replaced the first stored row of its place, which can be another server's;
 * F4: a length check passed while the wrong row was lost). The real handler's
 * side of the same rule is in tests/tools/lsp-diagnostics-missing-primary-4322.test.ts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { strictAnchorSpan } from "../../clients/diagnostic-dispositions.js";
import {
	clearWidgetState,
	exportWidgetState,
	getFileDiagnosticSummaries,
	getFileDiagnostics,
	getSuppressedDiagnostics,
	importWidgetState,
	reconcileScanDiagnostics,
	recordDiagnostics,
} from "../../clients/widget-state.js";
import { setupTestEnvironment } from "./test-utils.js";

afterEach(() => clearWidgetState());

const file = "/repo/twin.css";

/** A check that did not hear every server (`incomplete`), as the tool hands it over. */
const addIncomplete = (rows: Parameters<typeof reconcileScanDiagnostics>[1]) =>
	reconcileScanDiagnostics(file, rows, true, undefined, undefined, true);

/** A check that heard every server: it replaces the footer. */
const addComplete = (rows: Parameters<typeof reconcileScanDiagnostics>[1]) =>
	reconcileScanDiagnostics(file, rows, true);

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

/**
 * The stored messages in the order the store holds them. Not sorted: a sort
 * would let a wrong survivor pass as the right one.
 */
const messages = () => getFileDiagnostics(file)?.map((d) => d.message);
const tagged = () =>
	getFileDiagnostics(file)?.map((d) => `${d.severity}: ${d.message}`);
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
		const wrote = addIncomplete([finding("css warning", "warning")]);

		expect(messages()).toEqual(["css warning", "second server error"]);
		// An incomplete check is never the answer: no caller retires on it.
		expect(wrote).toBe(false);
	});

	it("holds one row per finding however often the check repeats it, its column moving", () => {
		recordDiagnostics(file, [finding("second server error", "error", 3)]);

		// Ten timed-out checks in a row report one finding, its column moving.
		for (let attempt = 0; attempt < 10; attempt += 1) {
			addIncomplete([finding("css warning", "warning", 1, attempt + 1)]);
		}

		expect(messages()).toEqual(["css warning", "second server error"]);
	});

	it("keeps both rows of one place when each server re-reports its own finding", () => {
		// Two servers, one severity, one place: told apart by their messages.
		recordDiagnostics(file, [
			finding("first server's warning", "warning"),
			finding("second server's warning", "warning"),
		]);

		addIncomplete([finding("first server's warning", "warning")]);
		expect(messages()).toEqual([
			"first server's warning",
			"second server's warning",
		]);

		// Only the second server re-reports: its own row is the one replaced.
		addIncomplete([finding("second server's warning", "warning")]);
		expect(messages()).toEqual([
			"second server's warning",
			"first server's warning",
		]);
	});

	// Recurrence: PR #6082 round 2, F3 and F4. The first server's rewording used
	// to replace the first stored row of its place; it now shows beside it.
	it("shows the first server's reworded row beside its old row until a complete check leaves one", () => {
		recordDiagnostics(file, [
			finding("first server's warning", "warning"),
			finding("second server's warning", "warning"),
		]);

		// The first server's message moved. Its old row stays: the check cannot
		// tell whose row it is.
		addIncomplete([finding("first server's other warning", "warning")]);
		expect(messages()).toEqual([
			"first server's other warning",
			"first server's warning",
			"second server's warning",
		]);

		// It moved again: the earlier rewording stays too.
		addIncomplete([finding("first server's third warning", "warning")]);
		expect(messages()).toEqual([
			"first server's third warning",
			"first server's other warning",
			"first server's warning",
			"second server's warning",
		]);

		// A complete check: both servers answered, so one row per finding.
		expect(
			addComplete([
				finding("first server's third warning", "warning"),
				finding("second server's warning", "warning"),
			]),
		).toBe(true);
		expect(messages()).toEqual([
			"first server's third warning",
			"second server's warning",
		]);
	});

	// Recurrence: PR #6082 round 2, F3. The second server's rewording used to
	// replace the first server's row, which is the row the place stores first.
	it("shows the second server's reworded row beside its old row, and keeps the first server's row", () => {
		recordDiagnostics(file, [
			finding("first server's warning", "warning"),
			finding("second server's warning", "warning"),
		]);

		addIncomplete([finding("second server's other warning", "warning")]);

		expect(messages()).toEqual([
			"second server's other warning",
			"first server's warning",
			"second server's warning",
		]);
	});

	// Recurrence: PR #6082 round 2, F3. A place that ignored severity would hand
	// a reworded warning the error's row.
	it("tells two servers' rows at one line apart by severity when a message moved", () => {
		recordDiagnostics(file, [
			finding("second server error", "error"),
			finding("css warning", "warning"),
		]);

		addIncomplete([finding("css warning, reworded", "warning")]);

		expect(messages()).toEqual([
			"css warning, reworded",
			"second server error",
			"css warning",
		]);
	});

	// Recurrence: PR #6082 round 2, F3. Severity still tells two rows of one text
	// apart: a warning report never takes the error's row.
	it("keeps an error and a warning of one text at one line as two rows", () => {
		recordDiagnostics(file, [
			finding("same text", "error"),
			finding("same text", "warning"),
		]);

		addIncomplete([finding("same text", "warning")]);

		expect(tagged()).toEqual(["warning: same text", "error: same text"]);
	});

	// Recurrence: PR #6082 round 2, F4 (the pairing claims each stored row once).
	it("claims a stored row once: two equal re-reports leave two rows, not three", () => {
		recordDiagnostics(file, [finding("css warning", "warning", 1, 1)]);

		// Two identical findings on one line (two columns). The one stored row
		// answers the first; the second is a new row.
		addIncomplete([
			finding("css warning", "warning", 1, 1),
			finding("css warning", "warning", 1, 5),
		]);

		expect(messages()).toEqual(["css warning", "css warning"]);
	});

	// Recurrence: PR #6082 round 3. The place holds the line, so the same message
	// at another line is another row; without this case the line axis is unpinned.
	it("keeps the same finding at another line as its own row", () => {
		recordDiagnostics(file, [finding("css warning", "warning", 2)]);

		addIncomplete([finding("css warning", "warning", 7)]);

		expect(getFileDiagnostics(file)?.map((d) => d.line)).toEqual([7, 2]);
	});

	it("adds a finding at a new place beside the old rows", () => {
		recordDiagnostics(file, [
			finding("old error", "error", 2),
			finding("old warning", "warning", 2),
		]);

		// Another line, same tool, rule and severity as the old warning: a new place.
		addIncomplete([finding("new warning", "warning", 7)]);

		expect(messages()).toEqual(["new warning", "old error", "old warning"]);
	});

	// Recurrence: #3183, the chip lost a mark that was still applying. The place
	// now holds the message, so only a re-report of the marked message reaches
	// the mark guard: a case with another message never exercises it.
	it("never replaces a row a mark tagged, and still adds the finding", () => {
		// A suppressed row, and the same finding re-reported at its place. The mark's
		// row keeps its tag; the report is added beside it.
		recordDiagnostics(file, [finding("dismissed warning", "warning")]);
		const saved = exportWidgetState();
		for (const row of saved.files[0]?.allDiagnostics ?? []) {
			row.disposition = "suppress";
			row.suppressedRetained = true;
		}
		importWidgetState(saved);

		addIncomplete([finding("dismissed warning", "warning")]);

		expect(
			getFileDiagnostics(file)?.map((d) => [d.message, d.disposition]),
		).toEqual([
			["dismissed warning", undefined],
			["dismissed warning", "suppress"],
		]);
	});

	// Recurrence (PR #6082 round 3, F7): with `retainSuppressed` on, a
	// false-positive mark whose line moved was stored once more per incomplete
	// check, and the "suppressed: N" chip read 1, 2, 4, 8.
	it("stores a marked row once when its line moved, over several checks", () => {
		const env = setupTestEnvironment("pi-lens-incomplete-scan-6034-");
		try {
			const marked = path.join(env.tmpDir, "marked.css");
			const content = "a { color: rde }\n";
			fs.writeFileSync(marked, content);
			recordDiagnostics(marked, [finding("marked error", "error")]);
			const saved = exportWidgetState();
			for (const row of saved.files[0]?.allDiagnostics ?? []) {
				row.disposition = "false-positive";
				row.suppressedRetained = true;
				row.anchorSpan = strictAnchorSpan(content, 1);
			}
			importWidgetState(saved);
			expect(getSuppressedDiagnostics(marked)).toHaveLength(1);

			fs.writeFileSync(marked, `/* one */\n/* two */\n${content}`);
			for (let check = 0; check < 3; check++)
				reconcileScanDiagnostics(
					marked,
					[finding("other warning", "warning", 2)],
					true,
					undefined,
					undefined,
					true,
				);

			expect(getSuppressedDiagnostics(marked)).toHaveLength(1);
		} finally {
			env.cleanup();
		}
	});

	it("leaves a record it creates unfinished, and a final one final", () => {
		addIncomplete([finding("css warning", "warning")]);
		expect(messages()).toEqual(["css warning"]);
		expect(finalSnapshot()).toBe(false);

		clearWidgetState();
		recordDiagnostics(file, [finding("old error", "error")]);
		expect(finalSnapshot()).toBe(true);
		addIncomplete([finding("css warning", "warning")]);
		expect(finalSnapshot()).toBe(true);
	});

	it("creates no record when it has nothing to add", () => {
		expect(addIncomplete([])).toBe(false);
		expect(getFileDiagnostics(file)).toBeUndefined();
		expect(finalSnapshot()).toBeUndefined();
	});

	// The control: a complete check still replaces everything, as before.
	it("a complete check replaces every row", () => {
		recordDiagnostics(file, [
			finding("css warning", "warning"),
			finding("second server error", "error"),
		]);

		expect(addComplete([finding("css warning", "warning")])).toBe(true);

		expect(messages()).toEqual(["css warning"]);
	});
});
