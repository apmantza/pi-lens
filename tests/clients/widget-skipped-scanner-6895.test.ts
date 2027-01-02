/**
 * #6895: the scanners a session left out are their own fact on the widget
 * record. Recurrence prevented: a late or deferred answer ended the whole
 * unchecked reason and the file read clean.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { SkippedScanners } from "../../clients/dispatch/auxiliary-lsp.js";
import {
	clearWidgetState,
	exportWidgetState,
	getFileDiagnosticSummaries,
	importWidgetState,
	recordDeferredRunnerOutcome,
	recordDiagnostics,
	reconcileScanDiagnostics,
	settleOwedServer,
} from "../../clients/widget-state.js";

const FILE = "/project/a.ts";
const SKIPPED: SkippedScanners = {
	why: "a subagent process",
	scanners: [
		{ serverId: "opengrep", name: "opengrep" },
		{ serverId: "typos", name: "typos" },
	],
};
const SAID = "opengrep, typos not run (a subagent process)";
const DEFERRED = "typescript deferred (diagnostics are incomplete)";

const reason = () => getFileDiagnosticSummaries()[0]?.uncheckedReason;
const write = (waiting?: string, silent: string[] = []) =>
	recordDiagnostics(
		FILE,
		[],
		undefined,
		1000,
		{
			...(waiting && { reason: waiting }),
			skipped: SKIPPED,
			...(silent.length > 0 && {
				scanners: { silentServerIds: [], otherReason: undefined },
			}),
		},
		new Set(silent),
	);

describe("widget record and a skipped scanner", () => {
	beforeEach(() => clearWidgetState());

	it("keeps the skip when the owed server answers", () => {
		write(DEFERRED, ["typescript"]);
		expect(reason()).toBe(`${SAID}; ${DEFERRED}`);

		settleOwedServer(
			{ filePath: FILE, serverId: "typescript", markedAtMs: 2000 },
			"answered",
		);

		expect(reason()).toBe(SAID);
	});

	it("keeps the skip when a deferred run settles clean", () => {
		write(DEFERRED);

		recordDeferredRunnerOutcome(FILE, "lsp", [], undefined, "clear");

		expect(reason()).toBe(SAID);
	});

	it("drops only the scanners a later scan asked", () => {
		write();

		reconcileScanDiagnostics(
			FILE,
			[],
			true,
			undefined,
			2000,
			false,
			new Set(["opengrep"]),
		);
		expect(reason()).toBe("opengrep not run (a subagent process)");

		reconcileScanDiagnostics(FILE, [], true, undefined, 3000);
		expect(reason()).toBeUndefined();
	});

	it("survives a session restore, and an older record loads", () => {
		write();
		const saved = exportWidgetState();
		clearWidgetState();
		importWidgetState(saved);
		expect(reason()).toBe(SAID);

		for (const file of saved.files) delete file.skipped;
		clearWidgetState();
		importWidgetState(saved);
		expect(reason()).toBeUndefined();
	});
});
