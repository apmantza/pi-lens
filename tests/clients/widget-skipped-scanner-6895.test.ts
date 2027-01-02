/**
 * #6895: the scanners a session left out are their own fact on the widget
 * record. Recurrence prevented: a late or deferred answer ended the whole
 * unchecked reason and the file read clean.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
	_resetDiagnosticsPublishForTests,
	BUS_DIAGNOSTICS_EVENT,
	type PilensDiagnosticsPayload,
} from "../../clients/diagnostics-publish.js";
import type { SkippedScanners } from "../../clients/dispatch/auxiliary-lsp.js";
import { wireBus } from "../../clients/live-bus-emitter.js";
import {
	advanceWidgetTurn,
	clearWidgetState,
	exportWidgetState,
	getFileDiagnosticSummaries,
	importWidgetState,
	recordDeferredRunnerOutcome,
	recordDiagnostics,
	reconcileScanDiagnostics,
	renderWidget,
	settleOwedServer,
} from "../../clients/widget-state.js";
import { wireBus } from "../../clients/live-bus-emitter.js";
import { setupTestEnvironment } from "./test-utils.js";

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

	// #6900 V2: each reader of the record that shows or keeps the reason.
	it("says the skip on the bus and the footer, and keeps the record", async () => {
		const env = setupTestEnvironment("pi-lens-skip-6895-");
		const sent: PilensDiagnosticsPayload[] = [];
		wireBus(() => (name, payload) => {
			if (name === BUS_DIAGNOSTICS_EVENT)
				sent.push(payload as PilensDiagnosticsPayload);
		});
		try {
			const file = path.join(env.tmpDir, "a.ts");
			fs.writeFileSync(file, "export const a = 1;\n");
			recordDiagnostics(file, [], undefined, undefined, { skipped: SKIPPED });
			await Promise.resolve();
			expect(sent.at(-1)?.unchecked?.map((u) => u.reason)).toEqual([SAID]);

			const footer = renderWidget(200, { fg: (_, text) => text });
			expect(footer.join("\n")).toContain(`a.ts: ${SAID}`);
			expect(footer.join("\n")).toContain("1 unchecked");
			expect(footer.join("\n")).toMatch(/⚠ a\.ts/);

			advanceWidgetTurn(1);
			advanceWidgetTurn(1);
			expect(reason()).toBe(SAID);
		} finally {
			wireBus(undefined);
			_resetDiagnosticsPublishForTests();
			env.cleanup();
		}
	});
});
