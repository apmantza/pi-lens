import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	__testing,
	admitWidgetDiagnosticsWrite,
	clearWidgetState,
	getFileDiagnosticSummaries,
	getFileDiagnostics,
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
	_resetStateCacheForTests,
} from "../../clients/diagnostic-dispositions.js";
import {
	_resetDispositionPublishForTests,
	wireDispositionBusEmitter,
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
		wireDispositionBusEmitter((_channel, data) => {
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
