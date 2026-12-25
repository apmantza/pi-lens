// flake-shape: in-process-mock — #5258: how the @ast-grep/napi addon loads and what its parser hands back are the native-addon boundary; no real input makes the shipped addon fail to load or throw.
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
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	clearRules,
	registerRule,
} from "../../../clients/dispatch/fact-rule-runner.js";
import { loadSg } from "../../../clients/dispatch/runners/ast-grep-napi.js";
import { scanTruncationNotice } from "../../../clients/lens-engine.js";
import { scanProjectDiagnostics } from "../../../clients/project-diagnostics/scanner.js";
import {
	hasOutdatedProjectDiagnosticsSnapshot,
	loadProjectDiagnosticsSnapshot,
	saveProjectDiagnosticsSnapshot,
} from "../../../clients/project-diagnostics/cache.js";
import { getProjectDataDir } from "../../../clients/file-utils.js";
import { TreeSitterClient } from "../../../clients/tree-sitter-client.js";
import { removeTempDirSync } from "../test-utils.js";

// The native addon is the process boundary: how it loads, and what its parser
// hands back, are the only things replaced.
const napi = vi.hoisted(() => {
	const state = {
		fault: undefined as undefined | "load" | "grammar" | "parse" | "match",
		parse: () => {
			if (state.fault === "parse") throw new Error("probe parse");
			return { root: () => ({ findAll: () => [{}] }) };
		},
	};
	return state;
});
vi.mock("../../../clients/deps/ast-grep-napi.js", async (importOriginal) => {
	const real =
		await importOriginal<
			typeof import("../../../clients/deps/ast-grep-napi.js")
		>();
	return {
		...real,
		loadAstGrepNapi: async () => {
			if (napi.fault === "load") throw new Error("probe: no native module");
			if (napi.fault === "grammar") return {};
			if (napi.fault) return { ts: { parse: napi.parse } };
			return real.loadAstGrepNapi();
		},
	};
});

let tmp: string;

// The process keeps the first load outcome, so a "load" fault that ran first
// failed every later test: `--sequence.seed=202` had 5 of 15 red (#6530).
beforeAll(async () => {
	await loadSg();
});

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-scanner-partial-"));
	fs.writeFileSync(path.join(tmp, "a.ts"), "export const x = 1;\n");
});
afterEach(() => {
	vi.restoreAllMocks();
	napi.fault = undefined;
	clearRules();
	removeTempDirSync(tmp);
});

const scan = (...names: string[]) =>
	scanProjectDiagnostics({
		cwd: tmp,
		tier: "all",
		files: (names.length ? names : ["a.ts"]).map((n) => path.join(tmp, n)),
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
	});

	// Recurrence: #6530 F1, eligibility was decided with the parser, so a
	// parser that could not load left no eligible file and no mark.
	// The addon stays loaded for the module's life, so each fault takes a fresh
	// module graph.
	const scanWithNapi = async (
		fault: NonNullable<typeof napi.fault>,
		name = "a.ts",
	) => {
		napi.fault = fault;
		vi.resetModules();
		if (name !== "a.ts") {
			const parser = await import("../../../clients/tree-sitter-client.js");
			vi.spyOn(parser.TreeSitterClient.prototype, "init").mockResolvedValue(
				false,
			);
		}
		const fresh =
			await import("../../../clients/project-diagnostics/scanner.js");
		return fresh.scanProjectDiagnostics({
			cwd: tmp,
			tier: "all",
			files: [path.join(tmp, name)],
		});
	};

	it("marks the ast-grep runner when its native module did not load", async () => {
		expect((await scanWithNapi("load")).partialRunners).toEqual({
			"ast-grep-napi": 1,
		});
	});

	it("marks the ast-grep runner when the file's grammar is missing", async () => {
		expect((await scanWithNapi("grammar")).partialRunners).toEqual({
			"ast-grep-napi": 1,
		});
	});

	it("marks tree-sitter for TypeScript and Python when the parser did not load", async () => {
		fs.writeFileSync(path.join(tmp, "b.py"), "x = 1\n");
		vi.spyOn(TreeSitterClient.prototype, "init").mockResolvedValue(false);
		const snapshot = await scan("a.ts", "b.py");
		expect(snapshot.partialRunners?.["tree-sitter"]).toBe(2);
	});

	it("says nothing about a project with no eligible file, parsers down", async () => {
		fs.writeFileSync(path.join(tmp, "r.md"), "# x\n");
		expect((await scanWithNapi("load", "r.md")).partialRunners).toBeUndefined();
	});

	it("marks every lane for a file it could not read", async () => {
		expect((await scan("gone.ts")).partialRunners).toEqual({
			"tree-sitter": 1,
			"fact-rules": 1,
			"ast-grep-napi": 1,
		});
	});

	it("marks tree-sitter when its run throws", async () => {
		vi.spyOn(TreeSitterClient.prototype, "runQueriesChecked").mockRejectedValue(
			new Error("probe"),
		);
		expect((await scan()).partialRunners).toEqual({ "tree-sitter": 1 });
	});

	it("marks fact-rules when a rule throws", async () => {
		registerRule({
			id: "rule.test.throws",
			requires: [],
			appliesTo: () => true,
			evaluate: () => {
				throw new Error("probe");
			},
		});
		expect((await scan()).partialRunners).toEqual({ "fact-rules": 1 });
	});

	it("marks ast-grep when the parser throws", async () => {
		expect((await scanWithNapi("parse")).partialRunners).toEqual({
			"ast-grep-napi": 1,
		});
	});

	it("marks ast-grep when a rule throws while reading its match", async () => {
		expect((await scanWithNapi("match")).partialRunners).toEqual({
			"ast-grep-napi": 1,
		});
	});

	it("keeps the partial line beside the truncation line", () => {
		const base = { filesScanned: 3, partialRunners: { "tree-sitter": 2 } };
		for (const treeSitterStatus of [
			undefined,
			"wasm_aborted_restart_required" as const,
		]) {
			const notice = scanTruncationNotice({
				...base,
				scanTruncated: true,
				treeSitterStatus,
			});
			expect(notice).toMatch(/Scan (truncated|stopped)/);
			expect(notice).toContain("tree-sitter (2 file(s))");
		}
	});

	// Written by `scanProjectDiagnostics` at origin/master 190628e9e3, paths
	// shortened: it cannot say whether its runners were partial.
	it("refuses a stored scan from before the partial mark, and names it outdated", async () => {
		const file = path.join(
			getProjectDataDir(tmp),
			"cache",
			"project-diagnostics.json",
		);
		expect(hasOutdatedProjectDiagnosticsSnapshot(tmp)).toBe(false);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, STORED_V3);
		expect(loadProjectDiagnosticsSnapshot(tmp)).toBeUndefined();
		expect(hasOutdatedProjectDiagnosticsSnapshot(tmp)).toBe(true);
		saveProjectDiagnosticsSnapshot(tmp, await scan());
		expect(hasOutdatedProjectDiagnosticsSnapshot(tmp)).toBe(false);
		expect(loadProjectDiagnosticsSnapshot(tmp)).toBeDefined();
	});
});

const STORED_V3 =
	'{"version":3,"cwd":"/proj","tier":"cheap","scannedAt":"2026-12-24T00:46:19.524Z","diagnostics":[{"filePath":"/proj/a.ts","line":1,"column":29,"severity":"error","semantic":"blocking","tool":"tree-sitter","runner":"tree-sitter","rule":"no-eval","message":"eval() detected \u2014 security risk, never use eval","source":"project-scan"}],"filesScanned":1,"runners":["tree-sitter","fact-rules","ast-grep-napi"],"fileFingerprints":{"/proj/a.ts":{"sizeBytes":39,"contentHash":"98b9185f1680c07cf15e4a5669ef19518795279d0aba0c668667752fa650fc09"}}}';
