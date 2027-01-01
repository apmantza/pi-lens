import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	_resetDeferredForTests,
	_resetStateCacheForTests,
	getDisposition,
	isDeferredThisSession,
} from "../../clients/diagnostic-dispositions.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	__testing,
	clearWidgetState,
	markWidgetFileBlockersStale,
	recordDiagnostics,
	retireWidgetDependencyDriftBlockers,
} from "../../clients/widget-state.js";
import { toDisplayPath } from "../../clients/path-utils.js";
import { createLensDiagnosticMarkTool } from "../../tools/lens-diagnostic-mark.js";
import { withPlatform } from "../support/platform-stub.js";
import {
	createCaseAliasFixture,
	pinFixtureHome,
	removeTempDirSync,
} from "../clients/test-utils.js";

let tmpDir: string;
let previousDataDir: string | undefined;

beforeEach(() => {
	tmpDir = fs.realpathSync.native(
		fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-mark-tool-")),
	);
	previousDataDir = process.env.PILENS_DATA_DIR;
	process.env.PILENS_DATA_DIR = path.join(tmpDir, "data");
	_resetDeferredForTests();
	_resetStateCacheForTests();
	clearWidgetState();
});

afterEach(() => {
	if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
	else process.env.PILENS_DATA_DIR = previousDataDir;
	removeTempDirSync(tmpDir);
	clearWidgetState();
});

function writeFile(name: string, content: string): string {
	const p = path.join(tmpDir, name);
	fs.writeFileSync(p, content);
	return p;
}

const tool = createLensDiagnosticMarkTool(() => tmpDir);

async function run(params: Record<string, unknown>) {
	return tool.execute("call-1", params, undefined, () => {}, { cwd: tmpDir });
}

/**
 * #4187 R4-1: a capture bridge mounted the way a co-process extension reads it,
 * so the assertions below see the entry the tool really sends.
 */
const MUTATION_BRIDGE_KEY = Symbol.for("pi-lens:mutation-bridge");
type RecordedEntry = {
	filePath: string;
	kind: string;
	consumer?: string;
	provenance?: string;
	toolCallId?: string;
	sessionId?: string;
};
const recordedEntries: RecordedEntry[] = [];
Object.defineProperty(globalThis, MUTATION_BRIDGE_KEY, {
	value: Object.freeze({
		version: 1 as const,
		recordMutation(entry: RecordedEntry): boolean {
			recordedEntries.push(entry);
			return true;
		},
	}),
	writable: false,
	configurable: false,
	enumerable: false,
});

describe("lens_diagnostic_mark tool (#690)", () => {
	it("disposition=suppress writes the inline comment into the real file AND records a store entry", async () => {
		writeFile("a.ts", "const a = 1;\nconst target = bad();\n");
		const result = await run({
			filePath: "a.ts",
			line: 2,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "suppress",
		});

		expect(result.isError).toBeFalsy();
		const updated = fs.readFileSync(path.join(tmpDir, "a.ts"), "utf-8");
		expect(updated).toContain("// pi-lens-ignore: no-bad");

		const anchor = (result.details as { anchor: string }).anchor;
		expect(anchor.startsWith("ddw:")).toBe(true);
		expect(getDisposition(tmpDir, anchor)?.disposition).toBe("suppress");
	});

	it("disposition=suppress keeps CRLF line endings (#5686)", async () => {
		writeFile("crlf.ts", "const a = 1;\r\nconst target = bad();\r\n");
		const result = await run({
			filePath: "crlf.ts",
			line: 2,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "suppress",
		});

		expect(result.isError).toBeFalsy();
		const updated = fs.readFileSync(path.join(tmpDir, "crlf.ts"), "utf-8");
		expect(updated).toBe(
			"const a = 1;\r\n// pi-lens-ignore: no-bad\r\nconst target = bad();\r\n",
		);
	});

	it("disposition=suppress keeps mixed endings; the new line takes the flagged line's (#5686)", async () => {
		writeFile(
			"mixed.ts",
			"const a = 1;\nconst b = 2;\r\nconst target = bad();\r\n",
		);
		const result = await run({
			filePath: "mixed.ts",
			line: 4,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "suppress",
		});

		expect(result.isError).toBeFalsy();
		const updated = fs.readFileSync(path.join(tmpDir, "mixed.ts"), "utf-8");
		expect(updated).toBe(
			"const a = 1;\nconst b = 2;\r\n// pi-lens-ignore: no-bad\r\nconst target = bad();\r\n",
		);
	});

	it("disposition=suppress without a rule errors", async () => {
		writeFile("a.ts", "const target = bad();\n");
		const result = await run({
			filePath: "a.ts",
			line: 1,
			message: "bad call",
			disposition: "suppress",
		});
		expect(result.isError).toBe(true);
	});

	it("disposition=defer leaves the file untouched and isDeferredThisSession is true for the returned anchor", async () => {
		const content = "const target = bad();\n";
		writeFile("a.ts", content);
		const result = await run({
			filePath: "a.ts",
			line: 1,
			message: "bad call",
			rule: "no-bad",
			disposition: "defer",
		});
		expect(result.isError).toBeFalsy();
		expect(fs.readFileSync(path.join(tmpDir, "a.ts"), "utf-8")).toBe(content);
		const anchor = (result.details as { anchor: string }).anchor;
		expect(isDeferredThisSession(tmpDir, anchor)).toBe(true);
	});

	it("a mark on a file pi-lens holds no findings for yet answers marked (#5967)", async () => {
		// RECURRENCE GUARDED: #5967's match count must not call a mark made
		// before the file's first scan one that "hides nothing": the next
		// dispatch hides the finding it names. Only a file the widget holds a
		// record for can be counted.
		writeFile("a.ts", "const target = bad();\n");
		const result = await run({
			filePath: "a.ts",
			line: 1,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "false-positive",
		});
		expect(String(result.content[0]?.text)).toMatch(/marked false-positive/);
	});

	it("a mark naming none of the file's held findings says it hides nothing (#5967)", async () => {
		// RECURRENCE GUARDED: #5967, a mark that matched no row answered
		// "marked false-positive" while the gate stayed blocked.
		const absPath = writeFile("a.ts", "const target = bad();\n");
		recordDiagnostics(absPath, [
			{
				tool: "eslint",
				rule: "no-bad",
				message: "bad call",
				line: 1,
				severity: "error",
				semantic: "blocking",
			},
		]);
		const result = await run({
			filePath: "a.ts",
			line: 1,
			message: "bad call",
			rule: "no-other",
			tool: "eslint",
			disposition: "false-positive",
		});
		expect(String(result.content[0]?.text)).toMatch(/hides none/);
		expect((result.details as { named?: number }).named).toBe(0);
	});

	it("a second mark that names nothing does not claim a row an earlier mark hides (#5967)", async () => {
		// RECURRENCE GUARDED: the #5967 count is per mark. A row the full-form
		// mark already hides must not be counted for a later mark whose rule
		// names no held row, or that mark answers "marked" for nothing it does.
		const absPath = writeFile("a.ts", "const target = bad();\n");
		recordDiagnostics(absPath, [
			{
				tool: "eslint",
				rule: "no-bad",
				message: "bad call",
				line: 1,
				severity: "error",
				semantic: "blocking",
			},
		]);
		const mark = { filePath: "a.ts", line: 1, message: "bad call" };
		const first = await run({
			...mark,
			rule: "no-bad",
			tool: "eslint",
			disposition: "false-positive",
		});
		expect(String(first.content[0]?.text)).toMatch(/marked false-positive/);
		const second = await run({
			...mark,
			rule: "no-other",
			tool: "eslint",
			disposition: "false-positive",
		});
		expect(String(second.content[0]?.text)).toMatch(/hides none/);
	});

	it("a mark on a file never counts a row of its record that cites another file (#5967 review r1 F2)", async () => {
		// RECURRENCE GUARDED: #5967 review r1 F2. A row in a.ts's record that
		// cites b.yaml (#5020) anchors on b.yaml, so the widget keeps it after a
		// mark on a.ts:1. Counted against a.ts, the tool answered "marked" while
		// every reader kept the row.
		const absPath = writeFile("a.ts", "const target = bad();\n");
		const cited = writeFile("b.yaml", "key: value\n");
		recordDiagnostics(absPath, [
			{
				tool: "helm-lint",
				rule: "chart-values",
				message: "bad value",
				line: 1,
				severity: "error",
				semantic: "blocking",
				// The cite is the producer's own `filePath` (#5020).
				filePath: cited,
			},
		]);
		const result = await run({
			filePath: "a.ts",
			line: 1,
			message: "bad value",
			rule: "chart-values",
			tool: "helm-lint",
			disposition: "false-positive",
		});
		expect(String(result.content[0]?.text)).toMatch(/hides none/);
		expect((result.details as { named?: number }).named).toBe(0);
	});

	it("a suppress whose rule names no held row still answers suppressed (#5967 review r1 F4)", async () => {
		// RECURRENCE GUARDED: #5967 review r1 F4. The inline comment a suppress
		// writes is the enforcement whatever the store matched, so the count
		// must not turn its answer into "hides none".
		const absPath = writeFile("a.ts", "const target = bad();\n");
		recordDiagnostics(absPath, [
			{
				tool: "eslint",
				rule: "no-bad",
				message: "bad call",
				line: 1,
				severity: "error",
				semantic: "blocking",
			},
		]);
		const result = await run({
			filePath: "a.ts",
			line: 1,
			message: "bad call",
			rule: "no-other",
			tool: "eslint",
			disposition: "suppress",
		});
		expect(String(result.content[0]?.text)).toMatch(
			/suppressed \(inline pi-lens-ignore comment written/,
		);
	});

	it("a flagged mark on a held row answers flagged, though flagged hides nothing (#5967)", async () => {
		// RECURRENCE GUARDED: the #5967 count reads the filter, which never
		// drops a flagged row, so a counted `flagged` mark would always answer
		// "hides none" even when it names the row.
		const absPath = writeFile("a.ts", "const target = bad();\n");
		recordDiagnostics(absPath, [
			{
				tool: "eslint",
				rule: "no-bad",
				message: "bad call",
				line: 1,
				severity: "warning",
			},
		]);
		const result = await run({
			filePath: "a.ts",
			line: 1,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "flagged",
		});
		expect(String(result.content[0]?.text)).toMatch(/flagged to fix/);
	});

	it.each([
		["the STOP form, then the full identity", [false, true]],
		["the full identity, then the STOP form", [true, false]],
	] as const)(
		"two marks that both name one row both answer marked: %s (#5967 review r2 F5)",
		async (_, order) => {
			// RECURRENCE GUARDED: #5967 review r2 F5. The count credited a row to
			// the one mark the matcher saw first, so the other of two marks naming
			// the same row answered "hides none ... mark again" while the row was
			// hidden. Each mark alone hides it, so each answers marked.
			const absPath = writeFile("a.ts", "const target = bad();\n");
			recordDiagnostics(absPath, [
				{
					tool: "eslint",
					rule: "no-bad",
					message: "bad call",
					line: 1,
					severity: "error",
					semantic: "blocking",
				},
			]);
			for (const full of order) {
				const result = await run({
					filePath: "a.ts",
					line: 1,
					message: "bad call",
					...(full && { rule: "no-bad", tool: "eslint" }),
					disposition: "false-positive",
				});
				expect(String(result.content[0]?.text)).toMatch(
					/marked false-positive/,
				);
				expect((result.details as { named?: number }).named).toBe(1);
			}
		},
	);

	it("a flagged mark naming no held row says it matched no finding (#5967 review r2 F6)", async () => {
		// RECURRENCE GUARDED: #5967 review r2 F6. Round 2 stopped counting
		// flagged, so a flagged mark whose rule names no row answered "flagged
		// to fix" while the widget tagged nothing.
		const absPath = writeFile("a.ts", "const target = bad();\n");
		recordDiagnostics(absPath, [
			{
				tool: "eslint",
				rule: "no-bad",
				message: "bad call",
				line: 1,
				severity: "warning",
			},
		]);
		const result = await run({
			filePath: "a.ts",
			line: 1,
			message: "bad call",
			rule: "no-other",
			tool: "eslint",
			disposition: "flagged",
		});
		expect(String(result.content[0]?.text)).toMatch(/matched no finding/);
		expect((result.details as { named?: number }).named).toBe(0);
	});

	it("a STOP-form mark of a multi-line blocker's first line answers marked (#5967 review r2 F1)", async () => {
		// RECURRENCE GUARDED: #5967 review r2 F1. The widget stored the message
		// on one line and matched on that, so the first line the STOP block
		// shows (#5367) named no row: the gate let the blocker go while the
		// answer said "hides none" and the widget kept it.
		const absPath = writeFile("a.ts", "const target = bad();\n");
		recordDiagnostics(absPath, [
			{
				tool: "lsp",
				message: "No overload matches this call.\n  Overload 1 of 2 failed.",
				line: 1,
				severity: "error",
				semantic: "blocking",
			},
		]);
		const result = await run({
			filePath: "a.ts",
			line: 1,
			message: "No overload matches this call.",
			disposition: "false-positive",
		});
		expect(String(result.content[0]?.text)).toMatch(/marked false-positive/);
		expect((result.details as { named?: number }).named).toBe(1);
	});

	it("a first-line mark after a whole-message mark of one blocker answers marked (#5967 review r2 F5)", async () => {
		// RECURRENCE GUARDED: #5967 review r2 F5, within one spelling of the
		// finding. Both marks name the same STOP-form spelling, through its
		// whole message and through its first line; the second mark's anchor
		// must stay on the decision or it answers "hides none".
		const absPath = writeFile("a.ts", "const target = bad();\n");
		const raw = "No overload matches this call.\n  Overload 1 of 2 failed.";
		recordDiagnostics(absPath, [
			{
				tool: "lsp",
				message: raw,
				line: 1,
				severity: "error",
				semantic: "blocking",
			},
		]);
		for (const message of [raw, "No overload matches this call."]) {
			const result = await run({
				filePath: "a.ts",
				line: 1,
				message,
				disposition: "false-positive",
			});
			expect(String(result.content[0]?.text)).toMatch(/marked false-positive/);
		}
	});

	it("disposition=flagged records the disposition and getDisposition shows flagged with fix context", async () => {
		writeFile("a.ts", "const target = bad();\n");
		const result = await run({
			filePath: "a.ts",
			line: 1,
			message: "bad call",
			rule: "no-bad",
			disposition: "flagged",
			reason: "fix later",
		});
		expect(result.isError).toBeFalsy();
		const anchor = (result.details as { anchor: string }).anchor;
		const entry = getDisposition(tmpDir, anchor);
		expect(entry?.disposition).toBe("flagged");
		expect(entry?.reason).toBe("fix later");
		expect(entry?.line).toBe(1);
		expect(entry?.lineText).toBe("const target = bad();");
	});

	it("errors gracefully on an unreadable file path", async () => {
		const result = await run({
			filePath: "does-not-exist.ts",
			line: 1,
			message: "bad call",
			rule: "no-bad",
			disposition: "false-positive",
		});
		expect(result.isError).toBe(true);
		expect(String(result.content[0]?.text)).toMatch(/could not read/i);
	});
});

describe("lens_diagnostic_mark tool — line verification/reanchoring (#802)", () => {
	it("stale line + widget-state match on another line reanchors, storing the disposition with the CURRENT line's content hash", async () => {
		const absPath = writeFile(
			"a.ts",
			"const a = 1;\nconst b = 2;\nconst target = bad();\n",
		);
		// The finding is now recorded (by a fresher pipeline run) at line 3, but
		// the agent calls with the STALE line 2 it read earlier.
		recordDiagnostics(absPath, [
			{ tool: "eslint", rule: "no-bad", message: "bad call", line: 3 },
		]);
		const result = await run({
			filePath: "a.ts",
			line: 2,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "false-positive",
		});
		expect(result.isError).toBeFalsy();
		expect(String(result.content[0]?.text)).toContain("a.ts:3");
		expect(String(result.content[0]?.text)).toMatch(
			/reanchored from line 2 to 3/,
		);
		expect((result.details as { line: number }).line).toBe(3);

		// The stored strict anchor must hash line 3's ("const target = bad();")
		// content, not line 2's ("const b = 2;") — i.e. the SAME anchor a fresh
		// lens_diagnostics call against this file would derive.
		const anchor = (result.details as { anchor: string }).anchor;
		const entry = getDisposition(tmpDir, anchor);
		expect(entry?.disposition).toBe("false-positive");
	});

	// #3160: `widgetCrossCheck` looked up the RAW (possibly mis-cased) absPath
	// against `getFileDiagnostics`, which keys with `normalizeEphemeralMapKey`
	// — case-preserving on POSIX by design (no filesystem I/O on that hot
	// path). Production writers key from `ctx.filePath`, which
	// `createDispatchContext` already normalizes to the on-disk casing
	// (#2016/#3098), so a mis-cased `lens_diagnostic_mark` call derived a
	// DIFFERENT key than the one the widget stored under, missed the live
	// diagnostic, and silently fell through to the fuzzy fallback — exactly
	// the input the #802 cross-check exists for. `createCaseAliasFixture`
	// manufactures the identical kernel contract (two spellings, one file,
	// `realpath` reporting the on-disk one) with a case-variant symlink, so
	// this reproduces on the case-sensitive ubuntu Unit tests lane too — refs
	// #3098/#3159.
	it("mis-cased filePath still finds the live widget diagnostic to reanchor (#3160)", async (ctx) => {
		const fixture = createCaseAliasFixture(tmpDir, {
			content: "const a = 1;\nconst b = 2;\nconst target = bad();\n",
		});
		ctx.skip(fixture.skipReason !== undefined, fixture.skipReason ?? "");

		// The widget-state write side records under the on-disk casing (what
		// `ctx.filePath` always is in production) — never the caller's raw
		// mis-cased spelling.
		recordDiagnostics(fixture.onDisk, [
			{ tool: "eslint", rule: "no-bad", message: "bad call", line: 3 },
		]);

		const misCasedRelative = path.relative(tmpDir, fixture.rawMisCased);
		const result = await run({
			filePath: misCasedRelative,
			line: 2, // stale
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "false-positive",
		});

		expect(result.isError).toBeFalsy();
		expect(String(result.content[0]?.text)).toMatch(
			/reanchored from line 2 to 3/,
		);
		expect((result.details as { line: number }).line).toBe(3);
	});

	// #3184: the mark tool takes an ALREADY-absolute `filePath` argument
	// through untouched (`tools/lens-diagnostic-mark.ts:324-326`,
	// `path.isAbsolute(x) ? x : path.resolve(cwd, x)`), and before the
	// path-utils fix `normalizeMapKey` passed dot segments through on POSIX —
	// its casing arm returns the caller's spelling whenever
	// `adoptCanonicalCasing` changes nothing, and for `<dir>/../<dir>/a.ts` it
	// always does. So an agent-typed absolute path containing `/../` derived a
	// key no writer ever used (every canonical writer keys through
	// `path.resolve` first), the cross-check missed the live diagnostic, and
	// the mark silently fell through to the fuzzy fallback — the #802
	// cross-check's own defeat condition. The dot segment is built by string
	// CONCATENATION: `path.join`/`path.resolve` would fold it and make the
	// fixture vacuous.
	it("an absolute filePath with a dot segment still finds the live widget diagnostic to reanchor (#3184)", async () => {
		const absPath = writeFile(
			"a.ts",
			"const a = 1;\nconst b = 2;\nconst target = bad();\n",
		);
		// Canonical write, exactly as a per-edit dispatch keys it (ctx.filePath).
		recordDiagnostics(absPath, [
			{ tool: "eslint", rule: "no-bad", message: "bad call", line: 3 },
		]);

		const dotSegmentAbs = `${tmpDir}${path.sep}..${path.sep}${path.basename(tmpDir)}${path.sep}a.ts`;
		expect(dotSegmentAbs).toContain("..");
		expect(path.isAbsolute(dotSegmentAbs)).toBe(true);
		expect(fs.realpathSync.native(dotSegmentAbs)).toBe(
			fs.realpathSync.native(absPath),
		);

		const result = await run({
			filePath: dotSegmentAbs,
			line: 2, // stale
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "false-positive",
		});

		expect(result.isError).toBeFalsy();
		expect(String(result.content[0]?.text)).toMatch(
			/reanchored from line 2 to 3/,
		);
		expect((result.details as { line: number }).line).toBe(3);
	});

	// #2275 review F2: the widget footer's dependency-drift delivery cap stops
	// RENDERING a demoted row after N unconfirmed deliveries. It must not
	// splice the entry out of widget-state — this tool cross-checks that same
	// `allDiagnostics` list to reanchor, so a dropped record would silently
	// degrade every post-cap mark to the fuzzy fallback.
	it("still cross-checks a footer-capped dependency-drift demotion", async () => {
		const absPath = writeFile(
			"capped.ts",
			"const a = 1;\nconst b = 2;\nconst target = bad();\n",
		);
		recordDiagnostics(absPath, [
			{
				tool: "lsp",
				rule: "no-bad",
				message: "bad call",
				line: 3,
				severity: "error",
				semantic: "blocking",
			},
		]);
		expect(markWidgetFileBlockersStale(absPath, "dependency-drift")).toBe(true);
		expect(retireWidgetDependencyDriftBlockers(absPath)).toBe(true);

		const result = await run({
			filePath: "capped.ts",
			line: 2, // stale
			message: "bad call",
			rule: "no-bad",
			tool: "lsp",
			disposition: "false-positive",
		});
		expect(result.isError).toBeFalsy();
		expect(String(result.content[0]?.text)).toMatch(
			/reanchored from line 2 to 3/,
		);
		expect((result.details as { line: number }).line).toBe(3);
	});

	// #4689 item 3: the tool is an entry point, so the path it hands the stores
	// is the file's identity. The widget keys a record syntactically (#1020) and
	// the pipeline recorded this finding under the identity; a mark typed with
	// the link's spelling reached the store as that spelling, found no record,
	// and left the footer row untagged (a recorded
	// `widget-disposition-reconcile-fallback`).
	// RECURRENCE GUARDED: a mark through the other spelling of a file the
	// pipeline recorded never retired the widget row.
	it("a mark typed through a link retires the widget row recorded under the file's identity", async (ctx) => {
		const real = writeFile("real.ts", "const a = 1;\nconst target = bad();\n");
		try {
			fs.symlinkSync("real.ts", path.join(tmpDir, "link.ts"));
		} catch (err) {
			return ctx.skip(`cannot create symlinks here: ${String(err)}`);
		}
		resetDegradationLedger();
		recordDiagnostics(fs.realpathSync(real), [
			{
				tool: "eslint",
				rule: "no-bad",
				message: "bad call",
				line: 2,
				severity: "error",
				semantic: "blocking",
			},
		]);

		const result = await run({
			filePath: "link.ts",
			line: 2,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "false-positive",
		});

		expect(result.isError).toBeFalsy();
		expect(__testing.getWidgetStateSnapshot().files).toHaveLength(1);
		expect(__testing.getWidgetStateSnapshot().files[0]).toMatchObject({
			blocking: 0,
			errors: 0,
		});
		expect(getDegradationSummary().map((row) => row.kind)).not.toContain(
			"widget-disposition-reconcile-fallback",
		);
	});

	it("suppress with reanchor writes the comment above the CURRENT line, not the stale caller line", async () => {
		const absPath = writeFile(
			"a.ts",
			"const a = 1;\nconst b = 2;\nconst target = bad();\n",
		);
		recordDiagnostics(absPath, [
			{ tool: "eslint", rule: "no-bad", message: "bad call", line: 3 },
		]);
		const result = await run({
			filePath: "a.ts",
			line: 2, // stale
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "suppress",
		});
		expect(result.isError).toBeFalsy();
		const updated = fs.readFileSync(absPath, "utf-8").split(/\r?\n/);
		// Comment lands directly above the CURRENT (line 3) target, not above the
		// stale line 2.
		expect(updated[0]).toBe("const a = 1;");
		expect(updated[1]).toBe("const b = 2;");
		expect(updated[2]).toContain("pi-lens-ignore: no-bad");
		expect(updated[3]).toContain("const target = bad();");
	});

	it("no widget state + in-bounds non-empty line is accepted as-is (unchanged behavior)", async () => {
		const absPath = writeFile("a.ts", "const target = bad();\n");
		const result = await run({
			filePath: "a.ts",
			line: 1,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "suppress",
		});
		expect(result.isError).toBeFalsy();
		expect(String(result.content[0]?.text)).not.toMatch(/reanchored/);
		const updated = fs.readFileSync(absPath, "utf-8");
		expect(updated).toContain("pi-lens-ignore: no-bad");
	});

	it("out-of-bounds line with no widget-state match errors and writes nothing", async () => {
		writeFile("a.ts", "const target = bad();\n");
		const result = await run({
			filePath: "a.ts",
			line: 99,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "suppress",
		});
		expect(result.isError).toBe(true);
		expect(String(result.content[0]?.text)).toMatch(/refusing to suppress/i);
		const content = fs.readFileSync(path.join(tmpDir, "a.ts"), "utf-8");
		expect(content).toBe("const target = bad();\n");
	});

	it("blank line with no widget-state match and no plausible line nearby errors for suppress", async () => {
		// 15 blank lines — the target line (8) has no non-blank content within
		// the ± FUZZY_SEARCH_RADIUS window, so the fuzzy fallback has nothing
		// plausible to reanchor to.
		writeFile("a.ts", "\n".repeat(15));
		const result = await run({
			filePath: "a.ts",
			line: 8,
			message: "bad call",
			rule: "no-bad",
			tool: "eslint",
			disposition: "suppress",
		});
		expect(result.isError).toBe(true);
		expect(String(result.content[0]?.text)).toMatch(/refusing to suppress/i);
	});

	it("batch suppress two findings top-down in one file: both comments land correctly thanks to reanchoring", async () => {
		const absPath = writeFile(
			"a.ts",
			"const a = 1;\nconst first = bad1();\nconst mid = 2;\nconst second = bad2();\n",
		);
		// Both findings recorded at their real, current lines.
		recordDiagnostics(absPath, [
			{ tool: "eslint", rule: "no-bad", message: "bad call one", line: 2 },
			{ tool: "eslint", rule: "no-bad", message: "bad call two", line: 4 },
		]);

		// Suppress the FIRST finding (line 2) — top-down, as an agent naturally
		// would working through a findings list in order.
		const first = await run({
			filePath: "a.ts",
			line: 2,
			message: "bad call one",
			rule: "no-bad",
			tool: "eslint",
			disposition: "suppress",
		});
		expect(first.isError).toBeFalsy();

		// The second finding's line has NOT shifted in widget-state (it's a
		// stale snapshot from before this suppress ran), so the caller still
		// passes the ORIGINAL line 4 — but the real content has shifted to line
		// 5 because of the comment just inserted above line 2. Re-recording
		// widget-state to reflect the post-insert reality is what a fresh
		// lens_diagnostics call would do; simulate that here.
		recordDiagnostics(absPath, [
			{ tool: "eslint", rule: "no-bad", message: "bad call two", line: 5 },
		]);
		const second = await run({
			filePath: "a.ts",
			line: 4, // stale — pre-shift
			message: "bad call two",
			rule: "no-bad",
			tool: "eslint",
			disposition: "suppress",
		});
		expect(second.isError).toBeFalsy();
		expect(String(second.content[0]?.text)).toMatch(
			/reanchored from line 4 to 5/,
		);

		const finalLines = fs.readFileSync(absPath, "utf-8").split(/\r?\n/);
		// Comment for finding one directly above "const first = bad1();"
		const firstIdx = finalLines.findIndex((l) => l.includes("const first"));
		expect(finalLines[firstIdx - 1]).toContain("pi-lens-ignore: no-bad");
		// Comment for finding two directly above "const second = bad2();"
		const secondIdx = finalLines.findIndex((l) => l.includes("const second"));
		expect(finalLines[secondIdx - 1]).toContain("pi-lens-ignore: no-bad");
	});
});

// #4187 R4-1, R4-3 (T7): a suppress write carries no bytes of its own, so the
// read guard advances the file's authorship only when the entry says it was
// observed AND names the call whose `tool_call` checked that file. Recurrence:
// without `provenance` the record never advances (a file the agent authored
// costs a re-read), and without `toolCallId` the guard cannot license it, so it
// ends the authorship it should have kept. The guard half of the rule is pinned
// by tests/clients/runtime-tool-call.test.ts.
describe("lens_diagnostic_mark's suppress record names its call (#4187 R4-1)", () => {
	it("sends provenance observed and the suppress call's own id", async () => {
		recordedEntries.length = 0;
		const absPath = writeFile(
			"marked.ts",
			"const a = 1;\nconst target = bad();\n",
		);
		const result = await tool.execute(
			"call-4187-suppress",
			{
				filePath: "marked.ts",
				line: 2,
				message: "bad call",
				rule: "no-bad",
				tool: "eslint",
				disposition: "suppress",
			},
			undefined,
			() => {},
			{ cwd: tmpDir },
		);
		expect(result.isError).toBeFalsy();
		expect(recordedEntries).toEqual([
			expect.objectContaining({
				filePath: absPath,
				kind: "edit",
				consumer: "lens_diagnostic_mark",
				provenance: "observed",
				toolCallId: "call-4187-suppress",
			}),
		]);
	});

	it("names the session that called it, which owns the write's deferred pass (#4943)", async () => {
		// RECURRENCE GUARDED: #4943 R1. A subagent's suppress write was queued
		// under the coordinator's id, so the primary's settle formatted it.
		recordedEntries.length = 0;
		writeFile("owned.ts", "const a = 1;\nconst target = bad();\n");
		const result = await tool.execute(
			"call-4943-suppress",
			{
				filePath: "owned.ts",
				line: 2,
				message: "bad call",
				rule: "no-bad",
				tool: "eslint",
				disposition: "suppress",
			},
			undefined,
			() => {},
			{ cwd: tmpDir, sessionManager: { getSessionId: () => "session-sub" } },
		);
		expect(result.isError).toBeFalsy();
		expect(recordedEntries.map((entry) => entry.sessionId)).toEqual([
			"session-sub",
		]);
	});

	it("records no mutation for a disposition that writes nothing", async () => {
		recordedEntries.length = 0;
		writeFile("deferred.ts", "const a = 1;\nconst target = bad();\n");
		const result = await tool.execute(
			"call-4187-defer",
			{
				filePath: "deferred.ts",
				line: 2,
				message: "bad call",
				rule: "no-bad",
				tool: "eslint",
				disposition: "defer",
			},
			undefined,
			() => {},
			{ cwd: tmpDir },
		);
		expect(result.isError).toBeFalsy();
		expect(recordedEntries).toEqual([]);
	});
});

/**
 * #4577 M2: `path` is a host-supplied tool path, so it resolves through the
 * shared host resolver. A bare `path.resolve(cwd, filePath)` turned `~/x` into
 * `<cwd>/~/x`, the read at the top of the tool failed, and the disposition was
 * refused for a file that exists.
 */
describe("lens_diagnostic_mark path resolution (#4577 M2)", () => {
	it("resolves a ~ path to $HOME, not under the cwd", async () => {
		// #4591: the fixture HOME is outside the fixture root this file deletes.
		const { home, restore } = pinFixtureHome("diagnostic-mark-tilde");
		const homeFile = path.join(home, "proj", "tilde.ts");
		fs.mkdirSync(path.dirname(homeFile), { recursive: true });
		fs.writeFileSync(homeFile, "const a = 1;\nconst target = bad();\n");
		try {
			expect(os.homedir()).toBe(home);
			// #5417: a suppress is a source write, so the HOME project is the
			// session here (the call's cwd stays the fixture root, which `~` must
			// not resolve under).
			const homeTool = createLensDiagnosticMarkTool(() =>
				path.dirname(homeFile),
			);
			const result = await homeTool.execute(
				"call-1",
				{
					filePath: "~/proj/tilde.ts",
					line: 2,
					message: "bad call",
					rule: "no-bad",
					tool: "eslint",
					disposition: "suppress",
				},
				undefined,
				() => {},
				{ cwd: tmpDir },
			);
			expect(result.isError).toBeFalsy();
			// The comment landed in the HOME file the agent named: the pre-fix
			// join edited `<cwd>/~/proj/tilde.ts`, which does not exist, so the
			// tool refused the disposition entirely.
			expect(fs.readFileSync(homeFile, "utf-8")).toContain(
				"// pi-lens-ignore: no-bad",
			);
			expect(fs.existsSync(path.join(tmpDir, "~"))).toBe(false);
		} finally {
			restore();
		}
	});
});

describe("lens_diagnostic_mark win32 display paths", () => {
	function nestedFile(name: string, content: string): string {
		const file = path.join(tmpDir, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
		return file;
	}

	it("renders the unreadable-file refusal with native separators on win32", async () => {
		await withPlatform("win32", async () => {
			const result = await run({
				filePath: "src/missing.ts",
				line: 1,
				message: "bad call",
				rule: "no-bad",
				disposition: "false-positive",
			});
			expect(result.isError).toBe(true);
			expect(String(result.content[0]?.text)).toContain(
				`Could not read ${toDisplayPath("src/missing.ts")}:`,
			);
		});
	});

	it("renders the verification-error refusal with native separators on win32", async () => {
		await withPlatform("win32", async () => {
			nestedFile("src/a.ts", "const target = bad();\n");
			const result = await run({
				filePath: "src/a.ts",
				line: 99,
				message: "bad call",
				rule: "no-bad",
				disposition: "suppress",
			});
			expect(result.isError).toBe(true);
			expect(String(result.content[0]?.text)).toContain(
				`Refusing to suppress at ${toDisplayPath("src/a.ts")}:99`,
			);
		});
	});

	it("renders the unexpected-verification-failure refusal with native separators on win32", async () => {
		await withPlatform("win32", async () => {
			nestedFile("src/a.ts", "const target = bad();\n");
			const spy = vi.spyOn(fs.promises, "readFile").mockResolvedValueOnce({
				split() {
					throw new Error("boom");
				},
			} as never);
			try {
				const result = await run({
					filePath: "src/a.ts",
					line: 1,
					message: "bad call",
					rule: "no-bad",
					disposition: "suppress",
				});
				expect(result.isError).toBe(true);
				expect(String(result.content[0]?.text)).toContain(
					`Refusing to suppress at ${toDisplayPath("src/a.ts")}:1 — could not verify the line`,
				);
			} finally {
				spy.mockRestore();
			}
		});
	});

	it("renders the outside-root refusal with native separators on win32", async () => {
		await withPlatform("win32", async () => {
			nestedFile("src/a.ts", "const target = bad();\n");
			const project = path.join(tmpDir, "project");
			fs.mkdirSync(project, { recursive: true });
			const sessionTool = createLensDiagnosticMarkTool(() => project);
			const result = await sessionTool.execute(
				"call-1",
				{
					filePath: "src/a.ts",
					line: 1,
					message: "bad call",
					rule: "no-bad",
					disposition: "suppress",
				},
				undefined,
				() => {},
				{ cwd: tmpDir },
			);
			expect(result.isError).toBe(true);
			expect(String(result.content[0]?.text)).toContain(
				`Refusing to suppress at ${toDisplayPath("src/a.ts")}:1 — the file is outside the session's writable roots.`,
			);
		});
	});

	it("renders the recorded-mark location with native separators on win32", async () => {
		await withPlatform("win32", async () => {
			nestedFile("src/a.ts", "const target = bad();\n");
			const result = await run({
				filePath: "src/a.ts",
				line: 1,
				message: "bad call",
				rule: "no-bad",
				disposition: "flagged",
			});
			expect(result.isError).toBeFalsy();
			expect(String(result.content[0]?.text)).toContain(
				`${toDisplayPath("src/a.ts")}:1`,
			);
		});
	});
});

// #6375: recurrence: a refusal wrote `../../..` for a file outside the folder
// and the full path for a missing file inside it.
describe("lens_diagnostic_mark shown path", () => {
	const markText = async (filePath: string) => {
		const result = await run({
			filePath,
			rule: "no-x",
			message: "x",
			line: 1,
			tool: "t",
			disposition: "false-positive",
		});
		return result.content[0]?.text ?? "";
	};

	it("names a missing file inside the folder from the folder", async () => {
		expect(await markText("src/gone.ts")).toContain(
			`Could not read ${path.join("src", "gone.ts")}: `,
		);
	});

	it("names a file outside the folder by its full path", async () => {
		const outside = path.join(
			path.dirname(tmpDir),
			`${path.basename(tmpDir)}-out.ts`,
		);
		fs.writeFileSync(outside, "const a = 1;\n");
		try {
			const text = await markText(outside);
			expect(text).toContain(`${outside}:1 `);
			expect(text).not.toContain("..");
		} finally {
			fs.rmSync(outside, { force: true });
		}
	});
});
