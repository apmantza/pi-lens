/**
 * `--lens-warnings-as-errors` (`warningsAsErrors.enabled`): a warning the
 * agent's own edit put on an edited line blocks like an error, the way a
 * compiler's -Werror does, so the work does not count as done and the commit
 * guard gates on it.
 *
 * The promotion lives where the delta already promotes a new unused value
 * (`promoteDeltaFindingsToBlockers` in `clients/dispatch/dispatcher.ts`): it
 * sets `semantic: "blocking"` once, and every consumer that asks whether a
 * finding blocks (the STOP block, the inline-blocker record and commit gate,
 * the widget's `isBlocking`, the footer and the turn-end sweep) reads that one
 * verdict. Each case drives the real `dispatchForFile`; the widget cases feed
 * its result to the real widget store.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	_resetDeferredForTests,
	_resetStateCacheForTests,
} from "../../../clients/diagnostic-dispositions.js";
import {
	clearCoverageNoticeState,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { earlierLookFactKey } from "../../../clients/dispatch/earlier-look.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import {
	type Diagnostic,
	faultResult,
	type ModifiedRange,
	type RunnerGroup,
} from "../../../clients/dispatch/types.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import {
	clearWidgetState,
	getWidgetBlockingFilesForSweep,
	getWidgetSummary,
	isBlocking,
	markWidgetFileBlockersStale,
	recordDiagnostics,
} from "../../../clients/widget-state.js";
import { createLensDiagnosticMarkTool } from "../../../tools/lens-diagnostic-mark.js";
import { createMockRunner } from "../../mocks/runner-factory.js";
import { setupTestEnvironment } from "../test-utils.js";

const FLAG = "lens-warnings-as-errors";
const REASON_FRAGMENT = "blocks under --lens-warnings-as-errors";
const EDITED: ModifiedRange[] = [{ start: 4, end: 6 }];

function warning(line: number, fields: Partial<Diagnostic> = {}): Diagnostic {
	return {
		id: `reporter-${line}`,
		message: `Prefer const at line ${line}`,
		filePath: "test.ts",
		line,
		severity: "warning",
		semantic: "warning",
		tool: "reporter",
		rule: "prefer-const",
		...fields,
	};
}

function flags(set: readonly string[]): { getFlag: (name: string) => boolean } {
	return { getFlag: (name: string) => set.includes(name) };
}

interface DispatchOptions {
	flagsOn?: readonly string[];
	ranges?: ModifiedRange[] | undefined;
	/** The delta baseline a prior dispatch left; omitted = first dispatch. */
	baseline?: Diagnostic[];
	cwd?: string;
	file?: string;
	/** The file's current bytes, as the pipeline stores them before dispatch. */
	content?: string;
}

async function dispatchOnce(
	diagnostics: Diagnostic[],
	options: DispatchOptions = {},
) {
	const registry = new RunnerRegistry();
	registry.register(
		createMockRunner({
			id: "reporter",
			appliesTo: ["jsts"],
			runResult: { status: "succeeded", diagnostics, semantic: "warning" },
		}),
	);
	const facts = new FactStore();
	const cwd = options.cwd ?? "/project";
	const file = options.file ?? "test.ts";
	if (options.baseline) {
		facts.setBoundedSessionFact(
			`session.baseline.${normalizeMapKey(path.resolve(cwd, file))}`,
			options.baseline,
		);
		facts.setBoundedSessionFact(earlierLookFactKey(path.resolve(cwd, file)), {
			runnerIds: new Set(["reporter"]),
			serverIds: new Set(),
			silentServerIds: new Set(),
		});
	}
	const ctx = createDispatchContext(
		file,
		cwd,
		flags(options.flagsOn ?? [FLAG]),
		facts,
		undefined,
		"ranges" in options ? options.ranges : EDITED,
	);
	facts.setFileFact(
		ctx.filePath,
		"file.content",
		options.content ?? "code\n".repeat(50),
	);
	const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["reporter"] }];
	return dispatchForFile(ctx, groups, registry);
}

beforeEach(() => {
	clearCoverageNoticeState();
	clearWidgetState();
});

afterEach(() => {
	clearWidgetState();
});

describe("warnings as errors at the dispatch seam", () => {
	it("leaves a new warning on an edited line advisory while the toggle is off", async () => {
		const result = await dispatchOnce([warning(5)], {
			flagsOn: [],
			baseline: [],
		});
		expect(result.diagnostics.map((d) => d.semantic)).toEqual(["warning"]);
		expect(result.hasBlockers).toBe(false);
		expect(result.blockerOutput).not.toContain(REASON_FRAGMENT);
	});

	it("raises a new warning on an edited line to a blocker and says why in the STOP block", async () => {
		const result = await dispatchOnce([warning(5)], { baseline: [] });
		expect(result.blockers).toHaveLength(1);
		expect(result.blockers[0]).toMatchObject({
			line: 5,
			severity: "error",
			semantic: "blocking",
		});
		expect(result.hasBlockers).toBe(true);
		expect(result.blockerOutput).toContain(
			"🔴 STOP — 1 issue(s) must be fixed",
		);
		expect(result.blockerOutput).toContain("Prefer const at line 5");
		expect(result.blockerOutput).toContain(REASON_FRAGMENT);
		// The reason renders once, beneath the banner.
		expect(result.blockerOutput.split(REASON_FRAGMENT)).toHaveLength(2);
	});

	it("leaves a new warning outside the edited lines advisory", async () => {
		const result = await dispatchOnce([warning(5), warning(40)], {
			baseline: [],
		});
		const byLine = new Map(result.diagnostics.map((d) => [d.line, d]));
		expect(byLine.get(5)?.semantic).toBe("blocking");
		expect(byLine.get(40)?.semantic).toBe("warning");
		expect(byLine.get(40)?.severity).toBe("warning");
		expect(result.blockers.map((d) => d.line)).toEqual([5]);
	});

	it("promotes on a file's first dispatch only the warnings on the edited lines", async () => {
		// No delta baseline yet: every finding is new to the delta, so the edited
		// lines alone decide. The file's older warnings elsewhere stay advisory, and
		// nothing says they are new (#6636).
		const result = await dispatchOnce([warning(5), warning(40)]);
		expect(result.blockers.map((d) => d.line)).toEqual([5]);
		expect(result.diagnostics.map((d) => d.line)).toEqual([5]);
		expect(result.heldBackNotes?.map((d) => [d.line, d.semantic])).toEqual([
			[40, "warning"],
		]);
	});

	it("keeps a warning the file already had out of the STOP block, held back as promoted for the record", async () => {
		// Already in the baseline, so not this edit's: no STOP. The held-back copy
		// is promoted so a blocker recorded for it on the write that introduced it
		// stays pending (`carryRecordedBlockers` reads `heldBackPromoted`).
		const old = warning(5);
		const result = await dispatchOnce([old], { baseline: [old] });
		expect(result.hasBlockers).toBe(false);
		expect(result.blockers).toEqual([]);
		expect(result.heldBackPromoted?.map((d) => d.semantic)).toEqual([
			"blocking",
		]);
	});

	it("keeps a recorded promoted warning pending across a later write that names no lines", async () => {
		// An opaque write after the edit that introduced the warning: no new
		// warning is claimed, but the held-back copy still keeps its record.
		const old = warning(5);
		const result = await dispatchOnce([old], {
			baseline: [old],
			ranges: undefined,
		});
		expect(result.hasBlockers).toBe(false);
		expect(result.heldBackPromoted?.map((d) => d.semantic)).toEqual([
			"blocking",
		]);
		// The record and the commit gate through the real pipeline:
		// tests/index-4484-unfixed-blocker-witness.test.ts, "#5910 witness".
	});

	it("never promotes info or hint findings, nor a runner fault, on an edited line", async () => {
		const fault = faultResult(
			{ kind: "parser_error", failureMessage: "reporter crashed" },
			{
				id: "fault-6",
				message: "reporter crashed",
				filePath: "test.ts",
				tool: "reporter",
				line: 6,
			},
		).diagnostics;
		const result = await dispatchOnce(
			[
				warning(4, { id: "info-4", severity: "info" }),
				warning(5, { id: "hint-5", severity: "hint" }),
				warning(5, { id: "silent-5", rule: "summary", semantic: "silent" }),
				...fault,
			],
			{ baseline: [] },
		);
		expect(result.hasBlockers).toBe(false);
		expect(result.diagnostics.map((d) => d.semantic)).toEqual([
			"warning",
			"warning",
			"silent",
			"warning",
		]);
	});

	it("never promotes when the write named no lines", async () => {
		// An opaque write (a bash redirect, an observed replay) reaches dispatch
		// with no ranges: which lines the agent wrote is unknown, so none is
		// claimed as the agent's.
		const result = await dispatchOnce([warning(5)], {
			baseline: [],
			ranges: undefined,
		});
		expect(result.hasBlockers).toBe(false);
		expect(result.diagnostics[0]?.semantic).toBe("warning");
	});

	it("never promotes a warning that names no line", async () => {
		const result = await dispatchOnce(
			[warning(5, { id: "lineless", line: undefined })],
			{ baseline: [] },
		);
		expect(result.hasBlockers).toBe(false);
		expect(result.diagnostics[0]?.semantic).toBe("warning");
	});

	it("leaves a first dispatch's unused value to the delta, as without the toggle", async () => {
		// Only the delta raises an unused value (#3218); the toggle adds warnings,
		// never a first-dispatch unused hint.
		const result = await dispatchOnce([
			warning(5, {
				id: "unused-5",
				message: "'x' is declared but its value is never read.",
				severity: "hint",
				tool: "lsp",
				code: "6133",
			}),
		]);
		expect(result.hasBlockers).toBe(false);
		expect(result.diagnostics[0]?.semantic).toBe("warning");
	});

	it("never promotes a warning that cites another file at an edited line number", async () => {
		const result = await dispatchOnce(
			[warning(5, { id: "other-5", filePath: "other.ts" })],
			{ baseline: [] },
		);
		expect(result.hasBlockers).toBe(false);
		expect(result.diagnostics[0]?.semantic).toBe("warning");
	});

	it("promotes an edited-line warning with delta mode off", async () => {
		const result = await dispatchOnce([warning(5), warning(40)], {
			flagsOn: [FLAG, "no-delta"],
		});
		expect(result.blockers.map((d) => d.line)).toEqual([5]);
	});
});

describe("warnings as errors reach every blocking consumer through one verdict", () => {
	it("counts a promoted warning as a blocker in the footer and the turn-end sweep, and not once demoted", async () => {
		const filePath = "/project/test.ts";
		const off = await dispatchOnce([warning(5, { tool: "lsp" })], {
			flagsOn: [],
			baseline: [],
		});
		recordDiagnostics(filePath, off.diagnostics, 1);
		expect(getWidgetSummary()).toMatchObject({
			totalBlocking: 0,
			totalWarnings: 1,
		});
		expect(getWidgetBlockingFilesForSweep()).toEqual([]);

		clearWidgetState();
		const on = await dispatchOnce([warning(5, { tool: "lsp" })], {
			baseline: [],
		});
		recordDiagnostics(filePath, on.diagnostics, 1);
		expect(getWidgetSummary()).toMatchObject({
			totalBlocking: 1,
			totalWarnings: 0,
		});
		expect(getWidgetBlockingFilesForSweep().map((f) => f.filePath)).toEqual([
			filePath,
		]);

		// Demoted (dependency drift) is never blocking, promoted or not.
		expect(markWidgetFileBlockersStale(filePath, "dependency-drift")).toBe(
			true,
		);
		expect(getWidgetSummary().totalBlocking).toBe(0);
		expect(getWidgetBlockingFilesForSweep()).toEqual([]);
	});

	it("does not let a promoted warning outrank a disposition", async () => {
		const result = await dispatchOnce([warning(5)], { baseline: [] });
		const promoted = result.blockers[0] as Diagnostic;
		expect(isBlocking(promoted)).toBe(true);
		expect(isBlocking({ ...promoted, disposition: "false-positive" })).toBe(
			false,
		);
		expect(isBlocking({ ...promoted, disposition: "suppress" })).toBe(false);
		expect(isBlocking({ ...promoted, stale: true })).toBe(false);
	});
});

describe("warnings as errors and a stored false-positive mark", () => {
	let projectRoot: string;
	let cleanup: () => void;
	let previousDataDir: string | undefined;

	beforeEach(() => {
		({ tmpDir: projectRoot, cleanup } = setupTestEnvironment(
			"pi-lens-warnings-as-errors-",
		));
		previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(projectRoot, ".data");
		_resetDeferredForTests();
		_resetStateCacheForTests();
	});

	afterEach(() => {
		if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = previousDataDir;
		_resetStateCacheForTests();
		cleanup();
	});

	it("neither delivers nor promotes a warning the agent marked false-positive", async () => {
		const content = ["a", "b", "c", "let x = 1;", "e", "f", ""].join("\n");
		const fileAbs = path.join(projectRoot, "t.ts");
		fs.writeFileSync(fileAbs, content);
		const marked = warning(4, { filePath: fileAbs });

		const markTool = createLensDiagnosticMarkTool(() => projectRoot);
		const markResult = await markTool.execute(
			"call-1",
			{
				disposition: "false-positive",
				reason: "test",
				path: fileAbs,
				line: 4,
				tool: marked.tool,
				rule: marked.rule,
				message: marked.message,
			},
			undefined,
			() => {},
			{ cwd: projectRoot },
		);
		expect(markResult.isError).not.toBe(true);
		_resetStateCacheForTests();

		const result = await dispatchOnce([marked], {
			baseline: [],
			cwd: projectRoot,
			file: fileAbs,
			content,
		});
		expect(result.diagnostics).toEqual([]);
		expect(result.hasBlockers).toBe(false);
	});

	// #5910 review (AU5ww): the STOP block renders `L<n>: <message>` with no
	// tool or rule, so a mark made from it carries neither. Recurrence: the
	// output filter took that spelling only for a finding already blocking,
	// and a warning is promoted after the filter, so every dispatch promoted
	// and reported the marked warning again.
	const MARKED_CONTENT = [
		"a",
		"b",
		"c",
		"let x = 1;",
		"e",
		"let y = 2;",
		"g",
		...Array.from({ length: 33 }, (_, i) => `// filler ${i}`),
		"let z = 3;",
		"",
	].join("\n");

	async function markFromStopRow(fileAbs: string, finding: Diagnostic) {
		const markTool = createLensDiagnosticMarkTool(() => projectRoot);
		const markResult = await markTool.execute(
			"call-stop-row",
			{
				disposition: "false-positive",
				reason: "test",
				path: fileAbs,
				line: finding.line,
				message: finding.message,
			},
			undefined,
			() => {},
			{ cwd: projectRoot },
		);
		expect(markResult.isError).not.toBe(true);
		_resetStateCacheForTests();
	}

	function sameMessageAt(fileAbs: string, line: number): Diagnostic {
		return warning(line, {
			id: `reporter-same-${line}`,
			filePath: fileAbs,
			message: "Prefer const",
		});
	}

	it("honours a mark made from a STOP row on the warning it promotes, and only at that line", async () => {
		const fileAbs = path.join(projectRoot, "t.ts");
		fs.writeFileSync(fileAbs, MARKED_CONTENT);
		const marked = sameMessageAt(fileAbs, 4);
		const sibling = sameMessageAt(fileAbs, 6);
		const first = await dispatchOnce([marked, sibling], {
			baseline: [],
			cwd: projectRoot,
			file: fileAbs,
			content: MARKED_CONTENT,
		});
		expect(first.blockers.map((d) => `${d.rule}@${d.line}`)).toEqual([
			"prefer-const@4",
			"prefer-const@6",
		]);

		await markFromStopRow(fileAbs, marked);
		const result = await dispatchOnce([marked, sibling], {
			baseline: [],
			cwd: projectRoot,
			file: fileAbs,
			content: MARKED_CONTENT,
		});
		// The marked row is gone; the same message on another edited line is not.
		expect(result.blockers.map((d) => `${d.rule}@${d.line}`)).toEqual([
			"prefer-const@6",
		]);
	});

	it("honours a STOP-row mark on a recorded warning the delta holds back", async () => {
		// The turn-end re-serve of a recorded blocker renders it the same way.
		const fileAbs = path.join(projectRoot, "t.ts");
		fs.writeFileSync(fileAbs, MARKED_CONTENT);
		const old = sameMessageAt(fileAbs, 41);
		await markFromStopRow(fileAbs, old);
		const result = await dispatchOnce([old], {
			baseline: [old],
			cwd: projectRoot,
			file: fileAbs,
			content: MARKED_CONTENT,
		});
		expect(result.heldBackPromoted ?? []).toEqual([]);
	});

	// #6085 review F5: the promotion set holds the baseline's finding keys, so a
	// copy another lane listed before (another id, another tool) is one the delta
	// already held back. Recurrence: keying the set by id made a marked copy of
	// another lane come back as an advisory warning.
	it("honours a STOP-row mark on a warning whose baseline copy is another lane's", async () => {
		const fileAbs = path.join(projectRoot, "t.ts");
		fs.writeFileSync(fileAbs, MARKED_CONTENT);
		// A stored baseline holds the path the runner executor resolved, which is
		// `normalizeMapKey`'s spelling (`C:/...` on Windows), not the raw join; the
		// delta pairs on that spelling (#6122).
		const before = {
			...sameMessageAt(fileAbs, 41),
			id: "lsp-41",
			tool: "lsp",
			filePath: normalizeMapKey(fileAbs),
		};
		const now = sameMessageAt(fileAbs, 41);
		await markFromStopRow(fileAbs, now);
		const result = await dispatchOnce([now], {
			baseline: [before],
			cwd: projectRoot,
			file: fileAbs,
			content: MARKED_CONTENT,
		});
		expect(result.diagnostics).toEqual([]);
	});

	it("keeps a tool-less mark off an edited-line finding the dispatch never promotes", async () => {
		// An info finding is never promoted, nor is a warning with the toggle
		// off: no STOP row shows either.
		const fileAbs = path.join(projectRoot, "t.ts");
		fs.writeFileSync(fileAbs, MARKED_CONTENT);
		const info = { ...sameMessageAt(fileAbs, 4), severity: "info" as const };
		await markFromStopRow(fileAbs, info);
		const options = {
			baseline: [],
			cwd: projectRoot,
			file: fileAbs,
			content: MARKED_CONTENT,
		};
		const infoResult = await dispatchOnce([info], options);
		expect(infoResult.diagnostics.map((d) => d.line)).toEqual([4]);
		const off = await dispatchOnce([sameMessageAt(fileAbs, 4)], {
			...options,
			flagsOn: [],
		});
		expect(off.diagnostics.map((d) => d.line)).toEqual([4]);
	});

	it("never lets a tool-less deferral hide a warning it promotes", async () => {
		// A deferral is anchored without the line, so the STOP-row spelling of it
		// would hide every warning with that message (#1625 F1): it matches as a
		// blocker's does, by the strict anchor alone.
		const fileAbs = path.join(projectRoot, "t.ts");
		fs.writeFileSync(fileAbs, MARKED_CONTENT);
		const markTool = createLensDiagnosticMarkTool(() => projectRoot);
		const marked = sameMessageAt(fileAbs, 4);
		const markResult = await markTool.execute(
			"call-defer",
			{
				disposition: "defer",
				path: fileAbs,
				line: 4,
				message: marked.message,
			},
			undefined,
			() => {},
			{ cwd: projectRoot },
		);
		expect(markResult.isError).not.toBe(true);
		_resetStateCacheForTests();
		const result = await dispatchOnce([marked, sameMessageAt(fileAbs, 6)], {
			baseline: [],
			cwd: projectRoot,
			file: fileAbs,
			content: MARKED_CONTENT,
		});
		expect(result.blockers.map((d) => d.line)).toEqual([4, 6]);
	});

	it("keeps a tool-less mark off a warning the dispatch leaves advisory", async () => {
		// Line 41 is outside the edit and new to the delta: no STOP row shows
		// it, so only a mark with its own identity hides it (#5711 review r1 F1).
		const fileAbs = path.join(projectRoot, "t.ts");
		fs.writeFileSync(fileAbs, MARKED_CONTENT);
		const advisory = sameMessageAt(fileAbs, 41);
		await markFromStopRow(fileAbs, advisory);
		const result = await dispatchOnce([advisory], {
			baseline: [],
			cwd: projectRoot,
			file: fileAbs,
			content: MARKED_CONTENT,
		});
		expect(result.diagnostics.map((d) => `${d.semantic}@${d.line}`)).toEqual([
			"warning@41",
		]);
	});
});
