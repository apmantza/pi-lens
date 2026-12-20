/**
 * #703: `getProjectIgnoreMatcher` must honor git's "a tracked file is never
 * ignored" rule for the `global`/`gitignore` layers, while still letting a
 * `.pi-lens.json` (`pilens` layer) pattern exclude a tracked file — that
 * layer is pi-lens-native intent, not a git emulation.
 *
 * These are real-git-repo tests (execFileSync git init/add/commit), following
 * the same fixture shape as `git-tracked-ignore.test.ts` (#701).
 */
import { execFileSync } from "../support/git-fixture-env.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { analyzeFile } from "../../clients/mcp/analyze.js";
import {
	clearWidgetState,
	getFileDiagnosticSummaries,
} from "../../clients/widget-state.js";
import { consumeTurnEndFindings } from "../../clients/runtime-context.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleToolResult } from "../../clients/runtime-tool-result.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import {
	_resetTrackedFilesCacheForTests,
	parseTrackedFilesOutput,
} from "../../clients/git-tracked-ignore.js";
import {
	createProjectIgnoreMatcher,
	getProjectIgnoreMatcher,
} from "../../clients/file-utils.js";
import { collectSourceFilesAsync } from "../../clients/source-filter.js";
import { resetProjectLensConfigCache } from "../../clients/project-lens-config.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

function initGitRepo(cwd: string): void {
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
	execFileSync("git", ["config", "user.name", "Test"], { cwd });
}

function commitFile(cwd: string, relativePath: string): void {
	// `-f`: a file matching `.gitignore` (this suite's whole point) needs
	// force-add to get tracked at all — exactly the "force-tracked despite a
	// matching ignore pattern" scenario #703 describes.
	execFileSync("git", ["add", "-f", relativePath], { cwd });
	execFileSync("git", ["commit", "-q", "-m", `add ${relativePath}`], { cwd });
}

/** The rendered text a pi host tool result carries, never the JSON wire form. */
function renderedResultText(result: unknown): string {
	const content = (result as { content?: Array<{ text?: string }> } | undefined)
		?.content;
	return Array.isArray(content)
		? content.map((part) => part.text ?? "").join("\n")
		: "";
}

describe("tracked-aware ignore matcher (#703)", () => {
	beforeEach(() => {
		_resetTrackedFilesCacheForTests();
		resetProjectLensConfigCache();
	});
	afterEach(() => {
		_resetTrackedFilesCacheForTests();
		resetProjectLensConfigCache();
	});

	it("does NOT ignore a tracked file matching a .gitignore pattern once primed", async () => {
		const env = setupTestEnvironment("pi-lens-tracked-ignore-");
		try {
			initGitRepo(env.tmpDir);
			const trackedPath = createTempFile(
				env.tmpDir,
				"clients/test-runner-client.ts",
				"export const x = 1;\n",
			);
			commitFile(env.tmpDir, "clients/test-runner-client.ts");
			createTempFile(env.tmpDir, ".gitignore", "test-*.ts\n");

			const matcher = getProjectIgnoreMatcher(env.tmpDir);
			// Sanity: the pattern really does match syntactically.
			expect(matcher.isIgnored(trackedPath, false)).toBe(true);

			await matcher.ensureTrackedIndex();
			expect(matcher.isIgnored(trackedPath, false)).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("ignores the same tracked file when the matcher is never primed (fail-open, documents degrade-to-pattern-only)", async () => {
		const env = setupTestEnvironment("pi-lens-tracked-ignore-unprimed-");
		try {
			initGitRepo(env.tmpDir);
			const trackedPath = createTempFile(
				env.tmpDir,
				"clients/test-runner-client.ts",
				"export const x = 1;\n",
			);
			commitFile(env.tmpDir, "clients/test-runner-client.ts");
			createTempFile(env.tmpDir, ".gitignore", "test-*.ts\n");

			// Fresh matcher instance, `ensureTrackedIndex()` deliberately never
			// awaited — sync callers that never prime must keep today's
			// pattern-only behavior.
			const matcher = getProjectIgnoreMatcher(env.tmpDir);
			expect(matcher.isIgnored(trackedPath, false)).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	it("still ignores a tracked file matching a .pi-lens.json pattern (pilens layer excludes regardless of tracked status)", async () => {
		const env = setupTestEnvironment("pi-lens-tracked-ignore-pilens-");
		try {
			initGitRepo(env.tmpDir);
			const trackedPath = createTempFile(
				env.tmpDir,
				"clients/test-runner-client.ts",
				"export const x = 1;\n",
			);
			createTempFile(
				env.tmpDir,
				".pi-lens.json",
				JSON.stringify({ ignore: ["test-*.ts"] }),
			);
			commitFile(env.tmpDir, "clients/test-runner-client.ts");

			const matcher = getProjectIgnoreMatcher(env.tmpDir);
			await matcher.ensureTrackedIndex();
			// Unlike the .gitignore-layer case above, a .pi-lens.json match keeps
			// excluding even though the file is primed-and-tracked.
			expect(matcher.isIgnored(trackedPath, false)).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	it("still ignores an untracked file matching .gitignore (unchanged behavior)", async () => {
		const env = setupTestEnvironment("pi-lens-tracked-ignore-untracked-");
		try {
			initGitRepo(env.tmpDir);
			createTempFile(env.tmpDir, ".gitignore", "test-*.ts\n");
			const untrackedPath = createTempFile(
				env.tmpDir,
				"clients/test-scratch.ts",
				"export const y = 1;\n",
			);

			const matcher = getProjectIgnoreMatcher(env.tmpDir);
			await matcher.ensureTrackedIndex();
			expect(matcher.isIgnored(untrackedPath, false)).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	it("negation still wins last-match-wins across layers once primed", async () => {
		const env = setupTestEnvironment("pi-lens-tracked-ignore-negation-");
		try {
			initGitRepo(env.tmpDir);
			createTempFile(env.tmpDir, ".gitignore", "fixtures/**\n");
			createTempFile(
				env.tmpDir,
				".pi-lens.json",
				JSON.stringify({ ignore: ["!fixtures/keep.ts"] }),
			);
			const keepPath = createTempFile(
				env.tmpDir,
				"fixtures/keep.ts",
				"export const z = 1;\n",
			);
			const noisePath = createTempFile(
				env.tmpDir,
				"fixtures/noise.ts",
				"export const w = 1;\n",
			);
			// Only `keep.ts` is tracked. The negation must win regardless of
			// tracked status here — the LAST matching pattern (the pilens
			// negation) determines the verdict, and a negated match is never
			// "ignored" in the first place, tracked or not. `noise.ts` stays
			// untracked so its `.gitignore`-layer match is unaffected by #703's
			// tracked-rescue (which only applies to files git actually knows
			// about) and still gets excluded as before.
			commitFile(env.tmpDir, "fixtures/keep.ts");

			const matcher = getProjectIgnoreMatcher(env.tmpDir);
			await matcher.ensureTrackedIndex();
			expect(matcher.isIgnored(keepPath, false)).toBe(false);
			expect(matcher.isIgnored(noisePath, false)).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	it("degrades to pattern-only, no throw, outside a git repo", async () => {
		const env = setupTestEnvironment("pi-lens-tracked-ignore-nogit-");
		try {
			createTempFile(env.tmpDir, ".gitignore", "test-*.ts\n");
			const filePath = createTempFile(
				env.tmpDir,
				"clients/test-runner-client.ts",
				"export const x = 1;\n",
			);

			const matcher = getProjectIgnoreMatcher(env.tmpDir);
			await expect(matcher.ensureTrackedIndex()).resolves.toBeUndefined();
			// No git repo ⇒ tracked status is unknowable ⇒ pattern-only verdict.
			expect(matcher.isIgnored(filePath, false)).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	it("cross-separator paths resolve to the same tracked-rescue verdict", async () => {
		const env = setupTestEnvironment("pi-lens-tracked-ignore-sep-");
		try {
			initGitRepo(env.tmpDir);
			createTempFile(
				env.tmpDir,
				"clients/nested/test-deep.ts",
				"export const x = 1;\n",
			);
			commitFile(env.tmpDir, "clients/nested/test-deep.ts");
			createTempFile(env.tmpDir, ".gitignore", "test-*.ts\n");

			const matcher = createProjectIgnoreMatcher(env.tmpDir);
			await matcher.ensureTrackedIndex();

			// One separator form recorded via path.join (native), the other forced
			// to the opposite style — both must resolve to the same tracked-rescue
			// verdict (refs #703 constraint 6 / #210's normalizeMapKey precedent).
			const forwardSlashPath = `${env.tmpDir.replace(/\\/g, "/")}/clients/nested/test-deep.ts`;
			const backslashPath = path.join(
				env.tmpDir,
				"clients",
				"nested",
				"test-deep.ts",
			);

			expect(matcher.isIgnored(forwardSlashPath, false)).toBe(false);
			expect(matcher.isIgnored(backslashPath, false)).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("Windows-cased lookup path still resolves the tracked-rescue verdict (#703 perf follow-up: normalizeEphemeralMapKey, not realpath)", async () => {
		// The tracked-set switched from `normalizeMapKey` (realpath-backed) to
		// `normalizeEphemeralMapKey` (cheap slash-fold + Windows-lowercase, no
		// fs I/O) for perf — this pins that an upper-cased lookup path still
		// finds the (lowercase-folded) tracked entry on win32, and is a no-op
		// assertion elsewhere (POSIX never folds case).
		const env = setupTestEnvironment("pi-lens-tracked-ignore-case-");
		try {
			initGitRepo(env.tmpDir);
			createTempFile(
				env.tmpDir,
				"clients/test-runner-client.ts",
				"export const x = 1;\n",
			);
			commitFile(env.tmpDir, "clients/test-runner-client.ts");
			createTempFile(env.tmpDir, ".gitignore", "test-*.ts\n");

			const matcher = getProjectIgnoreMatcher(env.tmpDir);
			await matcher.ensureTrackedIndex();

			const upperCasedPath = path.join(
				env.tmpDir.toUpperCase(),
				"CLIENTS",
				"TEST-RUNNER-CLIENT.TS",
			);
			if (process.platform === "win32") {
				// The tracked-rescue must still apply: the syntactic fold
				// case-normalizes both sides of the comparison.
				expect(matcher.isIgnored(upperCasedPath, false)).toBe(false);
			} else {
				// POSIX is case-sensitive end to end (no fold applied, and
				// path.relative treats the differently-cased root as outside the
				// matcher's root entirely) — nothing meaningful to assert about
				// tracked-rescue here beyond "does not throw".
				expect(() => matcher.isIgnored(upperCasedPath, false)).not.toThrow();
			}
		} finally {
			env.cleanup();
		}
	});

	it("integration: a walk over the fixture repo includes the tracked pattern-matched file", async () => {
		const env = setupTestEnvironment("pi-lens-tracked-ignore-walk-");
		try {
			initGitRepo(env.tmpDir);
			createTempFile(
				env.tmpDir,
				"clients/test-runner-client.ts",
				"export const x = 1;\n",
			);
			commitFile(env.tmpDir, "clients/test-runner-client.ts");
			createTempFile(env.tmpDir, ".gitignore", "test-*.ts\n");
			createTempFile(env.tmpDir, "clients/real.ts", "export const y = 1;\n");

			const files = await collectSourceFilesAsync(env.tmpDir);
			const rel = files
				.map((f) => path.relative(env.tmpDir, f).replace(/\\/g, "/"))
				.sort();
			expect(rel).toContain("clients/test-runner-client.ts");
			expect(rel).toContain("clients/real.ts");
		} finally {
			env.cleanup();
		}
	});

	it("parseTrackedFilesOutput parses repo-relative lines into normalized ids, skipping blanks and excluded dirs", () => {
		const cwd = process.cwd();
		const ids = parseTrackedFilesOutput(
			[
				"clients/tracked.ts",
				"",
				"node_modules/dep/index.js",
				"scripts/tmp.mjs",
			].join("\n"),
			cwd,
		);
		expect(ids.size).toBe(2);
	});
});

// #6401: the MCP per-edit analyze facade used to dispatch a tracked archive
// copy without consulting the project ignore matcher. The archive matches a
// `.pi-lens.json` `ignore` line; the live control file does not.
describe("analyzeFile consults the project ignore matcher (#6401)", () => {
	beforeEach(async () => {
		_resetTrackedFilesCacheForTests();
		resetProjectLensConfigCache();
		await installLspServiceDouble({
			supportsLSP: () => true,
			touchFile: async (filePath: string) => {
				const source = fs.readFileSync(filePath, "utf8");
				const imported =
					/^import ([A-Za-z0-9_]+)/m.exec(source)?.[1] ?? "missing";
				return {
					diags: [
						{
							severity: 1 as const,
							message: `Import "${imported}" could not be resolved`,
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 1 },
							},
							code: "reportMissingImports",
							source: "Pyright",
							serverId: "python",
						},
					],
					confirmation: "confirmed",
					binding: { boundToCurrentDisk: true },
					answeredServerIds: ["python"],
				};
			},
		});
	});

	afterEach(() => {
		_resetTrackedFilesCacheForTests();
		resetProjectLensConfigCache();
	});

	it("skips a tracked archive copy matching ignore while the live control still reports reportMissingImports", async () => {
		const env = setupTestEnvironment("pi-lens-6401-");
		const flags = {
			"no-ast-grep": true,
			"no-opengrep": true,
			"no-typos": true,
		};
		try {
			initGitRepo(env.tmpDir);
			const archiveRel =
				".momotron/plans/issue-2/runs/20261219-01/artifacts/workspace/tests/test_completion.py";
			const archive = createTempFile(
				env.tmpDir,
				archiveRel,
				"import test_integration\n\ndef test_ok():\n    assert True\n",
			);
			const controlRel = "tests/test_control.py";
			const control = createTempFile(
				env.tmpDir,
				controlRel,
				"import missing_module\n\ndef test_control():\n    assert True\n",
			);
			createTempFile(
				env.tmpDir,
				".pi-lens.json",
				JSON.stringify({
					ignore: [".momotron/plans/*/runs/*/artifacts/workspace/**"],
					dispatch: {
						disabledRunners: ["pyright", "ruff-lint", "mypy"],
					},
				}),
			);
			commitFile(env.tmpDir, ".pi-lens.json");
			commitFile(env.tmpDir, archiveRel);
			commitFile(env.tmpDir, controlRel);
			const archiveBytesBefore = fs.readFileSync(archive);

			const archiveResult = await analyzeFile(archive, env.tmpDir, {
				flags,
				record: false,
			});
			expect(
				archiveResult.diagnostics.some(
					(diagnostic) => diagnostic.rule === "Pyright:reportMissingImports",
				),
			).toBe(false);
			expect(archiveResult.ignored).toMatchObject({
				reason: expect.stringContaining("ignore"),
			});
			expect(archiveResult.verdict).toEqual({
				checked: false,
				reason: "ignored by project ignore config",
			});
			expect(archiveResult.hasBlockers).toBe(false);
			expect(archiveResult.counts.diagnostics).toBe(0);
			expect(archiveResult.diagnostics).toEqual([]);

			const controlResult = await analyzeFile(control, env.tmpDir, {
				flags,
				record: false,
			});
			expect(controlResult.hasBlockers).toBe(true);
			expect(
				controlResult.diagnostics.some(
					(diagnostic) => diagnostic.rule === "Pyright:reportMissingImports",
				),
			).toBe(true);

			expect(fs.readFileSync(archive)).toEqual(archiveBytesBefore);
		} finally {
			env.cleanup();
		}
	}, 30_000);

	it("clears the dispatcher's runner record when a file becomes ignored mid-flight", async () => {
		const env = setupTestEnvironment("pi-lens-6401-inflight-");
		const flags = {
			"no-ast-grep": true,
			"no-opengrep": true,
			"no-typos": true,
		};
		try {
			initGitRepo(env.tmpDir);
			const controlRel = "tests/test_control.py";
			const control = createTempFile(
				env.tmpDir,
				controlRel,
				"import missing_module\n\ndef test_control():\n    assert True\n",
			);
			const configPath = path.join(env.tmpDir, ".pi-lens.json");
			const baseConfig = {
				dispatch: {
					disabledRunners: ["pyright", "ruff-lint", "mypy"],
				},
			};
			fs.writeFileSync(configPath, JSON.stringify(baseConfig));
			commitFile(env.tmpDir, controlRel);
			clearWidgetState();

			// The LSP double writes the ignore config while dispatch is in flight,
			// after the gate accepted the file: the real dispatcher still calls
			// recordRunner for its runners, so the record-site recheck must drop
			// that stored record too, not only skip recordDiagnostics.
			let wroteIgnore = false;
			await installLspServiceDouble({
				supportsLSP: () => true,
				touchFile: async () => {
					if (!wroteIgnore) {
						wroteIgnore = true;
						fs.writeFileSync(
							configPath,
							JSON.stringify({
								...baseConfig,
								ignore: [controlRel],
							}),
						);
					}
					return {
						diags: [
							{
								severity: 1 as const,
								message: 'Import "missing_module" could not be resolved',
								range: {
									start: { line: 0, character: 0 },
									end: { line: 0, character: 1 },
								},
								code: "reportMissingImports",
								source: "Pyright",
								serverId: "python",
							},
						],
						confirmation: "confirmed",
						binding: { boundToCurrentDisk: true },
						answeredServerIds: ["python"],
					};
				},
			});

			const result = await analyzeFile(control, env.tmpDir, { flags });
			expect(result.ignored).toBeUndefined();
			expect(wroteIgnore).toBe(true);
			expect(getFileDiagnosticSummaries()).toEqual([]);
		} finally {
			clearWidgetState();
			env.cleanup();
		}
	}, 30_000);

	it("analyzes a tracked .gitignore-matching file on a cold process (primes the tracked index before the gate)", async () => {
		const env = setupTestEnvironment("pi-lens-6401-cold-");
		const flags = {
			"no-ast-grep": true,
			"no-opengrep": true,
			"no-typos": true,
		};
		try {
			initGitRepo(env.tmpDir);
			const liveRel = "tests/test_tracked_live.py";
			const live = createTempFile(
				env.tmpDir,
				liveRel,
				"import missing_module\n\ndef test_live():\n    assert True\n",
			);
			commitFile(env.tmpDir, liveRel);
			createTempFile(env.tmpDir, ".gitignore", "tests/test_*.py\n");
			_resetTrackedFilesCacheForTests();

			const result = await analyzeFile(live, env.tmpDir, {
				flags,
				record: false,
			});
			expect(result.ignored).toBeUndefined();
			expect(
				result.diagnostics.some(
					(diagnostic) => diagnostic.rule === "Pyright:reportMissingImports",
				),
			).toBe(true);
		} finally {
			env.cleanup();
		}
	}, 30_000);

	it("keeps a live target's cached blocker when an ignored directory alias points at it", async () => {
		const env = setupTestEnvironment("pi-lens-6401-symlink-");
		const flags = {
			"no-ast-grep": true,
			"no-opengrep": true,
			"no-typos": true,
		};
		try {
			initGitRepo(env.tmpDir);
			const targetRel = "target/live.py";
			const target = createTempFile(
				env.tmpDir,
				targetRel,
				"import missing_module\n\ndef test_live():\n    assert True\n",
			);
			commitFile(env.tmpDir, targetRel);
			const linkDir = path.join(env.tmpDir, "link");
			fs.symlinkSync(
				path.join(env.tmpDir, "target"),
				linkDir,
				process.platform === "win32" ? "junction" : "dir",
			);
			const linkFile = path.join(linkDir, "live.py");
			createTempFile(
				env.tmpDir,
				".pi-lens.json",
				JSON.stringify({
					ignore: ["link/live.py"],
					dispatch: {
						disabledRunners: ["pyright", "ruff-lint", "mypy"],
					},
				}),
			);
			clearWidgetState();

			const liveResult = await analyzeFile(target, env.tmpDir, { flags });
			expect(liveResult.ignored).toBeUndefined();
			expect(getFileDiagnosticSummaries()).toEqual([
				expect.objectContaining({ filePath: target, blocking: 1 }),
			]);

			const linkResult = await analyzeFile(linkFile, env.tmpDir, { flags });
			expect(linkResult.ignored).toEqual({
				reason: "ignored by project ignore config",
			});
			expect(getFileDiagnosticSummaries()).toEqual([
				expect.objectContaining({ filePath: target, blocking: 1 }),
			]);
		} finally {
			clearWidgetState();
			env.cleanup();
		}
	}, 30_000);

	it("keeps an inner checkout's record when the enclosing context ignores the same path", async () => {
		const env = setupTestEnvironment("pi-lens-6401-contexts-");
		const flags = {
			"no-ast-grep": true,
			"no-opengrep": true,
			"no-typos": true,
		};
		try {
			const outer = env.tmpDir;
			const inner = path.join(outer, "inner");
			initGitRepo(outer);
			createTempFile(outer, ".gitignore", "inner/tests/*.py\n");
			commitFile(outer, ".gitignore");

			fs.mkdirSync(path.join(inner, "tests"), { recursive: true });
			initGitRepo(inner);
			createTempFile(
				inner,
				".pi-lens.json",
				JSON.stringify({
					dispatch: {
						disabledRunners: ["pyright", "ruff-lint", "mypy"],
					},
				}),
			);
			const target = createTempFile(
				inner,
				"tests/live.py",
				"import missing_module\n\ndef test_live():\n    assert True\n",
			);
			commitFile(inner, ".pi-lens.json");
			commitFile(inner, "tests/live.py");
			clearWidgetState();

			const innerResult = await analyzeFile(target, inner, { flags });
			expect(innerResult.ignored).toBeUndefined();
			expect(getFileDiagnosticSummaries()).toEqual([
				expect.objectContaining({ filePath: target, blocking: 1 }),
			]);

			const outerResult = await analyzeFile(target, outer, { flags });
			expect(outerResult.ignored).toEqual({
				reason: "ignored by project ignore config",
			});
			expect(getFileDiagnosticSummaries()).toEqual([
				expect.objectContaining({ filePath: target, blocking: 1 }),
			]);
		} finally {
			clearWidgetState();
			env.cleanup();
		}
	}, 30_000);

	it("skips the tracked archive through the real pi tool_result path and turn-end findings while the live control still blocks", async () => {
		const env = setupTestEnvironment("pi-lens-6401-pi-");
		const flags = new Set([
			"no-autofix",
			"no-autoformat",
			"no-complexity",
			"no-tests",
		]);
		try {
			initGitRepo(env.tmpDir);
			const archiveRel =
				".momotron/plans/issue-2/runs/20261219-01/artifacts/workspace/tests/test_completion.py";
			const archive = createTempFile(
				env.tmpDir,
				archiveRel,
				"import test_integration\n\ndef test_ok():\n    assert True\n",
			);
			const controlRel = "tests/test_control.py";
			const control = createTempFile(
				env.tmpDir,
				controlRel,
				"import missing_module\n\ndef test_control():\n    assert True\n",
			);
			createTempFile(
				env.tmpDir,
				".pi-lens.json",
				JSON.stringify({
					ignore: [".momotron/plans/*/runs/*/artifacts/workspace/**"],
					dispatch: {
						disabledRunners: ["pyright", "ruff-lint", "mypy"],
					},
				}),
			);
			commitFile(env.tmpDir, ".pi-lens.json");
			commitFile(env.tmpDir, archiveRel);
			commitFile(env.tmpDir, controlRel);
			const archiveBytesBefore = fs.readFileSync(archive);
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			runtime.setTelemetryIdentity({ sessionId: "pi-6401" });
			const cacheManager = new CacheManager(false);
			const getFlag = (name: string) => flags.has(name);
			const deps = (target: string, content: string, toolCallId: string) =>
				({
					event: {
						toolName: "write",
						toolCallId,
						input: { path: target, content },
						content: [{ type: "text" as const, text: "ok" }],
					},
					getFlag,
					dbg: () => {},
					runtime,
					cacheManager,
					resetLSPService: () => {},
					agentBehaviorRecord: () => [],
					formatBehaviorWarnings: () => "",
					sessionId: "pi-6401",
					cwd: env.tmpDir,
				}) as Parameters<typeof handleToolResult>[0];

			const archiveResult = await handleToolResult(
				deps(archive, fs.readFileSync(archive, "utf8"), "w-archive"),
			);
			const archiveText = renderedResultText(archiveResult);
			expect(archiveText).not.toContain("reportMissingImports");
			expect(archiveText).not.toContain("test_completion.py");

			const controlResult = await handleToolResult(
				deps(control, fs.readFileSync(control, "utf8"), "w-control"),
			);
			const controlText = renderedResultText(controlResult);
			expect(controlText).toContain("missing_module");
			expect(controlText).toContain("could not be resolved");

			await handleTurnEnd({
				ctxCwd: env.tmpDir,
				getFlag: (name: string) =>
					name === "no-lsp" || name === "no-tests" || name === "no-complexity",
				dbg: () => {},
				runtime,
				cacheManager,
				knipClient: {
					ensureAvailable: async () => false,
					analyze: async () => ({
						success: true,
						issues: [],
						unusedExports: [],
						unusedFiles: [],
						unusedDeps: [],
						unlistedDeps: [],
						summary: "skipped",
					}),
				},
				deadCodeClients: [],
				depChecker: { ensureAvailable: async () => false },
				testRunnerClient: { getTestRunTarget: () => null },
				resetLSPService: () => {},
				resetFormatService: () => {},
			} as never);
			const findings = consumeTurnEndFindings(
				cacheManager,
				env.tmpDir,
				runtime,
				"pi-6401",
			);
			const findingsText = (findings?.messages ?? [])
				.map((message) => message.content)
				.join("\n");
			expect(findingsText).not.toContain("test_completion.py");
			expect(findingsText).not.toContain("test_integration");
			expect(findingsText).toContain("test_control.py");
			expect(findingsText).toContain("missing_module");
			const blockersText = JSON.stringify(
				runtime.blockers.getInlineBlockersSnapshot(),
			);
			expect(blockersText).not.toContain("test_completion.py");
			expect(blockersText).toContain("test_control.py");

			expect(fs.readFileSync(archive)).toEqual(archiveBytesBefore);
		} finally {
			env.cleanup();
		}
	}, 60_000);
});
