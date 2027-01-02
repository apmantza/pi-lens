import { wireBus } from "../../clients/live-bus-emitter.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	__testing,
	countWidgetRowsNamedBy,
	admitWidgetDiagnosticsWrite,
	clearWidgetState,
	exportWidgetState,
	getFileDiagnosticSummaries,
	getFileDiagnostics,
	importWidgetState,
	reconcileStaleWidgetFiles,
	reconcileWidgetDisposition,
	recordDiagnostics,
	renderWidget,
	wireWidgetDispositionSubscriber,
} from "../../clients/widget-state.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	markDisposition,
	_resetDeferredForTests,
	_resetStateCacheForTests,
	anchorsForDiagnostic,
} from "../../clients/diagnostic-dispositions.js";
import { applyFindingPolicy } from "../../clients/dispatch/finding-policy.js";
import {
	_resetDispositionPublishForTests,
	type PilensDispositionPayload,
} from "../../clients/disposition-publish.js";
import { setupTestEnvironment } from "./test-utils.js";

const content = "const bad = true;\n";
const targetBase = {
	tool: "eslint",
	rule: "no-constant-condition",
	message: "Unexpected constant condition",
	line: 1,
};
const theme = { fg: (_color: string, value: string) => value };

let tempHome: string;
let filePath: string;
let testEnvironment: ReturnType<typeof setupTestEnvironment>;

beforeEach(() => {
	testEnvironment = setupTestEnvironment("pi-lens-1616-");
	tempHome = testEnvironment.tmpDir;
	process.env.PI_LENS_HOME = tempHome;
	filePath = path.join(tempHome, "fixture.ts");
	fs.writeFileSync(filePath, content);
	process.env.PI_LENS_BUS_PUBLISH = "1";
	clearWidgetState();
	_resetStateCacheForTests();
	_resetDispositionPublishForTests();
	resetDegradationLedger();
});

afterEach(() => {
	clearWidgetState();
	_resetStateCacheForTests();
	_resetDispositionPublishForTests();
	_resetDeferredForTests();
	resetDegradationLedger();
	delete process.env.PI_LENS_HOME;
	delete process.env.PI_LENS_BUS_PUBLISH;
	try {
		fs.unlinkSync(filePath);
	} catch {}
	testEnvironment.cleanup();
});

function recordFinding(): void {
	recordDiagnostics(filePath, [
		{
			...targetBase,
			severity: "error",
		},
	]);
}

function recordBlockingFinding(): void {
	recordDiagnostics(filePath, [
		{
			...targetBase,
			severity: "error",
			semantic: "blocking",
		},
	]);
}

describe("widget disposition reconciliation (#1616)", () => {
	it("keeps a blocking error counted when only a weak suppress mark exists", () => {
		// Prevents #1616's weak suppress anchor from hiding a blocking finding.
		recordBlockingFinding();
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"suppress",
		);

		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 1,
			errors: 1,
		});
		expect(getFileDiagnostics(filePath)).toEqual([
			expect.not.objectContaining({ disposition: "suppress" }),
		]);
	});

	it("marks false-positive findings suppressed immediately, with a visible bucket", () => {
		recordFinding();
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);

		const snapshot = __testing.getWidgetStateSnapshot();
		const diagnostic = getFileDiagnostics(filePath);
		expect(snapshot.files[0]).toMatchObject({ blocking: 0, errors: 0 });
		expect(diagnostic).toEqual([
			expect.objectContaining({ disposition: "false-positive" }),
		]);
		expect(renderWidget(100, theme).join("\n")).toContain("suppressed: 1");
	});

	it("keeps counts and annotates flagged findings", () => {
		recordFinding();
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"flagged",
		);

		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 1,
			errors: 1,
		});
		expect(getFileDiagnostics(filePath)).toEqual([
			expect.objectContaining({ flagged: true }),
		]);
	});

	it("restores counts when changed content removes the strict mark", () => {
		recordFinding();
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);
		fs.writeFileSync(filePath, "const bad = false;\n");
		recordFinding();

		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 1,
			errors: 1,
		});
	});

	it("host consumes the published disposition event", () => {
		recordFinding();
		let published: PilensDispositionPayload | undefined;
		wireBus(() => (_channel, data) => {
			published = data as PilensDispositionPayload;
		});
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);
		clearWidgetState();
		recordFinding();
		let subscribe!: (data: unknown) => void;
		wireWidgetDispositionSubscriber({
			events: { on: (_channel, handler) => ((subscribe = handler), () => {}) },
		});
		subscribe(published);

		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 0,
			errors: 0,
		});
	});

	it("records an absent widget record once per file", () => {
		reconcileWidgetDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);
		reconcileWidgetDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);

		expect(getDegradationSummary()).toEqual([
			expect.objectContaining({
				kind: "widget-disposition-reconcile-fallback",
				count: 1,
				latestReasons: [
					expect.objectContaining({
						subject: filePath,
						reason: "the marked finding's widget record is absent",
					}),
				],
			}),
		]);
	});

	// #4625: the stale sweep keeps a record whose findings it shed as unfinished
	// evidence. A mark only re-tags the rows a record already holds; it says
	// nothing about whether the file was analysed again, so it must not turn
	// that record into a final snapshot (a file that never re-ran reading ✓).
	it("keeps a retained stale record unfinished, and unreported, when a mark reconciles it", async () => {
		recordFinding();
		const changed = new Date(Date.now() + 60_000);
		fs.utimesSync(filePath, changed, changed);
		expect(await reconcileStaleWidgetFiles()).toBe(1);

		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);

		expect(
			getFileDiagnosticSummaries().map((s) => [s.filePath, s.hasFinalSnapshot]),
		).toEqual([[filePath, false]]);
		// The mark left the record's clock at the sweep, never below the file's
		// mtime, so the next sweep finds nothing new to report.
		expect(await reconcileStaleWidgetFiles()).toBe(0);
	});

	it("marks during an in-flight dispatch and rejects the stale completion", async () => {
		// Prevents #1616's older dispatch completion from restoring stale counts.
		recordFinding();
		admitWidgetDiagnosticsWrite(filePath, 1);

		const staleCompletion = Promise.resolve().then(() =>
			recordDiagnostics(filePath, [{ ...targetBase, severity: "error" }], 1),
		);
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);
		await staleCompletion;

		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 0,
			errors: 0,
		});
		expect(getFileDiagnostics(filePath)).toEqual([
			expect.objectContaining({ disposition: "false-positive" }),
		]);
	});

	it("coalesces two marks in one tick without regressing the latest mark", () => {
		recordFinding();
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);

		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 0,
			errors: 0,
		});
		expect(getFileDiagnostics(filePath)).toEqual([
			expect.objectContaining({ disposition: "false-positive" }),
		]);
	});

	it("allows an unrelated later producer to publish its own snapshot", () => {
		recordFinding();
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);
		recordDiagnostics(filePath, [], 2);

		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 0,
			errors: 0,
		});
		// #3158: the later producer's snapshot IS published — the record's live
		// rows are gone and its counts are recomputed from the empty set — but the
		// disposition-tagged row survives as a RETAINED one, because deleting it
		// here is exactly what took the file out of the footer's `suppressed: N`
		// chip. `suppressedRetained` marks it "no live scan reports this", which is
		// what makes it retirable.
		expect(getFileDiagnostics(filePath)).toEqual([
			expect.objectContaining({
				disposition: "false-positive",
				suppressedRetained: true,
			}),
		]);
	});

	it("rejects a host disposition event with a non-string message", () => {
		// Prevents host payload drift from turning an invalid message into a mark.
		recordFinding();
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);
		clearWidgetState();
		recordFinding();
		let subscribe!: (data: unknown) => void;
		wireWidgetDispositionSubscriber({
			events: { on: (_channel, handler) => ((subscribe = handler), () => {}) },
		});
		subscribe({
			source: "pi-lens",
			cwd: process.cwd(),
			filePath,
			disposition: "false-positive",
			message: 42,
			tool: targetBase.tool,
			rule: targetBase.rule,
			line: targetBase.line,
		});

		expect(getFileDiagnostics(filePath)).toEqual([
			expect.not.objectContaining({ disposition: "false-positive" }),
		]);
	});
});

describe("a mark in the STOP block's form reaches the widget (#5967)", () => {
	// RECURRENCE GUARDED: #5967. The STOP block shows a blocker as
	// `L<n>: <message>`, so a mark made from it carries no tool and no rule.
	// The commit gate and the dispatcher honour that spelling for a blocker
	// (`inlineBlockerIdentities`), but the widget's mark reconcile matched only
	// the row's own tool and rule, so the footer and the session read kept the
	// blocker the gate had let go.
	const stopForm = {
		message: targetBase.message,
		line: targetBase.line,
	};

	it("releases a blocking row marked false-positive in the STOP form", () => {
		recordBlockingFinding();
		markDisposition(
			process.cwd(),
			{ ...stopForm, cwd: process.cwd(), filePath, content },
			"false-positive",
		);

		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 0,
		});
		expect(getFileDiagnostics(filePath)).toEqual([
			expect.objectContaining({ disposition: "false-positive" }),
		]);
	});

	it("releases a blocking row marked with its rule and no tool (the lens_diagnostics form)", () => {
		// `lens_diagnostics` shows the rule as `[rule]` and the mark tool's `tool`
		// is optional, so this is the third displayed form #5967 names.
		recordBlockingFinding();
		markDisposition(
			process.cwd(),
			{
				...stopForm,
				rule: targetBase.rule,
				cwd: process.cwd(),
				filePath,
				content,
			},
			"false-positive",
		);

		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 0,
		});
	});

	it("releases a flagged blocker once its STOP form is marked false-positive", () => {
		// RECURRENCE GUARDED: PR #6271 thread (CodeRabbit). The round-1 lookup
		// returned the first stored entry over all spellings, so an earlier weak
		// `flagged` mark on the full identity shadowed the strict STOP-form
		// false-positive and the row stayed blocking. The tag now comes from the
		// mark that disposes the row.
		recordBlockingFinding();
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"flagged",
		);
		markDisposition(
			process.cwd(),
			{ ...stopForm, cwd: process.cwd(), filePath, content },
			"false-positive",
		);

		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 0,
		});
	});

	it("keeps a warning row the STOP-form mark does not name", () => {
		// The STOP block shows blockers only, so only a blocker takes its
		// spellings; a warning keeps its own identity (#5711 review r1 F1).
		recordFinding();
		markDisposition(
			process.cwd(),
			{ ...stopForm, cwd: process.cwd(), filePath, content },
			"false-positive",
		);

		expect(getFileDiagnostics(filePath)).toEqual([
			expect.not.objectContaining({ disposition: "false-positive" }),
		]);
	});

	it("keeps a blocking row a STOP-form mark of another line does not name", () => {
		// The bare spelling matches a blocker by its strict anchor only: the
		// message and the hash of the marked line.
		const twoLines = `${content}const other = 1;\n`;
		fs.writeFileSync(filePath, twoLines);
		recordBlockingFinding();
		markDisposition(
			process.cwd(),
			{
				...stopForm,
				line: 2,
				cwd: process.cwd(),
				filePath,
				content: twoLines,
			},
			"false-positive",
		);

		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 1,
		});
	});
});

describe("a false-positive keeps its tag when a defer names the same row (PR #6271 thread)", () => {
	// RECURRENCE GUARDED: CodeRabbit thread PRRT_kwDORt8rec7FGIBn on PR #6271.
	// Round 2 took the widget's tag from the first mark the shared filter
	// matched, and that filter checked defer first. An error with no
	// `semantic` marked false-positive and deferred lost its tag, so the
	// footer counted it blocking while the filter hid it. Master tagged from
	// the persisted store, where a defer never lives. Both orders are pinned.
	const mark = (disposition: "false-positive" | "defer") =>
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			disposition,
		);

	it.each([
		["false-positive, then defer", ["false-positive", "defer"]],
		["defer, then false-positive", ["defer", "false-positive"]],
	] as const)(
		"%s: the widget and the shared filter both hide it",
		(_, order) => {
			recordFinding();
			for (const disposition of order) mark(disposition);

			expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
				blocking: 0,
			});
			expect(getFileDiagnostics(filePath)).toEqual([
				expect.objectContaining({ disposition: "false-positive" }),
			]);
			const { kept } = applyFindingPolicy(
				[{ ...targetBase, severity: "error" }],
				{ cwd: process.cwd(), filePath, content, policyMap: undefined },
			);
			expect(kept).toEqual([]);
		},
	);
});

describe("a mark spelled from a multi-line blocker's first line (#5967 review r2 F1)", () => {
	// RECURRENCE GUARDED: #5967 review r2 F1. The widget stored each message on
	// one line and matched on that copy, so the first line the STOP block shows
	// for a multi-line blocker (#5367, a tsc elaboration) named no widget row:
	// the gate let the blocker go while the footer and the session read kept it.
	const raw = "No overload matches this call.\n  Overload 1 of 2 failed.";
	const firstLine = { message: "No overload matches this call.", line: 1 };
	const markFirstLine = () =>
		markDisposition(
			process.cwd(),
			{ ...firstLine, cwd: process.cwd(), filePath, content },
			"false-positive",
		);
	const blocking = () => __testing.getWidgetStateSnapshot().files[0]?.blocking;

	it("releases the row, which keeps the raw message beside its one-line text", () => {
		recordDiagnostics(filePath, [
			{
				tool: "lsp",
				message: raw,
				line: 1,
				severity: "error",
				semantic: "blocking",
			},
		]);
		expect(getFileDiagnostics(filePath)?.[0]).toMatchObject({
			message: "No overload matches this call. Overload 1 of 2 failed.",
			rawMessage: raw,
		});
		markFirstLine();
		expect(blocking()).toBe(0);
	});

	it("keeps the raw message across a save and a resume", () => {
		recordDiagnostics(filePath, [
			{
				tool: "lsp",
				message: raw,
				line: 1,
				severity: "error",
				semantic: "blocking",
			},
		]);
		const saved = JSON.parse(JSON.stringify(exportWidgetState()));
		clearWidgetState();
		expect(importWidgetState(saved)).toBe(true);
		expect(getFileDiagnostics(filePath)?.[0]).not.toHaveProperty(
			"messageFlattened",
		);
		markFirstLine();
		expect(blocking()).toBe(0);
	});

	it("does not call a one-line row this build saved flattened", () => {
		// The snapshot marker is what tells a row this build saved (no
		// `rawMessage`, because flattening changed nothing) from a row an older
		// build saved. Without it every resumed one-line row would read as
		// degraded and leave a record on the next mark.
		recordFinding();
		const saved = JSON.parse(JSON.stringify(exportWidgetState()));
		clearWidgetState();
		expect(importWidgetState(saved)).toBe(true);
		expect(getFileDiagnostics(filePath)?.[0]).not.toHaveProperty(
			"messageFlattened",
		);
		markDisposition(
			process.cwd(),
			{ ...targetBase, cwd: process.cwd(), filePath, content },
			"false-positive",
		);
		expect(getDegradationSummary()).toEqual([]);
	});

	it("tags a first-line false-positive on a row whose whole message is deferred", () => {
		// RECURRENCE GUARDED: PR #6271 thread PRRT_kwDORt8rec7FGIBn, across
		// spellings. The whole message is matched before its first line, so a
		// defer on the whole message was the first match; the false-positive on
		// the first line must still take the decision, or the row loses its tag
		// and counts as blocking.
		recordDiagnostics(filePath, [
			{ ...targetBase, message: raw, severity: "error" },
		]);
		markDisposition(
			process.cwd(),
			{ ...targetBase, message: raw, cwd: process.cwd(), filePath, content },
			"defer",
		);
		markDisposition(
			process.cwd(),
			{ ...targetBase, ...firstLine, cwd: process.cwd(), filePath, content },
			"false-positive",
		);
		expect(blocking()).toBe(0);
		expect(getFileDiagnostics(filePath)).toEqual([
			expect.objectContaining({ disposition: "false-positive" }),
		]);
	});

	describe("a row saved by v4.6.2, before the raw message was kept", () => {
		// Fixture: what 4.6.2's exportWidgetState wrote for this blocker. It has
		// only the flattened message, and no `rawMessages` marker.
		const legacy = () => {
			const saved = JSON.parse(
				fs.readFileSync(
					path.resolve(__dirname, "../fixtures/widget-state/saved-v4.6.2.json"),
					"utf8",
				),
			);
			saved.files[0].filePath = filePath;
			expect(importWidgetState(saved)).toBe(true);
		};

		it("parses and matches a mark of the text it has", () => {
			legacy();
			expect(getFileDiagnostics(filePath)?.[0]).toMatchObject({
				messageFlattened: true,
			});
			markDisposition(
				process.cwd(),
				{ message: raw, line: 1, cwd: process.cwd(), filePath, content },
				"false-positive",
			);
			expect(blocking()).toBe(0);
		});

		it("records the lost first-line match once per file, however many marks", () => {
			legacy();
			markFirstLine();
			markFirstLine();
			expect(blocking()).toBe(1);
			expect(getDegradationSummary()).toEqual([
				expect.objectContaining({
					kind: "widget-disposition-reconcile-fallback",
					count: 1,
					latestReasons: [
						expect.objectContaining({
							subject: filePath,
							reason: expect.stringContaining("flattened message"),
						}),
					],
				}),
			]);
		});

		it("stays marked flattened through the next save", () => {
			legacy();
			const saved = JSON.parse(JSON.stringify(exportWidgetState()));
			clearWidgetState();
			expect(importWidgetState(saved)).toBe(true);
			expect(getFileDiagnostics(filePath)?.[0]).toMatchObject({
				messageFlattened: true,
			});
		});
	});
});

describe("widget reconcile splits the marked file once (#1649)", () => {
	const many = Array.from({ length: 12 }, (_, i) => `bad${i}();`).join("\n");
	const rows = Array.from({ length: 12 }, (_, i) => ({
		...targetBase,
		line: i + 1,
		severity: "error" as const,
	}));

	function markRow(line: number, disposition: "false-positive" | "flagged") {
		markDisposition(
			process.cwd(),
			{ ...targetBase, line, cwd: process.cwd(), filePath, content: many },
			disposition,
		);
	}

	it("splits once to filter the rows and stamp their spans", () => {
		fs.writeFileSync(filePath, many);
		recordDiagnostics(filePath, rows);
		markRow(2, "false-positive");
		markRow(3, "false-positive");
		const target = { ...targetBase, cwd: process.cwd(), filePath };
		expect(
			splitsOf(many, () =>
				reconcileWidgetDisposition(
					process.cwd(),
					target,
					"false-positive",
					many,
				),
			),
		).toBe(1);
		expect(
			getFileDiagnostics(filePath)?.filter(
				(row) => row.anchorSpan !== undefined,
			),
		).toHaveLength(2);
	});

	it("splits once when a rescan collides with the suppressed rows", () => {
		fs.writeFileSync(filePath, many);
		recordDiagnostics(filePath, rows);
		markRow(2, "false-positive");
		markRow(3, "false-positive");
		expect(splitsOf(many, () => recordDiagnostics(filePath, rows))).toBe(1);
	});

	it("counts the rows a flagged mark names without splitting", () => {
		fs.writeFileSync(filePath, many);
		recordDiagnostics(filePath, rows);
		const { weak } = anchorsForDiagnostic(
			process.cwd(),
			filePath,
			targetBase,
			many,
		);
		let named: number | undefined;
		expect(
			splitsOf(many, () => {
				named = countWidgetRowsNamedBy(
					process.cwd(),
					filePath,
					weak,
					many,
					"flagged",
				);
			}),
		).toBe(0);
		expect(named).toBe(12);
	});
});

/** Counts `split` calls on exactly this text while `run` runs (#1649). */
function splitsOf(text: string, run: () => void): number {
	const real = String.prototype.split;
	let count = 0;
	const spy = vi.spyOn(String.prototype, "split").mockImplementation(function (
		this: string,
		...args: unknown[]
	) {
		if (String(this) === text) count += 1;
		return real.apply(this, args as never) as string[];
	});
	try {
		run();
	} finally {
		spy.mockRestore();
	}
	return count;
}
