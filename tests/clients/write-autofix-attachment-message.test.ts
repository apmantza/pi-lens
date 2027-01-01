/**
 * #1590, #6599: one tool result, one instruction about the target file, and
 * the agent gets the lines autofix changed, not the whole file again. Every
 * later request replays a tool result, so a 30 kB file cost 30 kB each time.
 *
 * These tests run the REAL composition: `runPipeline` is NOT mocked, so the
 * pipeline half of the message is produced by the shipping code. Only the
 * dispatch and LSP seams are stubbed, exactly as tests/clients/pipeline.test.ts
 * stubs them, and autofix is driven by a fake biome client that rewrites the
 * file. Every existing attachment test mocks `runPipeline` away, which is why
 * the contradiction was invisible to them.
 */

import { briefChange } from "../../clients/post-autofix-notice.js";
import { CHECKED_BY_FIXTURE } from "../support/dispatch-verdict.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BiomeClient } from "../../clients/biome-client.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { extractWrittenPathsFromCommand } from "../../clients/bash-file-access.js";
import { getProjectChangeLogPath } from "../../clients/project-changes.js";
import type { ProjectChangeEntry } from "../../clients/project-changes.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { handleToolCall } from "../../clients/runtime-tool-call.js";
import { handleToolResult } from "../../clients/runtime-tool-result.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

const logLatency = vi.hoisted(() => vi.fn());
vi.mock("../../clients/latency-logger.js", async (importActual) => ({
	...(await importActual<typeof import("../../clients/latency-logger.js")>()),
	logLatency,
}));
vi.mock("../../clients/dispatch/integration.js", async (importActual) => ({
	...(await importActual<
		typeof import("../../clients/dispatch/integration.js")
	>()),
	dispatchLintWithResult: vi.fn(),
	computeCascadeForFile: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../clients/recent-touches.js", () => ({
	appendRecentTouches: vi.fn().mockResolvedValue(undefined),
}));

import { dispatchLintWithResult } from "../../clients/dispatch/integration.js";
import { runHandlerExpectingNoThrow } from "../support/handler-verdict.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";

const SHOWN = "It holds what you wrote, with this change:";
const RE_READ = "Re-read it before you edit it again.";

const textOf = (
	returned: { content: Array<{ text?: string }> } | undefined | void,
): string =>
	(returned?.content ?? []).map((part) => part.text ?? "").join("\n");

/** Applies `briefChange`'s hunks to the agent's text, as the agent reads them. */
function applyChange(before: string, change: string): string {
	const old = before.split("\n");
	const now: string[] = [];
	let at = 0;
	for (const row of change === "" ? [] : change.split("\n")) {
		const [, start, count] = /^@@ -(\d+),(\d+) /.exec(row) ?? [];
		if (start !== undefined) {
			// A side of no lines names the line before it, as `diff -U0` prints it.
			const next = count === "0" ? Number(start) : Number(start) - 1;
			now.push(...old.slice(at, next));
			at = next;
		} else if (row.startsWith("-")) {
			expect(row.slice(1)).toBe(old[at]);
			at += 1;
		} else now.push(row.slice(1));
	}
	return [...now, ...old.slice(at)].join("\n");
}

/** Every attachment-decision telemetry row this tool result logged. */
function decisionRows(): Array<{ path: string; decision: string }> {
	return logLatency.mock.calls
		.map((call) => call[0])
		.filter((row) => row.phase === "authoritative_content_attachment_decision")
		.map((row) => row.metadata);
}

/** A biome that "fixes" the file by writing `content` to it. */
function fixingBiome(content: (filePath: string) => string): BiomeClient {
	return {
		isSupportedFile: () => true,
		resolveCommandForFile: async () => ({ cwd: "", command: "biome" }),
		fixFileAsync: async (filePath: string) => {
			fs.writeFileSync(filePath, content(filePath));
			return { success: true, changed: true, fixed: 1 };
		},
	} as unknown as BiomeClient;
}

function toolDeps(runtime: RuntimeCoordinator, biomeClient: BiomeClient) {
	// #3005 fixture recurrence: the real pipeline must reach the Biome writer
	// before attachment-budget behavior is observed.
	fs.writeFileSync(
		path.join(runtime.projectRoot, "package.json"),
		JSON.stringify({ devDependencies: { "@biomejs/biome": "^2.4.10" } }),
	);
	fs.writeFileSync(
		path.join(runtime.projectRoot, "package-lock.json"),
		JSON.stringify({
			lockfileVersion: 3,
			packages: {
				"": {},
				"node_modules/@biomejs/biome": { version: "2.4.10" },
			},
		}),
	);
	return {
		getFlag: (name: string) => name === "no-lsp",
		dbg: () => {},
		runtime,
		cacheManager: { addModifiedRange: () => {}, readTurnState: () => ({}) },
		biomeClient,
		ruffClient: {
			isPythonFile: () => false,
			ensureAvailable: async () => false,
		},
		resetLSPService: () => {},
		agentBehaviorRecord: () => [],
		formatBehaviorWarnings: () => "",
	} as unknown as Parameters<typeof handleToolResult>[0];
}

function bashCallDeps(runtime: RuntimeCoordinator, command: string) {
	return {
		event: { toolName: "bash", input: { command } },
		ctx: { cwd: runtime.projectRoot },
		lensEnabled: true,
		getFlag: (name: string) => name === "no-lsp",
		dbg: () => {},
		runtime,
		cacheManager: new CacheManager(false),
		ensureLSPConfigInitialized: async () => {},
		updateLspStatus: () => {},
		resetLSPService: () => {},
	} as Parameters<typeof handleToolCall>[0];
}

function changeLogEntries(cwd: string): ProjectChangeEntry[] {
	const logPath = getProjectChangeLogPath(cwd);
	if (!fs.existsSync(logPath)) return [];
	return fs
		.readFileSync(logPath, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as ProjectChangeEntry);
}

describe("#1590 post-autofix instruction has one author", () => {
	// The real `runPipeline` runs in this file, so the autofix trust gate
	// (#5851) must see a trusted project or every writer declines.
	beforeEach(() => {
		setProjectTrustState("trusted");
	});
	beforeEach(async () => {
		logLatency.mockClear();
		await installLspServiceDouble({
			resyncGitChangedFiles: vi.fn().mockResolvedValue(undefined),
			supportsLSP: () => false,
			hasLSP: async () => false,
			openFile: async () => {},
			touchFile: async () => {},
			getAllDiagnostics: async () => new Map(),
		});
		vi.mocked(dispatchLintWithResult).mockReset();
		vi.mocked(dispatchLintWithResult).mockResolvedValue({
			diagnostics: [],
			blockers: [],
			warnings: [],
			baselineWarningCount: 0,
			fixed: [],
			resolvedCount: 0,
			output: "pipeline analysis visible",
			blockerOutput: "",
			verdict: CHECKED_BY_FIXTURE,
			hasBlockers: false,
		} as never);
	});

	afterEach(() => {
		resetProjectTrust();
	});

	it.each([
		["one changed line", "a\nb\nc\n", "a\nB\nc\n"],
		["a line removed at the start", "x\na\nb\n", "a\nb\n"],
		["lines added at the end", "a\n", "a\nb\nc\n"],
		["white space only", "if (a) {\n  b;\n}\n", "if (a) {\n\tb;\n}\n"],
		["a final newline added", "a", "a\n"],
		["CRLF line ends", "a\r\nb\r\n", "a\nb\n"],
		["two far apart changes", "a\nb\nc\nd\ne\n", "A\nb\nc\nd\n"],
		["repeated lines", "}\n}\nx\n}\n", "}\nx\n}\n}\n"],
		["everything removed", "a\nb", ""],
		["nothing", "a\n", "a\n"],
	])("the change gives the file's exact bytes: %s", (_name, before, after) => {
		const change = briefChange(before, after);
		expect(change).toBeDefined();
		expect(applyChange(before, change ?? "")).toBe(after);
	});

	it.each([
		["a line added", "a\nc\n", "a\nb\nc\n", "@@ -1,0 +2,1 @@\n+b"],
		["a line added first", "b\n", "a\nb\n", "@@ -0,0 +1,1 @@\n+a"],
		["a line removed", "a\nb\nc\n", "a\nc\n", "@@ -2,1 +1,0 @@\n-b"],
	])(
		"numbers the change as `diff -U0` does: %s",
		(_name, before, after, change) => {
			// RECURRENCE GUARDED: #6599 review F2: `@@ -2,0 +2,1 @@` for a line
			// added after line 1 puts it one line too low.
			expect(briefChange(before, after)).toBe(change);
		},
	);

	const numbered = (name: string, count: number) =>
		Array.from({ length: count }, (_, i) => `${name}${i}`).join("\n");
	it.each([
		["4,000 characters", (size: number) => ["a", "b".repeat(size)], 3_980],
		[
			"200 changed lines",
			(size: number) => [numbered("a", size), numbered("b", size)],
			100,
		],
	] as const)("no change is stated past %s", (_name, texts, most) => {
		const change = (size: number) => {
			const [before = "", after = ""] = texts(size);
			return briefChange(before, after);
		};
		expect(change(most)).toBeDefined();
		expect(change(most + 1)).toBeUndefined();
	});

	it.each([
		["long", `${"x".repeat(5_000)}\n`, "const a=1;\n"],
		["for a text the call did not hold", "const a = 1;\n", undefined],
	])("a change %s says re-read, once", async (_name, fixed, content) => {
		const env = setupTestEnvironment("pi-lens-6599-re-read-");
		try {
			const filePath = createTempFile(env.tmpDir, "big.ts", "const a=1;\n");
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;

			const text = textOf(
				await handleToolResult({
					...toolDeps(
						runtime,
						fixingBiome(() => fixed),
					),
					event: {
						toolName: "write",
						input: { path: filePath, content },
						content: [],
					},
				} as never),
			);

			expect(text.split(RE_READ)).toHaveLength(2);
			expect(text).toContain("big.ts");
			expect(text).not.toContain(SHOWN);
			expect(text).not.toContain(fixed);
			expect(decisionRows().map((row) => row.decision)).toEqual(["re-read"]);
		} finally {
			env.cleanup();
		}
	});

	it("a brief change is told, and the rest of the file is not", async () => {
		const env = setupTestEnvironment("pi-lens-6599-shown-");
		try {
			const rest = Array.from(
				{ length: 400 },
				(_, i) => `export const v${i} = ${i};\n`,
			).join("");
			const filePath = createTempFile(env.tmpDir, "small.ts", "old\n");
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;

			const returned = await handleToolResult({
				...toolDeps(
					runtime,
					fixingBiome(() => `const a = 1;\n${rest}`),
				),
				event: {
					toolName: "write",
					input: { path: filePath, content: `const a=1;\n${rest}` },
					content: [],
				},
			} as never);

			const text = textOf(returned);
			expect(text).toContain(
				`small.ts. ${SHOWN}\n@@ -1,1 +1,1 @@\n-const a=1;\n+const a = 1;`,
			);
			expect(text).not.toContain(RE_READ);
			expect(text.length).toBeLessThan(400);
			expect(decisionRows()).toEqual([
				expect.objectContaining({ decision: "shown", chars: 41 }),
			]);
		} finally {
			env.cleanup();
		}
	});

	it("opaque bash recovery preserves analysis without claiming authorship", async () => {
		const env = setupTestEnvironment("pi-lens-1590-aggregate-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			// #3226 recurrence: a parser-recognized bash redirect plus a direct
			// handleToolResult call can pass without exercising opaque baseline,
			// recovery, or ownership gating. Keep the host/bash boundary mocked by
			// deterministic in-process writes; no child or timing is involved.
			const fileA = createTempFile(
				env.tmpDir,
				"opaque-existing.ts",
				"const a=1;\n",
			);
			const fileB = path.join(env.tmpDir, "opaque-created.ts");
			const command = `opaque-mutator --existing "${fileA}" --create "${fileB}"`;
			expect(extractWrittenPathsFromCommand(command, env.tmpDir)).toEqual([]);
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			const resultDeps = toolDeps(
				runtime,
				fixingBiome(() => "const shouldNotRun = true;\n"),
			);
			expect(
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(bashCallDeps(runtime, command)),
				),
			).toBeUndefined();
			fs.writeFileSync(fileA, "const a = 2;\n");
			fs.writeFileSync(fileB, "export const created = true;\n");

			const returned = await handleToolResult({
				...resultDeps,
				event: {
					toolName: "bash",
					input: { command },
					content: [{ type: "text", text: "bash complete" }],
				},
			} as never);

			expect(returned).toBeDefined();
			const returnedText = (returned?.content ?? [])
				.map((part) => part.text ?? "")
				.join("\n");
			expect(returnedText).toContain("pipeline analysis visible");
			expect(returnedText).not.toContain("Auto-format/fix changed");
			const opaqueEntries = changeLogEntries(env.tmpDir).filter(
				(entry) => entry.source === "opaque-script",
			);
			expect(
				opaqueEntries.map((entry) => path.resolve(entry.filePath)).sort(),
			).toEqual([fileA, fileB].map((file) => path.resolve(file)).sort());
			expect(runtime.getMutationsSince(0)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						filePath: path.resolve(fileA),
						source: "opaque-script",
					}),
					expect.objectContaining({
						filePath: path.resolve(fileB),
						source: "opaque-script",
					}),
				]),
			);
			expect(decisionRows()).toEqual([]);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("a bash write is told to re-read: pi-lens never saw the text the agent holds", async () => {
		const env = setupTestEnvironment("pi-lens-1590-recognized-");
		try {
			const filePath = createTempFile(
				env.tmpDir,
				"direct.ts",
				"const direct=1;\n",
			);
			const command = `echo direct > "${filePath}"`;
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			const resultDeps = toolDeps(
				runtime,
				fixingBiome(() => "const direct = 1;\n"),
			);
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(bashCallDeps(runtime, command)),
			);
			fs.writeFileSync(filePath, "const direct=2;\n");

			const returned = await handleToolResult({
				...resultDeps,
				event: { toolName: "bash", input: { command }, content: [] },
			} as never);

			expect(returned).toBeDefined();
			const text = (returned?.content ?? [])
				.map((part) => part.text ?? "")
				.join("\n");
			expect(text).toContain("direct.ts. " + RE_READ);
			expect(text).not.toContain("const direct = 1;");
		} finally {
			env.cleanup();
		}
	});

	it("a mutation that attached nothing still logs a decision row (#1590 F1)", async () => {
		const env = setupTestEnvironment("pi-lens-1590-none-");
		try {
			// The autofix changed the file and then left no readable content
			// behind — a fixer that deletes or renames its target. There is no
			// change to show, so the decision is `none`. A missing row here would be indistinguishable
			// from missing instrumentation.
			const filePath = createTempFile(env.tmpDir, "gone.ts", "const a=1;\n");
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;

			const returned = await handleToolResult({
				...toolDeps(
					runtime,
					fixingBiome(() => "unused"),
				),
				biomeClient: {
					isSupportedFile: () => true,
					resolveCommandForFile: async () => ({ cwd: "", command: "biome" }),
					fixFileAsync: async (target: string) => {
						fs.rmSync(target);
						return { success: true, changed: true, fixed: 1 };
					},
				},
				event: {
					toolName: "write",
					input: { path: filePath },
					content: [],
				},
			} as never);

			const text = (returned?.content ?? [])
				.map((part) => part.text ?? "")
				.join("\n");
			expect(text).not.toContain(SHOWN);
			expect(text).toContain(RE_READ);
			expect(decisionRows()).toHaveLength(1);
			expect(decisionRows()[0].decision).toBe("none");
			expect(decisionRows()[0].path).toContain(path.basename(filePath));
		} finally {
			env.cleanup();
		}
	});

	it("records the real autofix bytes in the after-write record (#2499 F2)", async () => {
		const env = setupTestEnvironment("pi-lens-2499-after-write-");
		try {
			const filePath = createTempFile(env.tmpDir, "sample.ts", "const a=1;\n");
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			const noteAfterWriteHash = vi.spyOn(
				runtime.partialApplyRecords,
				"noteAfterWriteHash",
			);

			await handleToolResult({
				...toolDeps(
					runtime,
					fixingBiome(() => "const a = 1;\n"),
				),
				_autofixMode: "immediate",
				event: {
					toolName: "edit",
					input: {
						path: filePath,
						edits: [{ oldText: "const a=1;", newText: "const a=1;" }],
					},
					content: [],
				},
			} as never);

			expect(noteAfterWriteHash).toHaveBeenCalledOnce();
			expect(noteAfterWriteHash.mock.calls[0]?.[3]).toBe(
				(await import("node:crypto"))
					.createHash("sha256")
					.update(fs.readFileSync(filePath))
					.digest("hex"),
			);
		} finally {
			env.cleanup();
		}
	});
});
