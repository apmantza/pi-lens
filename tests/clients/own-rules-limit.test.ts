/**
 * #6911: the one size limit of pi-lens's own rules, at each consumer.
 *
 * Recurrence it prevents: one consumer had a limit (ast-grep) and its siblings
 * (tree-sitter, the fact providers and rules, the full scan, the import reader)
 * parsed a file of any size on the main thread.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	_getForwardImportParsesForTests,
	extractForwardImports,
} from "../../clients/blocker-freshness.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	registerProvider,
	runProviders,
} from "../../clients/dispatch/fact-runner.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import astGrepRunner from "../../clients/dispatch/runners/ast-grep-napi.js";
import factRulesRunner from "../../clients/dispatch/runners/fact-rules.js";
import treeSitterRunner from "../../clients/dispatch/runners/tree-sitter.js";
import { scanTruncationNotice } from "../../clients/lens-engine.js";
import {
	OWN_RULES_MAX_BYTES,
	releaseOverOwnRulesLimit,
	tooLargeForOwnRules,
} from "../../clients/own-rules-limit.js";
import { scanProjectDiagnostics } from "../../clients/project-diagnostics/scanner.js";
import { makeRunnerCtx } from "../support/runner-ctx.js";
import { removeTempDirSync } from "./test-utils.js";

// A head each scan lane finds something in, under the limit.
const HEAD =
	'debugger;\ntry { a(); } catch (e) {}\nif (a == null) { eval("1"); }\nconst p = new Promise(async () => {});\nexport const t = a ? true : false;\n';

let tmp: string;
let file: string;

/** A TypeScript file of exactly `bytes` bytes, mostly two-byte characters. */
function ofBytes(bytes: number): string {
	const head = "export const a = 1;\n// ";
	const rest = bytes - head.length;
	return head + "é".repeat(Math.floor(rest / 2)) + "x".repeat(rest % 2);
}

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-own-limit-"));
	file = path.join(tmp, "a.ts");
});
afterEach(() => {
	removeTempDirSync(tmp);
});

// Registered once beside the real providers, which the scanner's import loads.
let probeRuns = 0;
registerProvider({
	id: "probe",
	provides: ["file.probe"],
	coverage: null,
	requires: ["file.content"],
	appliesTo: () => true,
	run: () => {
		probeRuns++;
	},
});

describe("#6911 the limit", () => {
	it.each([
		[OWN_RULES_MAX_BYTES, false],
		[OWN_RULES_MAX_BYTES + 1, true],
	])("counts bytes, not characters: %i", (bytes, over) => {
		const content = ofBytes(bytes);
		expect(Buffer.byteLength(content)).toBe(bytes);
		expect(content.length).toBeLessThan(OWN_RULES_MAX_BYTES);
		fs.writeFileSync(file, content);
		expect(tooLargeForOwnRules(file, content)).toBe(over);
		expect(tooLargeForOwnRules(file)).toBe(over);
	});

	it("judges the bytes it is given, not the file's", () => {
		fs.writeFileSync(file, ofBytes(OWN_RULES_MAX_BYTES + 1));
		expect(tooLargeForOwnRules(file, "x")).toBe(false);
		fs.writeFileSync(file, "x");
		expect(tooLargeForOwnRules(file, ofBytes(OWN_RULES_MAX_BYTES + 1))).toBe(
			true,
		);
	});

	it("releases only the blockers its own rules alone recorded", () => {
		resetDegradationLedger();
		const own = { runnerId: "tree-sitter" };
		const others = [
			{ runnerId: "oxlint" },
			{ ...own, heldBy: [{ runnerId: "oxlint" }] },
			{ ...own, serverId: "ast-grep" },
		];
		const rows = [own, ...others];
		const facts = new FactStore();
		expect(releaseOverOwnRulesLimit(rows, file, "x", facts)).toEqual(rows);
		expect(
			releaseOverOwnRulesLimit(
				rows,
				file,
				ofBytes(OWN_RULES_MAX_BYTES + 1),
				facts,
			),
		).toEqual(others);
		expect(
			getDegradationSummary().find(
				(g) => g.kind === "blocker-released-too-large",
			)?.count,
		).toBe(1);
	});

	it("returns a released row as new when the own rules read again", () => {
		const facts = new FactStore();
		const row = { runnerId: "tree-sitter" };
		const over = ofBytes(OWN_RULES_MAX_BYTES + 1);
		expect(releaseOverOwnRulesLimit([row], file, over, facts)).toEqual([]);
		// Still over: the memory keeps the row until a read happens.
		expect(releaseOverOwnRulesLimit([], file, over, facts)).toEqual([]);
		// Shrunk through a linter's own autofix: the disk is still large, the
		// content the pipeline holds is under the limit.
		fs.writeFileSync(file, over);
		expect(releaseOverOwnRulesLimit([], file, "const a = 1;\n", facts)).toEqual(
			[row],
		);
		// Consumed once; a later write does not resurrect it.
		expect(releaseOverOwnRulesLimit([], file, "const a = 1;\n", facts)).toEqual(
			[],
		);
	});

	// Recurrence (#6921 review): a check that keeps the record hands over the
	// same row each time, and the list grew until the file shrank.
	it("returns a released row once however often the same record is released", () => {
		const facts = new FactStore();
		const row = { runnerId: "tree-sitter" };
		const over = ofBytes(OWN_RULES_MAX_BYTES + 1);
		releaseOverOwnRulesLimit([row], file, over, facts);
		releaseOverOwnRulesLimit([row], file, over, facts);
		expect(releaseOverOwnRulesLimit([], file, "const a = 1;\n", facts)).toEqual(
			[row],
		);
	});

	it("keeps recorded blockers beside a released one when the file shrinks back", () => {
		const facts = new FactStore();
		const own = { runnerId: "tree-sitter" };
		const lsp = { runnerId: "lsp", serverId: "tsserver" };
		const over = ofBytes(OWN_RULES_MAX_BYTES + 1);
		expect(releaseOverOwnRulesLimit([own, lsp], file, over, facts)).toEqual([
			lsp,
		]);
		expect(
			releaseOverOwnRulesLimit([lsp], file, "const a = 1;\n", facts),
		).toEqual([lsp, own]);
	});

	it("notes only own-rule blockers as released when a mixed file outgrows the limit", () => {
		const facts = new FactStore();
		const own = { runnerId: "tree-sitter" };
		const lsp = { runnerId: "lsp", serverId: "tsserver" };
		const over = ofBytes(OWN_RULES_MAX_BYTES + 1);
		expect(releaseOverOwnRulesLimit([own, lsp], file, over, facts)).toEqual([
			lsp,
		]);
		expect(releaseOverOwnRulesLimit([], file, "const a = 1;\n", facts)).toEqual(
			[own],
		);
	});
});

describe("#6911 no walk over the limit", () => {
	it.each([
		[OWN_RULES_MAX_BYTES, 1],
		[OWN_RULES_MAX_BYTES + 1, 0],
	])("runs %i bytes through %i parsing provider", async (bytes, runs) => {
		fs.writeFileSync(file, ofBytes(bytes));
		probeRuns = 0;
		await runProviders(makeRunnerCtx(file, tmp, { facts: new FactStore() }));
		expect(probeRuns).toBe(runs);
	});

	it.each([
		["ast-grep-napi", astGrepRunner],
		["tree-sitter", treeSitterRunner],
		["fact-rules", factRulesRunner],
	])("%s says the file is too large", async (_id, runner) => {
		// The content the run carries decides, not the file on disk: a staged
		// check hands the runners other bytes than the working file holds.
		const content = ofBytes(OWN_RULES_MAX_BYTES + 1);
		fs.writeFileSync(file, "const a = 1;\n");
		const ctx = makeRunnerCtx(file, tmp, {
			blockingOnly: false,
			hasTool: async () => false,
		});
		ctx.facts.setFileFact(file, "file.content", content);
		expect(await runner.run(ctx)).toMatchObject({
			status: "skipped",
			skipReason: "file-too-large",
			diagnostics: [],
		});
	});

	it("does not read the imports of a file over the limit", async () => {
		fs.writeFileSync(path.join(tmp, "b.ts"), "export const b = 1;\n");
		fs.writeFileSync(file, 'import "./b";\n' + ofBytes(OWN_RULES_MAX_BYTES));
		const parses = _getForwardImportParsesForTests();
		const small = path.join(tmp, "c.ts");
		fs.writeFileSync(small, 'import "./b";\n');
		expect(await extractForwardImports(tmp, small)).toMatchObject({
			complete: true,
		});
		expect(await extractForwardImports(tmp, file)).toMatchObject({
			complete: false,
		});
		expect(_getForwardImportParsesForTests()).toBe(parses + 1);
	});

	it("control: the scan finds the same head under the limit", async () => {
		fs.writeFileSync(file, HEAD);
		const snapshot = await scanProjectDiagnostics({
			cwd: tmp,
			tier: "cheap",
		});
		expect(snapshot.tooLargeFiles).toBeUndefined();
		expect([...new Set(snapshot.diagnostics.map((d) => d.runner))]).toEqual([
			"tree-sitter",
			"fact-rules",
			"ast-grep-napi",
		]);
	});

	it("marks the full scan partial and says why", async () => {
		fs.writeFileSync(file, HEAD + ofBytes(OWN_RULES_MAX_BYTES));
		const snapshot = await scanProjectDiagnostics({ cwd: tmp, tier: "cheap" });
		expect(snapshot.tooLargeFiles).toBe(1);
		expect(snapshot.partialRunners).toEqual({
			"tree-sitter": 1,
			"fact-rules": 1,
			"ast-grep-napi": 1,
		});
		expect(snapshot.diagnostics).toEqual([]);
		expect(scanTruncationNotice(snapshot)).toContain(
			"(1 file(s) not checked: too large)",
		);
	});
});
