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
import { extractForwardImports } from "../../clients/blocker-freshness.js";
import {
	clearProviders,
	registerProvider,
	runProviders,
} from "../../clients/dispatch/fact-runner.js";
import { fileContentProvider } from "../../clients/dispatch/facts/file-content.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import astGrepRunner from "../../clients/dispatch/runners/ast-grep-napi.js";
import factRulesRunner from "../../clients/dispatch/runners/fact-rules.js";
import treeSitterRunner from "../../clients/dispatch/runners/tree-sitter.js";
import { scanTruncationNotice } from "../../clients/lens-engine.js";
import {
	OWN_RULES_MAX_BYTES,
	heldByOwnRulesOnly,
	tooLargeForOwnRules,
} from "../../clients/own-rules-limit.js";
import { scanProjectDiagnostics } from "../../clients/project-diagnostics/scanner.js";
import { makeRunnerCtx } from "../support/runner-ctx.js";
import { removeTempDirSync } from "./test-utils.js";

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
	clearProviders();
	removeTempDirSync(tmp);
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

	it("keeps a recorded blocker any other tool states", () => {
		const own = { runnerId: "tree-sitter" };
		expect(heldByOwnRulesOnly(own)).toBe(true);
		expect(heldByOwnRulesOnly({ runnerId: "oxlint" })).toBe(false);
		expect(
			heldByOwnRulesOnly({ ...own, heldBy: [{ runnerId: "oxlint" }] }),
		).toBe(false);
		expect(heldByOwnRulesOnly({ ...own, serverId: "ast-grep" })).toBe(false);
	});
});

describe("#6911 no walk over the limit", () => {
	it.each([
		[OWN_RULES_MAX_BYTES, 1],
		[OWN_RULES_MAX_BYTES + 1, 0],
	])("runs %i bytes through %i parsing provider", async (bytes, runs) => {
		fs.writeFileSync(file, ofBytes(bytes));
		let ran = 0;
		registerProvider(fileContentProvider);
		registerProvider({
			id: "probe",
			provides: ["file.probe"],
			coverage: null,
			requires: ["file.content"],
			appliesTo: () => true,
			run: () => {
				ran++;
			},
		});
		await runProviders(makeRunnerCtx(file, tmp, { facts: new FactStore() }));
		expect(ran).toBe(runs);
	});

	it.each([
		["ast-grep-napi", astGrepRunner],
		["tree-sitter", treeSitterRunner],
		["fact-rules", factRulesRunner],
	])("%s says the file is too large", async (_id, runner) => {
		const content = ofBytes(OWN_RULES_MAX_BYTES + 1);
		fs.writeFileSync(file, content);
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
		fs.writeFileSync(file, 'import "./b";\n' + ofBytes(OWN_RULES_MAX_BYTES));
		expect(await extractForwardImports(file, "typescript")).toMatchObject({
			complete: false,
		});
	});

	it("marks the full scan partial and says why", async () => {
		fs.writeFileSync(
			file,
			"try {} catch (e) {}\n" + ofBytes(OWN_RULES_MAX_BYTES),
		);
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
