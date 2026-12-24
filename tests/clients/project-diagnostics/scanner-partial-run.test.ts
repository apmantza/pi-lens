/**
 * #5258: the project scan publishes a runner's partial run with a mark.
 *
 * Recurrence prevented: `runQueriesOnFile` and `evaluateRules` answered `[]`
 * (or some matches) for a file they did not fully check, and the snapshot
 * carried the runner as if every file had been checked, so a full scan with no
 * findings read as clean. Driven through the real `scanProjectDiagnostics`; the
 * lost rule is a real project rule the engine rejects.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearRules,
	registerRule,
} from "../../../clients/dispatch/fact-rule-runner.js";
import { scanTruncationNotice } from "../../../clients/lens-engine.js";
import { scanProjectDiagnostics } from "../../../clients/project-diagnostics/scanner.js";
import { TreeSitterClient } from "../../../clients/tree-sitter-client.js";
import { removeTempDirSync } from "../test-utils.js";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-scanner-partial-"));
	fs.writeFileSync(path.join(tmp, "a.ts"), "export const x = 1;\n");
});
afterEach(() => {
	vi.restoreAllMocks();
	removeTempDirSync(tmp);
});

const scan = () =>
	scanProjectDiagnostics({
		cwd: tmp,
		tier: "all",
		files: [path.join(tmp, "a.ts")],
	});

describe("project scan partial runs (#5258)", () => {
	it("marks nothing when every runner checked the file", async () => {
		const snapshot = await scan();
		expect(snapshot.partialRunners).toBeUndefined();
		expect(scanTruncationNotice(snapshot)).toBeUndefined();
	});

	it("marks the ast-grep runner when a rule was rejected", async () => {
		const dir = path.join(tmp, "rules", "ast-grep-rules", "rules");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, "bad.yml"),
			"id: probe-bad\nlanguage: TypeScript\nseverity: error\nmessage: probe\nrule:\n  kind: no_such_kind\n",
		);
		const snapshot = await scan();
		expect(snapshot.partialRunners).toEqual({ "ast-grep-napi": 1 });
		expect(scanTruncationNotice(snapshot)).toContain("ast-grep-napi (1 file");
	});

	it("marks tree-sitter when the file was not parsed", async () => {
		// The parser is the process boundary; only its parse outcome is replaced.
		vi.spyOn(TreeSitterClient.prototype, "runQueriesChecked").mockResolvedValue(
			{ parsed: false } as never,
		);
		const snapshot = await scan();
		expect(snapshot.partialRunners).toEqual({ "tree-sitter": 1 });
	});

	it("marks fact-rules when a rule's facts were never written", async () => {
		registerRule({
			id: "rule.test.unwritten-fact",
			requires: ["test.never.written"],
			appliesTo: () => true,
			evaluate: () => [],
		});
		const snapshot = await scan();
		expect(snapshot.partialRunners).toEqual({ "fact-rules": 1 });
		clearRules();
	});
});
