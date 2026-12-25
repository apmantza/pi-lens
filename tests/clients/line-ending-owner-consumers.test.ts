// flake-shape: in-process-mock — the analyzer bootstrap is the shared seam double, because the real one starts git children the edit-repair cases never read; handleToolCall, the read guard, the autopatches and the fix-run restore are real.
/**
 * #6167: a file whose lines end in a lone CR must reach every edit-side
 * consumer the way the same file with LF or CRLF endings does.
 *
 * Recurrence guarded: `normalizeToLF` (clients/host-edit-normalize.ts) folds
 * CRLF and a lone CR, and the host edit tool matches in that space. Eighteen
 * copies of its CRLF half kept the lone CR, so the same lone-CR file was
 * resolved by the read guard's preflight (owner) and left unpatched by the
 * indent and trailing-whitespace autopatch (copy), and the fix-run restore
 * judged a host-applied edit "overwritten". Each case below runs the SAME
 * scenario under LF, CRLF and lone-CR endings and asserts one answer.
 *
 * The read guard's last cell group covers acceptance 2: its recorded read, its
 * line total and its touched lines count one line space, the owner's fold.
 *
 * Does not prove: the host read tool's own numbering of a lone-CR file (it
 * shows the file as one line, so an offset or limit the agent passes for such
 * a file is in that space), or any other HOST_LINES site in
 * tests/config/line-ending-owner-census.test.ts.
 */
import * as fs from "node:fs";
import {
	createEditTool,
	createReadToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { readCargoWorkspaceMembers } from "../../clients/cargo-manifest.js";
import {
	expectationFromToolInput,
	noteAgentCallEnd,
	noteAgentCallStart,
	noteAgentMutation,
	runWithFixRestore,
} from "../../clients/fix-run-restore.js";
import { retargetReplacementIndentation } from "../../clients/indent-retarget.js";
import { computeTrailingWhitespaceOldTextPatch } from "../../clients/oldtext-autopatch.js";
import {
	countFileLines,
	getTouchedLinesForGuard,
	tryCorrectIndentationMismatch,
} from "../../clients/read-guard-tool-lines.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { deriveObservedEditRanges } from "../../clients/observed-mutation.js";
import {
	captureReadContentBinding,
	scanFileLines,
} from "../../clients/read-guard.js";
import { handleToolCall } from "../../clients/runtime-tool-call.js";
import { handleToolResult } from "../../clients/runtime-tool-result.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { runHandlerExpectingNoThrow } from "../support/handler-verdict.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

vi.mock("../../clients/bootstrap.js", async () => {
	const { bootstrapSeamMock } = await import("../support/bootstrap-mock.js");
	return bootstrapSeamMock(async () => ({
		complexityClient: {
			isSupportedFile: () => false,
			analyzeFile: async () => null,
		},
		biomeClient: {},
		ruffClient: {},
		agentBehaviorClient: { recordToolCall: () => [], formatWarnings: () => "" },
	}));
});

beforeEach(async () => {
	await installLspServiceDouble({
		touchFile: vi.fn().mockResolvedValue(undefined),
		getWarmClientForFile: vi.fn().mockResolvedValue(undefined),
	});
});

const ENDINGS = [
	["LF", "\n"],
	["CRLF", "\r\n"],
	["lone CR", "\r"],
] as const;

function baseDeps(
	overrides: Partial<Parameters<typeof handleToolCall>[0]> = {},
) {
	return {
		event: { toolName: "read", input: {} },
		ctx: {},
		lensEnabled: true,
		getFlag: () => false,
		dbg: () => {},
		runtime: new RuntimeCoordinator(),
		cacheManager: new CacheManager(false),
		ensureLSPConfigInitialized: async () => {},
		updateLspStatus: () => {},
		...overrides,
	};
}

/** The edit input after the tool_call handlers ran (autopatches rewrite it in place). */
async function inputAfterToolCall(
	filePath: string,
	cwd: string,
	oldText: string,
	newText: string,
): Promise<{ oldText: string; newText: string }> {
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = cwd;
	const event = {
		toolName: "edit",
		input: { path: filePath, oldText, newText },
	};
	await runHandlerExpectingNoThrow(() =>
		handleToolCall(baseDeps({ runtime, ctx: { cwd }, event })),
	);
	return event.input;
}

async function oldTextAfterToolCall(
	filePath: string,
	cwd: string,
	oldText: string,
	newText: string,
): Promise<string> {
	return (await inputAfterToolCall(filePath, cwd, oldText, newText)).oldText;
}

describe("a lone-CR file reaches the edit consumers like an LF file (#6167)", () => {
	// The tab-indented file the model guessed with two-space indentation: the
	// indent autopatch rewrites oldText to the file's own text (LF-joined).
	it.each(ENDINGS)(
		"indent autopatch repairs oldText on a %s file",
		async (_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-indent-");
			try {
				const filePath = createTempFile(
					env.tmpDir,
					"src/f.ts",
					["function f() {", "\tgo();", "\tstop();", "}", ""].join(eol),
				);
				const oldText = "function f() {\n  go();\n  stop();\n}";
				const patched = await oldTextAfterToolCall(
					filePath,
					env.tmpDir,
					oldText,
					"function f() {\n  go();\n}",
				);
				expect(patched).toBe("function f() {\n\tgo();\n\tstop();\n}");
			} finally {
				env.cleanup();
			}
		},
	);

	// An oldText the model typed with trailing whitespace on a line the file
	// does not have: the trailing-whitespace autopatch strips it.
	it.each(ENDINGS)(
		"trailing-whitespace autopatch repairs oldText on a %s file",
		async (_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-trailing-");
			try {
				const filePath = createTempFile(
					env.tmpDir,
					"src/f.ts",
					["const a = 1;", "const b = 2;", "const c = 3;", ""].join(eol),
				);
				const patched = await oldTextAfterToolCall(
					filePath,
					env.tmpDir,
					"const a = 1;  \nconst b = 2;",
					"const a = 10;\nconst b = 20;",
				);
				expect(patched).toBe("const a = 1;\nconst b = 2;");
			} finally {
				env.cleanup();
			}
		},
	);

	// The same repair when the model typed the separators: a plain LF file,
	// an oldText whose lines end in CR (or CRLF) after the stray whitespace.
	it.each(ENDINGS)(
		"trailing-whitespace autopatch repairs a %s-separated oldText",
		async (_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-trailing-sep-");
			try {
				const filePath = createTempFile(
					env.tmpDir,
					"src/f.ts",
					["const a = 1;", "const b = 2;", "const c = 3;", ""].join("\n"),
				);
				const patched = await oldTextAfterToolCall(
					filePath,
					env.tmpDir,
					["const a = 1;  ", "const b = 2;"].join(eol),
					"const a = 10;\nconst b = 20;",
				);
				expect(patched).toBe("const a = 1;\nconst b = 2;");
			} finally {
				env.cleanup();
			}
		},
	);

	// The same oldText with the file's own separators: the read guard's
	// preflight must resolve it whatever the file's line endings are.
	it.each(ENDINGS)(
		"the read guard resolves a %s oldText whose indentation drifted",
		(_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-guard-");
			try {
				const filePath = createTempFile(
					env.tmpDir,
					"src/f.ts",
					["function f() {", "\tgo();", "\tstop();", "}", ""].join(eol),
				);
				const oldText = ["function f() {", "  go();", "  stop();", "}"].join(
					eol,
				);
				const result = getTouchedLinesForGuard(
					{
						toolName: "edit",
						input: { path: filePath, edits: [{ oldText, newText: "x" }] },
					},
					filePath,
				);
				expect(result.preflightError).toBeUndefined();
				expect(result.touchedLines).toEqual([1, 4]);
			} finally {
				env.cleanup();
			}
		},
	);

	// A drifted tail: the error must still point at the first line that exists
	// in the file, and its "Did you mean" rows are scored from that first line
	// alone, as they are for an LF oldText.
	it.each(ENDINGS)(
		"the read guard locates the first line of a drifted %s oldText",
		(_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-hint-");
			try {
				const filePath = createTempFile(
					env.tmpDir,
					"src/f.ts",
					[
						"const alpha = compute(1);",
						"const beta = other(2);",
						"const gamma = elsewhere(3);",
						"const alpha2 = compute(10);",
						"function unrelated() {}",
						"",
					].join(eol),
				);
				const oldText = [
					"const alpha = compute(1);",
					"const zeta = changed(9);",
					"const omega = more(9);",
				].join(eol);
				const result = getTouchedLinesForGuard(
					{
						toolName: "edit",
						input: { path: filePath, edits: [{ oldText, newText: "x" }] },
					},
					filePath,
				);
				expect(result.preflightError).toContain(
					"The first line of your oldText appears near line 1 but the rest doesn't match",
				);
				expect(result.preflightError).toContain(
					"Did you mean one of these current lines?\n         1 │ const alpha = compute(1);",
				);
			} finally {
				env.cleanup();
			}
		},
	);

	// The model copies a lone-CR file's text with its CR separators. The
	// indent autopatch must repair that oldText, and retarget the newText the
	// same way it does for an LF-separated pair: the file is plain LF, so only
	// the separators the agent typed differ.
	it.each(ENDINGS)(
		"indent autopatch repairs a %s-separated oldText and newText",
		async (_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-separated-");
			try {
				const filePath = createTempFile(
					env.tmpDir,
					"src/f.ts",
					["function f() {", "\tgo();", "\tstop();", "}", ""].join("\n"),
				);
				const patched = await inputAfterToolCall(
					filePath,
					env.tmpDir,
					["function f() {", "  go();", "  stop();", "}"].join(eol),
					["function f() {", "  go();", "}"].join(eol),
				);
				expect(patched.oldText).toBe("function f() {\n\tgo();\n\tstop();\n}");
				// A CRLF pair is written back in CRLF; LF and lone CR give LF.
				const newline = eol === "\r\n" ? "\r\n" : "\n";
				expect(patched.newText).toBe(
					["function f() {", "\tgo();", "}"].join(newline),
				);
			} finally {
				env.cleanup();
			}
		},
	);

	// The file-reading variant of the indentation repair, called when the
	// handler could not read the file itself.
	it.each(ENDINGS)(
		"the file-reading indentation repair reads a %s file",
		(_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-fileread-");
			try {
				const filePath = createTempFile(
					env.tmpDir,
					"src/f.ts",
					["function f() {", "\tgo();", "\tstop();", "}", ""].join(eol),
				);
				expect(
					tryCorrectIndentationMismatch(
						"function f() {\n  go();\n  stop();\n}",
						filePath,
					),
				).toBe("function f() {\n\tgo();\n\tstop();\n}");
			} finally {
				env.cleanup();
			}
		},
	);

	// The patch builder itself, handed the file's raw text: it must fold it as
	// it folds oldText before it counts the stripped candidate.
	it.each(ENDINGS)(
		"the trailing-whitespace patch counts a candidate in a %s file",
		(_name, eol) => {
			const patch = computeTrailingWhitespaceOldTextPatch({
				oldText: "const a = 1;  \nconst b = 2;",
				newText: "const a = 10;\nconst b = 20;",
				fileContent: ["const a = 1;", "const b = 2;", "const c = 3;", ""].join(
					eol,
				),
			});
			expect(patch?.oldText).toBe("const a = 1;\nconst b = 2;");
		},
	);

	// The retarget anchors its template and comment masks to the file's own
	// lines. A file the fold left as one line cannot hold the oldText's range,
	// so the retarget falls back to the fragment alone and declines here.
	it.each(ENDINGS)(
		"the indent retarget anchors to a %s file and its corrected oldText",
		(_name, eol) => {
			const fileContent = [
				"const A = `",
				"  first",
				"`;",
				"function f() {",
				"   go();",
				"}",
				"const B = `",
				"  second",
				"`;",
				"",
			].join(eol);
			const retargeted = retargetReplacementIndentation(
				["function g() {", "  a();", "      b();", "}"].join(eol),
				["`;", "function f() {", "  go();", "}", "const B = `"].join(eol),
				["`;", "function f() {", "   go();", "}", "const B = `"].join(eol),
				{ content: fileContent, startLine: 3 },
			);
			// A CRLF newText is written back in CRLF; LF and lone CR give LF.
			const newline = eol === "\r\n" ? "\r\n" : "\n";
			expect(retargeted).toBe(
				["function g() {", "   a();", "         b();", "}"].join(newline),
			);
		},
	);

	// TOML has no lone CR, but the manifest reader's own regexes and its
	// per-line comment strip read one as a line end: a comment must end there.
	it.each(ENDINGS)(
		"a %s Cargo.toml keeps the member after a commented one",
		(_name, eol) => {
			const manifest = [
				"[workspace]",
				"members = [",
				'  "crates/a", # first',
				'  "crates/b",',
				"]",
				"",
			].join(eol);
			expect(readCargoWorkspaceMembers(manifest)).toEqual([
				"crates/a",
				"crates/b",
			]);
		},
	);

	// The host edit writes an LF newText back in the file's own endings, lone CR
	// included. The fix-run restore must still find the agent's edit in those
	// bytes and restore it after a fixer's rewrite, as it does for an LF file.
	it.each(ENDINGS)(
		"the fix-run restore keeps a host-applied edit on a %s file",
		async (_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-restore-");
			try {
				const file = createTempFile(
					env.tmpDir,
					"a.rs",
					["fn a() {", "    let x = 1;", "}", ""].join(eol),
				);
				const input = {
					path: file,
					edits: [
						{
							oldText: "let x = 1;",
							newText: "let y = 2;\n    let z = 3;",
						},
					],
				};
				const { restoring } = await runWithFixRestore(
					{
						tool: "rust-clippy",
						extension: ".rs",
						candidates: [file],
						sessionRoot: env.tmpDir,
					},
					async () => {
						await createEditTool(env.tmpDir).execute(
							"call-6167",
							input as never,
						);
						noteAgentMutation(file, expectationFromToolInput(input, "edit"));
						fs.writeFileSync(file, "fn a() {}\n");
					},
					async () => {},
				);
				const report = await restoring;
				expect(report.lost).toEqual([]);
				expect(report.restored).toEqual([file]);
				expect(fs.readFileSync(file, "utf8")).toContain("let z = 3;");
			} finally {
				env.cleanup();
			}
		},
	);

	// A whole-file write stores its bytes as given, lone CR included. The
	// verdict compares the disk with the stated content under one fold, so a
	// write that survived is still verified and gets restored.
	it.each(ENDINGS)(
		"the fix-run restore keeps a whole-file write with %s endings",
		async (_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-write-");
			try {
				const file = createTempFile(env.tmpDir, "a.rs", "fn a() {}\n");
				const content = ["fn b() {", "    work();", "}", ""].join(eol);
				const { restoring } = await runWithFixRestore(
					{
						tool: "rust-clippy",
						extension: ".rs",
						candidates: [file],
						sessionRoot: env.tmpDir,
					},
					async () => {
						fs.writeFileSync(file, content);
						noteAgentMutation(file, { content });
						fs.writeFileSync(file, "fn tool() {}\n");
					},
					async () => {},
				);
				const report = await restoring;
				expect(report.lost).toEqual([]);
				expect(report.restored).toEqual([file]);
				expect(fs.readFileSync(file, "utf8")).toBe(content);
			} finally {
				env.cleanup();
			}
		},
	);
});

// #6167 acceptance 2: the read guard answers one line space. A whole read
// records the file's lines, a touched-line answer names lines in the owner's
// fold, and the line total counts them: all three must agree, or an edit on a
// line past the first is judged "not read" after any mtime change.
describe("the read guard counts one line space on a lone-CR file (#6167)", () => {
	const lines = [
		"const a = 1;",
		"const b = 2;",
		"const c = 3;",
		"const d = 4;",
	];

	it.each(ENDINGS)(
		"a whole read of a %s file counts the same lines as the edit's touched lines",
		(_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-count-");
			try {
				const filePath = createTempFile(
					env.tmpDir,
					"src/f.ts",
					`${lines.join(eol)}${eol}`,
				);
				const touched = getTouchedLinesForGuard(
					{
						toolName: "edit",
						input: {
							path: filePath,
							edits: [{ oldText: "const c = 3;", newText: "const c = 30;" }],
						},
					},
					filePath,
				).touchedLines;
				// Four lines and the empty one after the last terminator.
				expect(touched).toEqual([3, 3]);
				expect(countFileLines(filePath)).toBe(lines.length + 1);
			} finally {
				env.cleanup();
			}
		},
	);

	it.each(ENDINGS)(
		"an edit after a whole read and a no-op mtime bump is allowed on a %s file",
		async (_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-guard-bump-");
			try {
				const content = `${lines.join(eol)}${eol}`;
				const filePath = createTempFile(env.tmpDir, "src/f.ts", content);
				const runtime = new RuntimeCoordinator();
				runtime.projectRoot = env.tmpDir;
				const call = (event: {
					toolName: string;
					toolCallId: string;
					input: Record<string, unknown>;
				}) =>
					runHandlerExpectingNoThrow(() =>
						handleToolCall(
							baseDeps({ runtime, ctx: { cwd: env.tmpDir }, event }),
						),
					) as Promise<{ block?: boolean; reason?: string } | undefined>;
				// A whole read through pi's own read tool: tool_call, delivery, tool_result.
				const readInput = { path: filePath };
				await call({
					toolName: "read",
					toolCallId: "read-1",
					input: readInput,
				});
				const delivered = await createReadToolDefinition(env.tmpDir).execute(
					"read-1",
					readInput,
					undefined,
					undefined,
					{ cwd: env.tmpDir } as never,
				);
				await handleToolResult({
					event: {
						toolName: "read",
						toolCallId: "read-1",
						input: readInput,
						content: delivered.content,
						details: delivered.details,
					},
					getFlag: () => false,
					dbg: () => {},
					runtime,
					cacheManager: new CacheManager(false),
					resetLSPService: () => {},
					readGuard: runtime.readGuard,
					agentBehaviorRecord: () => [],
					formatBehaviorWarnings: () => "",
				} as unknown as Parameters<typeof handleToolResult>[0]);
				// The same bytes, a newer mtime: a formatter or a touch.
				fs.writeFileSync(filePath, content);
				const later = new Date(Date.now() + 60_000);
				fs.utimesSync(filePath, later, later);
				const verdict = await call({
					toolName: "edit",
					toolCallId: "edit-1",
					// A ranged edit (pi-better-edit's wire shape): no oldText resolves
					// it, so the read record alone must vouch for line 3.
					input: {
						file: filePath,
						edits: [
							{
								anchor_from: "aB3d",
								anchor_to: "aB3d",
								text: "const c = 30;",
								range: { from: 3, to: 3 },
							},
						],
					},
				});
				expect(verdict?.reason).toBeUndefined();
				expect(verdict?.block).toBeUndefined();
			} finally {
				env.cleanup();
			}
		},
	);

	// The content binding a read mints holds the line count and, past the
	// hash bound, the hash of the requested lines. Both are the owner's fold, so
	// the three endings bind the same lines.
	it.each([
		["a whole-file", 6],
		["a ranged", 3500],
	])(
		"binds %s read of a lone-CR file to the lines its LF twin binds",
		(_kind, lineCount) => {
			const env = setupTestEnvironment("pi-lens-6167-binding-");
			try {
				const text = Array.from(
					{ length: lineCount },
					(_, i) => "const v" + i + " = " + i + ";",
				);
				const bindings = ENDINGS.map(([, eol]) => {
					const filePath = createTempFile(
						env.tmpDir,
						"src/b" + lineCount + "-" + eol.charCodeAt(0) + eol.length + ".ts",
						text.join(eol) + eol,
					);
					return captureReadContentBinding(filePath, 5, 3);
				});
				expect(bindings[0]).toBeDefined();
				// A whole-file binding hashes the raw bytes, which differ by
				// ending; the scope it names must not.
				const scope = (b: (typeof bindings)[number]) => ({
					fullFile: b?.fullFile,
					offset: b?.offset,
					limit: b?.limit,
					...(b?.fullFile === false && { hash: b.hash }),
				});
				expect(scope(bindings[1])).toEqual(scope(bindings[0]));
				expect(scope(bindings[2])).toEqual(scope(bindings[0]));
			} finally {
				env.cleanup();
			}
		},
	);

	// The observed-mutation net derives the edited lines by comparing the disk
	// with the read record's hashes. A second line space there made every
	// lone-CR file a line-count mismatch, which over-approximates to the whole
	// file instead of naming the edit.
	const edited = [
		"const a = 1;",
		"const B = 2;",
		"const c = 3;",
		"const d = 4;",
	];
	it.each(ENDINGS)(
		"the observed edit ranges name the changed line of a %s file",
		async (_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-observed-");
			try {
				const filePath = createTempFile(
					env.tmpDir,
					"src/f.ts",
					`${lines.join(eol)}${eol}`,
				);
				const scan = scanFileLines(
					filePath,
					[{ offset: 1, limit: lines.length + 1 }],
					{ count: true },
				);
				const before = scan?.hashes(1, lines.length + 1);
				fs.writeFileSync(filePath, `${edited.join(eol)}${eol}`);
				expect(await deriveObservedEditRanges(filePath, before)).toEqual([
					[2, 2],
				]);
			} finally {
				env.cleanup();
			}
		},
	);
});

// Recurrence guarded (#6204 review F4): seven migrated folds in fix-run-restore
// and oldtext-autopatch were reverted to the CRLF half with no test red. Each
// cell below puts the file's own separators into the TEXT an edit states, so a
// fold that keeps a lone CR sees a different string than its LF twin.
describe("an own edit's stated text folds like the host's on a lone-CR file (#6167)", () => {
	const block = (name: string, eol: string): string =>
		[`fn ${name}() {`, "    work();", "}"].join(eol);

	// A parallel batch: both edits land, then the results arrive. The
	// scenarios differ in which stated text the covering call must name.
	async function reportFor(
		eol: string,
		scenario: {
			initial: string[];
			edit1: { oldText: string; newText: string };
			edit2: { oldText: string; newText: string };
			afterEdit1: string[];
			afterEdit2: string[];
			resultOrder: "in order" | "reversed";
		},
	) {
		const env = setupTestEnvironment("pi-lens-6167-frr-");
		const sibling = createTempFile(
			env.tmpDir,
			"a.rs",
			`${scenario.initial.join(eol)}${eol}`,
		);
		const stated1 = { edits: [scenario.edit1] };
		const stated2 = { edits: [scenario.edit2] };
		try {
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					noteAgentCallStart("f4-1", sibling, stated1);
					noteAgentCallStart("f4-2", sibling, stated2);
					fs.writeFileSync(sibling, `${scenario.afterEdit1.join(eol)}${eol}`);
					fs.writeFileSync(sibling, `${scenario.afterEdit2.join(eol)}${eol}`);
					if (scenario.resultOrder === "in order") {
						noteAgentCallEnd("f4-1");
						noteAgentMutation(sibling, stated1);
						noteAgentCallEnd("f4-2");
						noteAgentMutation(sibling, stated2);
					} else {
						noteAgentCallEnd("f4-2");
						noteAgentMutation(sibling, stated2);
						noteAgentCallEnd("f4-1");
						noteAgentMutation(sibling, stated1);
					}
				},
				async () => {},
			);
			return { report: await restoring, sibling };
		} finally {
			for (const id of ["f4-1", "f4-2"]) noteAgentCallEnd(id);
			env.cleanup();
		}
	}

	const quiet = (sibling: string) => ({
		restored: [],
		lost: [],
		possiblyLost: [],
		agentEdited: [sibling],
	});

	// State table row 27: a later own edit replaced this edit's region, so the
	// covering call names the missing text as its own `oldText`.
	it.each(ENDINGS)(
		"accounts for an edit a later own edit replaced, on a %s file",
		async (_name, eol) => {
			const { report, sibling } = await reportFor(eol, {
				initial: [block("a", eol)],
				edit1: { oldText: block("a", eol), newText: block("one", eol) },
				edit2: { oldText: block("one", eol), newText: block("two", eol) },
				afterEdit1: [block("one", eol)],
				afterEdit2: [block("two", eol)],
				resultOrder: "in order",
			});
			expect(report).toEqual(quiet(sibling));
		},
	);

	// The covering call restored the text this edit removed: it names the text
	// as its own `newText`.
	it.each(ENDINGS)(
		"accounts for an edit a later own edit undid, on a %s file",
		async (_name, eol) => {
			const { report, sibling } = await reportFor(eol, {
				initial: [block("a", eol)],
				edit1: { oldText: block("a", eol), newText: block("one", eol) },
				// The extra line keeps the final bytes from equalling the pre-run
				// bytes, which would drop the capture and say nothing.
				edit2: {
					oldText: block("one", eol),
					newText: [block("a", eol), "// extra"].join(eol),
				},
				afterEdit1: [block("one", eol)],
				afterEdit2: [block("a", eol), "// extra"],
				resultOrder: "in order",
			});
			expect(report).toEqual(quiet(sibling));
		},
	);

	// The stated text is on the disk next to the text it removed (a second edit
	// wrote the removed block elsewhere). The disk text is what the covering
	// call is judged against, so it folds too, in both result orders: a call
	// still in flight (row 27) and a capture already taken (row 28).
	it.each(
		ENDINGS.flatMap(([name, eol]) =>
			(["in order", "reversed"] as const).map(
				(order) => [name, eol, order] as const,
			),
		),
	)(
		"accounts for an edit whose removed text an own edit wrote back, on a %s file, results %s",
		async (_name, eol, resultOrder) => {
			const { report, sibling } = await reportFor(eol, {
				initial: [block("a", eol), "marker"],
				edit1: { oldText: block("a", eol), newText: block("one", eol) },
				edit2: { oldText: "marker", newText: block("a", eol) },
				afterEdit1: [block("one", eol), "marker"],
				afterEdit2: [block("one", eol), block("a", eol)],
				resultOrder,
			});
			expect(report).toEqual(quiet(sibling));
		},
	);

	// The patch builder compares and strips in the owner's fold. An oldText
	// that needs no repair stays unpatched whatever separators it was typed
	// with, and the trailing empty lines come off newText the same way.
	it.each(ENDINGS)(
		"leaves a clean oldText with %s separators unpatched",
		(_name, eol) => {
			const fileContent = ["a;", "b;", "c;", ""].join("\n");
			expect(
				computeTrailingWhitespaceOldTextPatch({
					oldText: ["a;", "b;"].join(eol),
					newText: ["A;", "B;"].join(eol),
					fileContent,
				}),
			).toBeUndefined();
		},
	);

	it.each(ENDINGS)(
		"strips the equivalent trailing empty lines of a %s-separated newText",
		(_name, eol) => {
			const patch = computeTrailingWhitespaceOldTextPatch({
				oldText: ["a;", "b;", "", ""].join(eol),
				newText: ["A;", "B;", "", ""].join(eol),
				fileContent: ["a;", "b;", "c;", ""].join("\n"),
			});
			expect(patch?.oldText).toBe("a;\nb;");
			expect(patch?.newText).toBe("A;\nB;");
		},
	);

	// The own-edit flow of #6204 review F8, driven through handleToolCall and
	// handleToolResult: a whole read through pi's read tool (so line 2 is
	// covered), then an own edit that writes `newText` over line 2. The host
	// then writes the file as `diskAfter`. Returns the spy on the read record
	// the own-edit result pushed.
	async function ownEditRecord(
		eol: string,
		newText: string,
		diskAfter: string,
	) {
		const env = setupTestEnvironment("pi-lens-6204-own-edit-");
		try {
			const filePath = createTempFile(
				env.tmpDir,
				"src/f.ts",
				`${["l1", "l2", "l3", "l4"].join(eol)}${eol}`,
			);
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			const call = (event: {
				toolName: string;
				toolCallId: string;
				input: Record<string, unknown>;
			}) =>
				runHandlerExpectingNoThrow(() =>
					handleToolCall(
						baseDeps({ runtime, ctx: { cwd: env.tmpDir }, event }),
					),
				) as Promise<{ block?: boolean; reason?: string } | undefined>;
			const resultFor = (
				toolName: string,
				toolCallId: string,
				input: Record<string, unknown>,
				content: unknown,
			) =>
				handleToolResult({
					event: { toolName, toolCallId, input, content },
					getFlag: () => false,
					dbg: () => {},
					runtime,
					cacheManager: new CacheManager(false),
					resetLSPService: () => {},
					readGuard: runtime.readGuard,
					agentBehaviorRecord: () => [],
					formatBehaviorWarnings: () => "",
				} as unknown as Parameters<typeof handleToolResult>[0]);
			const readInput = { path: filePath };
			await call({ toolName: "read", toolCallId: "read-1", input: readInput });
			const delivered = await createReadToolDefinition(env.tmpDir).execute(
				"read-1",
				readInput,
				undefined,
				undefined,
				{ cwd: env.tmpDir } as never,
			);
			await resultFor("read", "read-1", readInput, delivered.content);
			const input = {
				path: filePath,
				edits: [{ range: { start: { line: 2 }, end: { line: 2 } }, newText }],
			};
			const verdict = await call({
				toolName: "edit",
				toolCallId: "edit-1",
				input,
			});
			expect(verdict?.block).toBeUndefined();
			fs.writeFileSync(filePath, diskAfter);
			const recordRead = vi.spyOn(runtime.readGuard, "recordRead");
			await resultFor("edit", "edit-1", input, [{ type: "text", text: "ok" }]);
			return { filePath, recordRead };
		} finally {
			env.cleanup();
		}
	}

	// Recurrence prevented (#6204 review F8): ownEditEvidence read the line after
	// the edit from the disk with split(/\r?\n/), host space, while the stated
	// newText folds through splitLines. On a lone-CR file that lookup missed, so
	// the empty line after the edit's own terminator, which the LF and CRLF twins
	// credit, was dropped.
	it.each(ENDINGS)(
		"credits an own edit's trailing empty line on a %s file",
		async (_name, eol) => {
			// Line 2 becomes "NEW2" and the agent's own "\n" terminator. The host
			// writes the terminator's empty line after NEW2.
			const { filePath, recordRead } = await ownEditRecord(
				eol,
				"NEW2\n",
				`${["l1", "NEW2\n", "l3", "l4"].join(eol)}${eol}`,
			);
			// NEW2 and the empty line its terminator leaves: two lines, as the
			// LF and CRLF twins record.
			expect(recordRead).toHaveBeenCalledWith(
				expect.objectContaining({
					filePath,
					source: "own-edit",
					requestedOffset: 2,
					requestedLimit: 2,
				}),
				expect.anything(),
			);
		},
	);

	// Recurrence prevented (#6204 review F13, CodeRabbit CR3): ownEditEvidence
	// counted the stated newText before folding it, so a trailing CRLF or lone
	// CR counted as an extra line. The record then covered the line after the
	// edit, which master leaves to the guard. The five rows are the file and
	// terminator pairs the F13 matrix ran. LF/LF, CRLF/LF and CR/LF already
	// matched master; the CRLF/CRLF and CR/CR rows are the defect.
	it.each([
		["LF", "LF", "\n", "\n"],
		["CRLF", "CRLF", "\r\n", "\r\n"],
		["lone CR", "lone CR", "\r", "\r"],
		["CRLF", "LF", "\r\n", "\n"],
		["lone CR", "LF", "\r", "\n"],
	] as const)(
		"credits one line for an own edit with a %s terminator on a %s file",
		async (_fileName, _terminatorName, eol, newEol) => {
			// The host writes NEW2 on its own line, so the line after the edit is
			// line 3, not an empty line.
			const { filePath, recordRead } = await ownEditRecord(
				eol,
				`NEW2${newEol}`,
				`${["l1", "NEW2", "l3", "l4"].join(eol)}${eol}`,
			);
			expect(recordRead).toHaveBeenCalledWith(
				expect.objectContaining({
					filePath,
					source: "own-edit",
					requestedOffset: 2,
					requestedLimit: 1,
				}),
				expect.anything(),
			);
		},
	);
});
