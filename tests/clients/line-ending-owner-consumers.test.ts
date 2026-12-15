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
 * Does not prove: the host read tool's own line numbering of a lone-CR file
 * (it stays LF-terminated by design, see the "Kept" reasons in
 * tests/config/line-ending-owner-census.test.ts).
 */
import * as fs from "node:fs";
import { createEditTool } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { readCargoWorkspaceMembers } from "../../clients/cargo-manifest.js";
import {
	expectationFromToolInput,
	noteAgentMutation,
	runWithFixRestore,
} from "../../clients/fix-run-restore.js";
import { getTouchedLinesForGuard } from "../../clients/read-guard-tool-lines.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleToolCall } from "../../clients/runtime-tool-call.js";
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

/** The edit's oldText after the tool_call handlers ran (autopatches rewrite it in place). */
async function oldTextAfterToolCall(
	filePath: string,
	cwd: string,
	oldText: string,
	newText: string,
): Promise<string> {
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = cwd;
	const event = {
		toolName: "edit",
		input: { path: filePath, oldText, newText },
	};
	await runHandlerExpectingNoThrow(() =>
		handleToolCall(baseDeps({ runtime, ctx: { cwd }, event })),
	);
	return (event.input as { oldText: string }).oldText;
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

	// A drifted second line: the error must still point at the first line
	// that exists in the file, as it does for an LF oldText.
	it.each(ENDINGS)(
		"the read guard locates the first line of a drifted %s oldText",
		(_name, eol) => {
			const env = setupTestEnvironment("pi-lens-6167-hint-");
			try {
				const filePath = createTempFile(
					env.tmpDir,
					"src/f.ts",
					["const alpha = compute(1);", "const beta = other(2);", ""].join(eol),
				);
				const oldText = [
					"const alpha = compute(1);",
					"const beta = changed(9);",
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
			} finally {
				env.cleanup();
			}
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
					{ tool: "rust-clippy", extension: ".rs", candidates: [file] },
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
});
