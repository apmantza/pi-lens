// flake-shape: real-process-spawn — the subject is git's own `check-attr` answer for a real repository and the real dispatcher and project-scan runners over it; a stub encodes the wrong premise.
/**
 * #6647: a file whose `.gitattributes` (or `.git/info/attributes`) marks
 * `linguist-generated` as `set`/`true` counts as generated through the one
 * generated-artifacts seam, while secret scanning still covers it.
 */
import * as fs from "node:fs";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	createDispatchContext,
	dispatchForFile,
	isSecretScanRunner,
	RunnerRegistry,
} from "../../clients/dispatch/dispatcher.js";
import {
	observeRunnerLatency,
	resetObservedRunnerLatency,
} from "../../clients/dispatch/collect-later-tier.js";
import {
	drainPendingRunnerFindings,
	resetPendingRunnerFindings,
} from "../../clients/dispatch/pending-runner-findings.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import { buildCodebaseModel } from "../../clients/codebase-model.js";
import type { FunctionCallGraph } from "../../clients/call-graph.js";
import { runProviders } from "../../clients/dispatch/fact-runner.js";
import "../../clients/dispatch/integration.js";
import { registerDefaultRunners } from "../../clients/dispatch/runners/index.js";
import {
	_resetGeneratedArtifactCaches,
	classifyGeneratedOrArtifactDetailed,
	isGeneratedOrArtifact,
} from "../../clients/generated-artifacts.js";
import {
	capturePreEditLinterFindings,
	resetDispatchBaselines,
} from "../../clients/dispatch/integration.js";
import { GitleaksClient } from "../../clients/gitleaks-client.js";
import * as latencyLogger from "../../clients/latency-logger.js";
import { OpengrepClient } from "../../clients/opengrep-client.js";
import { resetProjectLensConfigCache } from "../../clients/project-lens-config.js";
import { scanProjectDiagnostics } from "../../clients/project-diagnostics/scanner.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { TrivyClient } from "../../clients/trivy-client.js";
import * as safeSpawnModule from "../../clients/safe-spawn.js";
import {
	collectSourceFilesWithBudget,
	collectSourceFilesWithBudgetAsync,
	filterSourceFiles,
} from "../../clients/source-filter.js";
import {
	detectFileRole,
	detectFileRolesBatch,
} from "../../clients/file-role.js";
import {
	probeGitAttribute,
	resolvePendingGitAttributes,
} from "../../clients/git-check-attr.js";
import {
	buildOrUpdateGraph,
	captureReviewGraphStructuralIr,
	clearReviewGraphWorkspaceCache,
} from "../../clients/review-graph/builder.js";
import { gateStagedDelta } from "../../clients/staged-delta.js";
import { createMockRunner } from "../mocks/runner-factory.js";
import { execFileSync } from "../support/git-fixture-env.js";
import { removeTempDirSync, setupTestEnvironment } from "./test-utils.js";

function git(args: string[], cwd: string): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: "pipe",
	});
}

function initRepo(cwd: string): void {
	git(["init", "-q"], cwd);
	git(["config", "user.email", "test@example.com"], cwd);
	git(["config", "user.name", "Test"], cwd);
}

let env: ReturnType<typeof setupTestEnvironment>;
let root: string;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-gitattr-");
	root = env.tmpDir;
	resetDegradationLedger();
	resetDispatchBaselines();
	_resetGeneratedArtifactCaches();
	setProjectTrustState("trusted");
});

afterEach(() => {
	vi.restoreAllMocks();
	resetProjectTrust();
	resetDispatchBaselines();
	resetObservedRunnerLatency();
	resetPendingRunnerFindings();
	resetDegradationLedger();
	_resetGeneratedArtifactCaches();
	removeTempDirSync(root);
});

describe("git linguist-generated attribute classification", () => {
	it("treats set/true as generated with attribute evidence, while false/unset override weak names and a lockfile stays a lockfile", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			[
				"*.marked.ts linguist-generated",
				"literal.ts linguist-generated=true",
				"denied.gen.ts linguist-generated=false",
				"unset.gen.ts -linguist-generated",
				"keep-lock/package-lock.json linguist-generated=false",
				"",
			].join("\n"),
		);
		fs.mkdirSync(path.join(root, "nested"), { recursive: true });
		fs.writeFileSync(
			path.join(root, "nested", ".gitattributes"),
			"*.ts linguist-generated\n",
		);
		for (const file of [
			"plain.ts",
			"x.marked.ts",
			"literal.ts",
			"denied.gen.ts",
			"unset.gen.ts",
			"nested/a.ts",
		])
			fs.writeFileSync(path.join(root, file), "export const x = 1;\n");
		fs.mkdirSync(path.join(root, "keep-lock"), { recursive: true });
		fs.writeFileSync(path.join(root, "keep-lock", "package-lock.json"), "{}\n");

		expect(
			classifyGeneratedOrArtifactDetailed(path.join(root, "x.marked.ts"), {
				content: "export const x = 1;\n",
			}),
		).toMatchObject({ verdict: "generated", evidence: "attribute" });
		expect(
			classifyGeneratedOrArtifactDetailed(path.join(root, "literal.ts"), {
				content: "export const x = 1;\n",
			}),
		).toMatchObject({ verdict: "generated", evidence: "attribute" });
		expect(
			classifyGeneratedOrArtifactDetailed(path.join(root, "nested", "a.ts"), {
				content: "export const x = 1;\n",
			}),
		).toMatchObject({ verdict: "generated", evidence: "attribute" });
		expect(
			isGeneratedOrArtifact(path.join(root, "plain.ts"), {
				content: "export const x = 1;\n",
			}),
		).toBe(false);
		expect(
			isGeneratedOrArtifact(path.join(root, "denied.gen.ts"), {
				content: "export const x = 1;\n",
			}),
		).toBe(false);
		expect(isGeneratedOrArtifact(path.join(root, "denied.gen.ts"))).toBe(false);
		expect(
			isGeneratedOrArtifact(path.join(root, "unset.gen.ts"), {
				content: "export const x = 1;\n",
			}),
		).toBe(false);
		expect(isGeneratedOrArtifact(path.join(root, "unset.gen.ts"))).toBe(false);
		expect(isGeneratedOrArtifact(path.join(root, "other.gen.ts"))).toBe(true);
		expect(
			classifyGeneratedOrArtifactDetailed(
				path.join(root, "keep-lock", "package-lock.json"),
				{ content: "{}" },
			),
		).toMatchObject({ verdict: "generated", evidence: "strong" });
	});

	it("uses the nearest repository's attributes for a nested repository", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.marked.ts linguist-generated\n",
		);
		const nested = path.join(root, "nested-repo");
		fs.mkdirSync(nested);
		initRepo(nested);
		fs.writeFileSync(
			path.join(nested, ".gitattributes"),
			"inner.ts linguist-generated\n",
		);
		const outerMarked = path.join(root, "outer.marked.ts");
		const innerMarked = path.join(nested, "inner.ts");
		const outerRuleInside = path.join(nested, "outer.marked.ts");
		for (const file of [outerMarked, innerMarked, outerRuleInside])
			fs.writeFileSync(file, "export {};\n");
		expect(isGeneratedOrArtifact(outerMarked)).toBe(true);
		expect(isGeneratedOrArtifact(innerMarked)).toBe(true);
		expect(isGeneratedOrArtifact(outerRuleInside)).toBe(false);
	});

	it("reads info/attributes from a linked worktree's common git folder", () => {
		const repo = path.join(root, "repo");
		const worktree = path.join(root, "linked");
		fs.mkdirSync(repo);
		initRepo(repo);
		git(["commit", "-q", "--allow-empty", "-m", "init"], repo);
		git(["worktree", "add", "-q", "-b", "linked-branch", worktree], repo);
		fs.writeFileSync(
			path.join(repo, ".git", "info", "attributes"),
			"linked.ts linguist-generated\n",
		);
		const file = path.join(worktree, "linked.ts");
		fs.writeFileSync(file, "export {};\n");
		expect(isGeneratedOrArtifact(file)).toBe(true);
	});

	it("reads a nested ancestor .gitattributes even when the root has no attribute line", () => {
		initRepo(root);
		fs.writeFileSync(path.join(root, ".gitattributes"), "*.txt text\n");
		const nested = path.join(root, "nested");
		fs.mkdirSync(nested);
		fs.writeFileSync(
			path.join(nested, ".gitattributes"),
			"*.ts linguist-generated\n",
		);
		const file = path.join(nested, "a.ts");
		fs.writeFileSync(file, "export {};\n");
		expect(isGeneratedOrArtifact(file)).toBe(true);
	});

	it("reads .git/info/attributes too", () => {
		initRepo(root);
		const infoDir = path.join(root, ".git", "info");
		fs.mkdirSync(infoDir, { recursive: true });
		fs.writeFileSync(
			path.join(infoDir, "attributes"),
			"info-marked.ts linguist-generated\n",
		);
		const file = path.join(root, "info-marked.ts");
		fs.writeFileSync(file, "export const x = 1;\n");
		expect(isGeneratedOrArtifact(file)).toBe(true);
	});

	it("reads only applicable attribute files, caches by stamp, and ignores git index changes", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.marked.ts linguist-generated\n",
		);
		fs.writeFileSync(path.join(root, "one.marked.ts"), "export {};\n");
		fs.writeFileSync(path.join(root, "changed.ts"), "export {};\n");
		fs.writeFileSync(path.join(root, "plain.ts"), "export {};\n");
		const original = safeSpawnModule.safeSpawn;
		const calls: string[][] = [];
		vi.spyOn(safeSpawnModule, "safeSpawn").mockImplementation(
			(command, args, options) => {
				calls.push([command, ...args]);
				return original(command, args, options);
			},
		);
		expect(isGeneratedOrArtifact(path.join(root, "one.marked.ts"))).toBe(true);
		expect(calls.filter((a) => a.includes("check-attr"))).toHaveLength(1);
		expect(calls.every((a) => a.includes("check-attr"))).toBe(true);
		expect(isGeneratedOrArtifact(path.join(root, "one.marked.ts"))).toBe(true);
		expect(calls).toHaveLength(1);

		git(["add", "one.marked.ts"], root);
		expect(isGeneratedOrArtifact(path.join(root, "one.marked.ts"))).toBe(true);
		expect(calls).toHaveLength(1);

		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.marked.ts linguist-generated\nchanged.ts linguist-generated\n",
		);
		expect(isGeneratedOrArtifact(path.join(root, "changed.ts"))).toBe(true);
		expect(calls.filter((a) => a.includes("check-attr"))).toHaveLength(2);

		const nested = path.join(root, "sub");
		fs.mkdirSync(nested);
		fs.writeFileSync(
			path.join(nested, ".gitattributes"),
			"*.ts linguist-generated\n",
		);
		const freshFile = path.join(nested, "fresh.ts");
		fs.writeFileSync(freshFile, "export {};\n");
		expect(isGeneratedOrArtifact(freshFile)).toBe(true);
		expect(calls.filter((a) => a.includes("check-attr"))).toHaveLength(3);

		const infoDir = path.join(root, ".git", "info");
		fs.mkdirSync(infoDir, { recursive: true });
		fs.writeFileSync(
			path.join(infoDir, "attributes"),
			"plain.ts linguist-generated\n",
		);
		expect(isGeneratedOrArtifact(path.join(root, "plain.ts"))).toBe(true);
		expect(calls.filter((a) => a.includes("check-attr"))).toHaveLength(4);
	});

	it("does not watch a sibling directory's .gitattributes when the queried file cannot see it (CR5)", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.marked.ts linguist-generated\n",
		);
		const rootFile = path.join(root, "one.marked.ts");
		fs.writeFileSync(rootFile, "export {};\n");
		const sub = path.join(root, "sub");
		fs.mkdirSync(sub);
		fs.writeFileSync(
			path.join(sub, ".gitattributes"),
			"*.txt linguist-generated\n",
		);
		const calls: string[][] = [];
		const original = safeSpawnModule.safeSpawn;
		vi.spyOn(safeSpawnModule, "safeSpawn").mockImplementation(
			(command, args, options) => {
				calls.push([command, ...args]);
				return original(command, args, options);
			},
		);
		expect(isGeneratedOrArtifact(rootFile)).toBe(true);
		expect(calls.filter((a) => a.includes("check-attr"))).toHaveLength(1);
		fs.writeFileSync(
			path.join(sub, ".gitattributes"),
			"*.txt linguist-generated\n*.md linguist-generated\n",
		);
		expect(isGeneratedOrArtifact(rootFile)).toBe(true);
		expect(calls.filter((a) => a.includes("check-attr"))).toHaveLength(1);
	});

	it("queries a gitignored file once per path and never lists the repository (F3)", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.marked.ts linguist-generated\n",
		);
		fs.writeFileSync(path.join(root, ".gitignore"), "ignored/\n");
		const ignored = path.join(root, "ignored");
		fs.mkdirSync(ignored);
		const first = path.join(ignored, "a.ts");
		const second = path.join(ignored, "b.ts");
		fs.writeFileSync(first, "export {};\n");
		fs.writeFileSync(second, "export {};\n");
		const calls: string[][] = [];
		const original = safeSpawnModule.safeSpawn;
		vi.spyOn(safeSpawnModule, "safeSpawn").mockImplementation(
			(command, args, options) => {
				calls.push([command, ...args]);
				return original(command, args, options);
			},
		);
		expect(isGeneratedOrArtifact(first)).toBe(false);
		expect(isGeneratedOrArtifact(first)).toBe(false);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.includes("check-attr")).toBe(true);
		expect(calls[0]?.join(" ")).not.toMatch(/ls-files|rev-parse/);
		expect(isGeneratedOrArtifact(second)).toBe(false);
		expect(calls).toHaveLength(2);
		expect(isGeneratedOrArtifact(first)).toBe(false);
		expect(calls).toHaveLength(2);
	});

	// lane: Unit tests (ubuntu)
	it.skipIf(process.platform === "win32")(
		"asks git for a symlinked file's repository path, not its target (F11)",
		() => {
			initRepo(root);
			fs.writeFileSync(
				path.join(root, ".gitattributes"),
				"link.ts linguist-generated\n",
			);
			const target = path.join(root, "real.ts");
			const link = path.join(root, "link.ts");
			fs.writeFileSync(target, "export {};\n");
			fs.symlinkSync(target, link, "file");
			expect(isGeneratedOrArtifact(link)).toBe(true);
			expect(isGeneratedOrArtifact(target)).toBe(false);
		},
	);

	it("does not read a sparse checkout attribute that exists only in the index (accepted)", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"sparse.ts linguist-generated\n",
		);
		const file = path.join(root, "sparse.ts");
		fs.writeFileSync(file, "export {};\n");
		git(["add", ".gitattributes", "sparse.ts"], root);
		fs.rmSync(path.join(root, ".gitattributes"));
		expect(isGeneratedOrArtifact(file)).toBe(false);
	});

	it("keeps master's walk parity and bounded visits for both collectors and prioritize modes", async () => {
		fs.rmSync(path.join(root, ".git"), { recursive: true, force: true });
		const names = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
		for (const name of names)
			fs.writeFileSync(path.join(root, name), "export {};\n");
		let expected: string[] | undefined;
		for (const prioritizeCodeKinds of [false, true]) {
			const sync = collectSourceFilesWithBudget(root, {
				maxFiles: 3,
				prioritizeCodeKinds,
			});
			expected ??= sync.files;
			expect(sync.files).toEqual(expected);
			expect(sync.files).toHaveLength(3);
			expect(sync.entriesVisited).toBe(3);
			const asyncResult = await collectSourceFilesWithBudgetAsync(root, {
				maxFiles: 3,
				prioritizeCodeKinds,
			});
			expect(asyncResult.files).toEqual(expected);
			expect(asyncResult.entriesVisited).toBe(3);
		}

		const attrRoot = path.join(root, "attr");
		fs.mkdirSync(attrRoot);
		initRepo(attrRoot);
		fs.writeFileSync(
			path.join(attrRoot, ".gitattributes"),
			"g*.ts linguist-generated\n",
		);
		for (const name of ["g1.ts", "g2.ts", "p1.ts", "p2.ts"])
			fs.writeFileSync(path.join(attrRoot, name), "export {};\n");
		_resetGeneratedArtifactCaches();
		for (const prioritizeCodeKinds of [false, true]) {
			for (const collect of [
				() =>
					collectSourceFilesWithBudget(attrRoot, {
						maxFiles: 4,
						prioritizeCodeKinds,
					}),
				() =>
					collectSourceFilesWithBudgetAsync(attrRoot, {
						maxFiles: 4,
						prioritizeCodeKinds,
					}),
			]) {
				const result = await collect();
				expect(result.files).toEqual(
					[1, 2].map((i) => path.join(attrRoot, `p${i}.ts`)),
				);
				expect(result.attributeGeneratedFiles).toEqual(
					[1, 2].map((i) => path.join(attrRoot, `g${i}.ts`)),
				);
				expect(result.entriesVisited).toBeLessThanOrEqual(4 + 256);
			}
		}
	});

	it("keeps walk order when an earlier pending file and a later direct file both survive", async () => {
		initRepo(root);
		const marked = path.join(root, "a-marked");
		const plain = path.join(root, "z-plain");
		fs.mkdirSync(marked);
		fs.mkdirSync(plain);
		fs.writeFileSync(
			path.join(marked, ".gitattributes"),
			"other.ts linguist-generated\n",
		);
		fs.writeFileSync(path.join(marked, "a.ts"), "export {};\n");
		fs.writeFileSync(path.join(plain, "b.ts"), "export {};\n");
		const result = await collectSourceFilesWithBudgetAsync(root, {
			maxFiles: 2,
		});
		expect(result.files).toEqual([
			path.join(marked, "a.ts"),
			path.join(plain, "b.ts"),
		]);
	});

	it("reads a root .gitattributes for a file in a nested directory", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"sub/nested.ts linguist-generated\n",
		);
		fs.mkdirSync(path.join(root, "sub"));
		const file = path.join(root, "sub", "nested.ts");
		fs.writeFileSync(file, "export {};\n");
		expect(isGeneratedOrArtifact(file)).toBe(true);
	});

	it("reads linked worktree info/attributes when the Windows path error is ENOENT", () => {
		const repo = path.join(root, "repo");
		const worktree = path.join(root, "linked");
		fs.mkdirSync(repo);
		initRepo(repo);
		git(["commit", "-q", "--allow-empty", "-m", "init"], repo);
		git(["worktree", "add", "-q", "-b", "linked-enoent", worktree], repo);
		fs.writeFileSync(
			path.join(repo, ".git", "info", "attributes"),
			"linked.ts linguist-generated\n",
		);
		const file = path.join(worktree, "linked.ts");
		fs.writeFileSync(file, "export {};\n");
		const infoPath = path.join(worktree, ".git", "info", "attributes");
		const original = nodeFs.statSync;
		const spy = vi
			.spyOn(nodeFs, "statSync")
			.mockImplementation((target, options) => {
				if (String(target) === infoPath)
					throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
				return original(target, options);
			});
		try {
			syncBuiltinESMExports();
			expect(isGeneratedOrArtifact(file)).toBe(true);
		} finally {
			spy.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it("batches at least 32 paths for 200 generated files at maxFiles=1", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.ts linguist-generated\n",
		);
		for (let i = 0; i < 200; i++)
			fs.writeFileSync(path.join(root, `g${i}.ts`), "export {};\n");
		const calls: string[][] = [];
		const original = safeSpawnModule.safeSpawn;
		vi.spyOn(safeSpawnModule, "safeSpawn").mockImplementation(
			(command, args, options) => {
				calls.push([command, ...args]);
				return original(command, args, options);
			},
		);
		const result = collectSourceFilesWithBudget(root, { maxFiles: 1 });
		expect(
			calls.filter((a) => a.includes("check-attr")).length,
		).toBeLessThanOrEqual(8);
		expect(result.files).toEqual([]);
		expect(result.attributeGeneratedFiles).toHaveLength(1);
	});

	it("word-index prioritizeCodeKinds walk over 30 non-code files does not spawn per file", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"ghost.ts linguist-generated\n",
		);
		const mdFiles: string[] = [];
		for (let i = 0; i < 30; i++) {
			const name = `doc${i}.md`;
			fs.writeFileSync(path.join(root, name), `# doc ${i}\n`);
			mdFiles.push(path.join(root, name));
		}
		const calls: string[][] = [];
		const original = safeSpawnModule.safeSpawn;
		vi.spyOn(safeSpawnModule, "safeSpawn").mockImplementation(
			(command, args, options) => {
				calls.push([command, ...args]);
				return original(command, args, options);
			},
		);
		const result = collectSourceFilesWithBudget(root, {
			maxFiles: 5,
			prioritizeCodeKinds: true,
		});
		expect(
			calls.filter((a) => a.includes("check-attr")).length,
		).toBeLessThanOrEqual(2);
		expect(result.files).toHaveLength(5);
		expect(result.files.every((file) => mdFiles.includes(file))).toBe(true);
	});

	it("bounds entries visited when pending files can fill maxFiles and cuts in walk order", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"ghost.ts linguist-generated\n",
		);
		for (let i = 0; i < 200; i++)
			fs.writeFileSync(
				path.join(root, `b${String(i).padStart(3, "0")}.ts`),
				"export {};\n",
			);
		const all = collectSourceFilesWithBudget(root, { maxFiles: 1000 });
		_resetGeneratedArtifactCaches();
		const capped = collectSourceFilesWithBudget(root, { maxFiles: 10 });
		expect(capped.files).toEqual(all.files.slice(0, 10));
		expect(capped.entriesVisited).toBeLessThanOrEqual(32 + 4);
	});

	it("memoizes a folder's attribute answer for one walk and drops it after", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.ts linguist-generated\n",
		);
		for (let i = 0; i < 20; i++)
			fs.writeFileSync(path.join(root, `f${i}.ts`), "export {};\n");
		const attributePath = path.join(root, ".gitattributes");
		const original = nodeFs.statSync;
		let stats = 0;
		const spy = vi
			.spyOn(nodeFs, "statSync")
			.mockImplementation((file, options) => {
				if (String(file) === attributePath) stats += 1;
				return original(file, options);
			});
		try {
			syncBuiltinESMExports();
			await collectSourceFilesWithBudgetAsync(root, { maxFiles: 50 });
			const firstWalk = stats;
			expect(firstWalk).toBeGreaterThan(0);
			expect(firstWalk).toBeLessThanOrEqual(4);
			stats = 0;
			await collectSourceFilesWithBudgetAsync(root, { maxFiles: 50 });
			expect(stats).toBeGreaterThan(0);
			expect(stats).toBeLessThanOrEqual(4);
		} finally {
			spy.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it("flushes pending paths at 256 files and at the end of the walk", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.ts linguist-generated\n",
		);
		for (let i = 0; i < 257; i++)
			fs.writeFileSync(path.join(root, `b${i}.ts`), "export {};\n");
		const calls: string[][] = [];
		const original = safeSpawnModule.safeSpawn;
		vi.spyOn(safeSpawnModule, "safeSpawn").mockImplementation(
			(command, args, options) => {
				calls.push([command, ...args]);
				return original(command, args, options);
			},
		);
		for (const collect of [
			() => collectSourceFilesWithBudget(root, { maxFiles: 1000 }),
			() => collectSourceFilesWithBudgetAsync(root, { maxFiles: 1000 }),
		]) {
			_resetGeneratedArtifactCaches();
			calls.length = 0;
			const result = await collect();
			expect(result.attributeGeneratedFiles).toHaveLength(257);
			expect(calls.filter((a) => a.includes("check-attr"))).toHaveLength(2);
		}
	});

	it("prefilters applicable attribute text: no linguist-generated line starts no git", () => {
		initRepo(root);
		fs.writeFileSync(path.join(root, ".gitattributes"), "*.txt text\n");
		const nested = path.join(root, "nested");
		fs.mkdirSync(nested);
		fs.writeFileSync(path.join(nested, ".gitattributes"), "*.md text\n");
		const file = path.join(nested, "plain.ts");
		fs.writeFileSync(file, "export {};\n");
		const spawn = vi.spyOn(safeSpawnModule, "safeSpawn");
		expect(isGeneratedOrArtifact(file)).toBe(false);
		expect(isGeneratedOrArtifact(file)).toBe(false);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("invalidates a cached answer when an applicable attribute file changes", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"a.ts linguist-generated\n",
		);
		const a = path.join(root, "a.ts");
		const b = path.join(root, "b.ts");
		fs.writeFileSync(a, "export {};\n");
		fs.writeFileSync(b, "export {};\n");
		const calls: string[][] = [];
		const original = safeSpawnModule.safeSpawn;
		vi.spyOn(safeSpawnModule, "safeSpawn").mockImplementation(
			(command, args, options) => {
				calls.push([command, ...args]);
				return original(command, args, options);
			},
		);
		expect(isGeneratedOrArtifact(b)).toBe(false);
		expect(calls.filter((a) => a.includes("check-attr"))).toHaveLength(1);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"a.ts linguist-generated\nb.ts linguist-generated\n",
		);
		expect(isGeneratedOrArtifact(b)).toBe(true);
		expect(calls.filter((a) => a.includes("check-attr"))).toHaveLength(2);
	});

	it("treats a git success with no row as a failure with one bounded record", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"marked.ts linguist-generated\n",
		);
		const file = path.join(root, "marked.ts");
		fs.writeFileSync(file, "export {};\n");
		vi.spyOn(safeSpawnModule, "safeSpawn").mockReturnValue({
			stdout: "",
			stderr: "",
			status: 0,
		});
		expect(isGeneratedOrArtifact(file)).toBe(false);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "git-attributes-unavailable",
			)?.count,
		).toBe(1);
	});

	it("lets the global core.attributesFile decide only when repository files ask for git (F8)", () => {
		initRepo(root);
		const globalAttributes = path.join(root, "global-attributes");
		fs.writeFileSync(globalAttributes, "global-only.ts linguist-generated\n");
		git(["config", "core.attributesFile", globalAttributes], root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"repo-marked.ts linguist-generated\n",
		);
		const repoMarked = path.join(root, "repo-marked.ts");
		const globalOnly = path.join(root, "global-only.ts");
		fs.writeFileSync(repoMarked, "export {};\n");
		fs.writeFileSync(globalOnly, "export {};\n");
		expect(isGeneratedOrArtifact(repoMarked)).toBe(true);
		// Repository attribute text makes the pre-filter ask git; git then reads
		// the user's global file at its lowest priority for the open path.
		expect(isGeneratedOrArtifact(globalOnly)).toBe(true);
		fs.writeFileSync(path.join(root, ".gitattributes"), "*.txt text\n");
		_resetGeneratedArtifactCaches();
		const spawn = vi.spyOn(safeSpawnModule, "safeSpawn");
		expect(isGeneratedOrArtifact(globalOnly)).toBe(false);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("an unreadable applicable attribute asks git and falls back with one bounded record", () => {
		initRepo(root);
		fs.mkdirSync(path.join(root, ".gitattributes"));
		const file = path.join(root, "marked.ts");
		fs.writeFileSync(file, "export {};\n");
		vi.spyOn(safeSpawnModule, "safeSpawn").mockReturnValue({
			stdout: "",
			stderr: "fatal: simulated failure",
			status: 128,
		});
		expect(isGeneratedOrArtifact(file)).toBe(false);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "git-attributes-unavailable",
			)?.count,
		).toBe(1);
	});

	it("does not permanently cache a missing repository before git init (CR3)", () => {
		const file = path.join(root, "before.ts");
		fs.writeFileSync(file, "export {};\n");
		expect(isGeneratedOrArtifact(file)).toBe(false);
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"before.ts linguist-generated\n",
		);
		expect(isGeneratedOrArtifact(file)).toBe(true);
	});

	it("retries a failed git read after a growing pause instead of caching no forever (F4)", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"marked.ts linguist-generated\n",
		);
		const marked = path.join(root, "marked.ts");
		fs.writeFileSync(marked, "export {};\n");
		const original = safeSpawnModule.safeSpawn;
		let now = 100_000;
		const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
		let calls = 0;
		let fail = true;
		vi.spyOn(safeSpawnModule, "safeSpawn").mockImplementation(
			(command, args, options) => {
				calls += 1;
				if (fail)
					return { status: 128, stdout: "", stderr: "fatal: transient" };
				return original(command, args, options);
			},
		);
		try {
			expect(isGeneratedOrArtifact(marked)).toBe(false);
			expect(calls).toBe(1);
			expect(
				getDegradationSummary().find(
					(group) => group.kind === "git-attributes-unavailable",
				)?.count,
			).toBe(1);
			now += 999;
			expect(isGeneratedOrArtifact(marked)).toBe(false);
			expect(calls).toBe(1);
			now += 1;
			expect(isGeneratedOrArtifact(marked)).toBe(false);
			expect(calls).toBe(2);
			now += 1999;
			expect(isGeneratedOrArtifact(marked)).toBe(false);
			expect(calls).toBe(2);
			now += 1;
			fail = false;
			expect(isGeneratedOrArtifact(marked)).toBe(true);
			expect(calls).toBe(3);
		} finally {
			nowSpy.mockRestore();
		}
	});

	it("does not treat a HEAD-only .git marker as a usable git repository", () => {
		fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"marked.ts linguist-generated\n",
		);
		const file = path.join(root, "marked.ts");
		fs.writeFileSync(file, "export const x = 1;\n");
		const spawn = vi.spyOn(safeSpawnModule, "safeSpawn");
		expect(isGeneratedOrArtifact(file)).toBe(false);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("uses one maxFiles budget for ordinary then attribute-generated secret files and marks secret truncation", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.ts linguist-generated\n",
		);
		for (let i = 0; i < 4; i++)
			fs.writeFileSync(path.join(root, `file${i}.ts`), "export {};\n");
		const sync = collectSourceFilesWithBudget(root, { maxFiles: 2 });
		expect(sync.files).toEqual([]);
		expect(sync.attributeGeneratedFiles).toHaveLength(2);
		expect(sync.attributeGeneratedFilesTruncated).toBe(true);
		const asyncResult = await collectSourceFilesWithBudgetAsync(root, {
			maxFiles: 2,
		});
		expect(asyncResult.files).toEqual([]);
		expect(asyncResult.attributeGeneratedFiles).toHaveLength(2);
		expect(asyncResult.attributeGeneratedFilesTruncated).toBe(true);

		const mixed = path.join(root, "mixed");
		fs.mkdirSync(mixed);
		initRepo(mixed);
		_resetGeneratedArtifactCaches();
		fs.writeFileSync(
			path.join(mixed, ".gitattributes"),
			"secret-a.ts linguist-generated\nsecret-b.ts linguist-generated\n",
		);
		for (const name of ["ordinary.ts", "secret-a.ts", "secret-b.ts"])
			fs.writeFileSync(path.join(mixed, name), "export {};\n");
		for (const capped of [
			collectSourceFilesWithBudget(mixed, { maxFiles: 2 }),
			await collectSourceFilesWithBudgetAsync(mixed, { maxFiles: 2 }),
		]) {
			expect(capped.files).toEqual([path.join(mixed, "ordinary.ts")]);
			expect(capped.attributeGeneratedFiles).toEqual([
				path.join(mixed, "secret-a.ts"),
			]);
			expect(capped.attributeGeneratedFilesTruncated).toBe(true);
		}
	});

	it("caps ordinary pending files at maxFiles when an attribute line makes them wait", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"ghost.ts linguist-generated\n",
		);
		for (const name of ["p1.ts", "p2.ts", "p3.ts"])
			fs.writeFileSync(path.join(root, name), "export {};\n");
		for (const collect of [
			() => collectSourceFilesWithBudget(root, { maxFiles: 2 }),
			() => collectSourceFilesWithBudgetAsync(root, { maxFiles: 2 }),
		]) {
			const result = await collect();
			expect(result.files).toEqual([
				path.join(root, "p1.ts"),
				path.join(root, "p2.ts"),
			]);
		}
	});

	it("a project scan with secret files left out by maxFiles reports incomplete", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.ts linguist-generated\n",
		);
		for (let i = 0; i < 4; i++)
			fs.writeFileSync(path.join(root, `file${i}.ts`), "export {};\n");
		const snapshot = await scanProjectDiagnostics({
			cwd: root,
			tier: "cheap",
			maxFiles: 2,
		});
		expect(snapshot.scanTruncated).toBe(true);
	});

	it("a project scan batches all attribute candidate paths into one git check-attr call", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.ts linguist-generated\n",
		);
		for (let i = 0; i < 12; i++)
			fs.writeFileSync(path.join(root, `batch${i}.ts`), "export {};\n");
		const original = safeSpawnModule.safeSpawn;
		const calls: string[][] = [];
		vi.spyOn(safeSpawnModule, "safeSpawn").mockImplementation(
			(command, args, options) => {
				calls.push([command, ...args]);
				return original(command, args, options);
			},
		);
		const result = await collectSourceFilesWithBudgetAsync(root, {
			maxFiles: 50,
		});
		expect(result.attributeGeneratedFiles).toHaveLength(12);
		expect(calls.filter((a) => a.includes("check-attr"))).toHaveLength(1);
		const first = calls.find((a) => a.includes("check-attr"));
		expect(first?.join("\0")).toContain("--stdin");
	});

	it("falls back to existing rules and records one bounded degradation when there is no repository, git fails, or git times out", () => {
		const file = path.join(root, "gen.ts");
		fs.writeFileSync(file, "export const x = 1;\n");
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"gen.ts linguist-generated\n",
		);
		const latency = vi.spyOn(latencyLogger, "logLatency");
		for (let i = 0; i < 3; i++)
			expect(
				classifyGeneratedOrArtifactDetailed(file, { readContentHeader: true })
					.verdict,
			).toBe("override");
		expect(
			latency.mock.calls.filter(
				([entry]) => entry.phase === "git_attributes_unavailable",
			),
		).toHaveLength(1);
		expect(
			getDegradationSummary().some(
				(group) => group.kind === "git-attributes-unavailable",
			),
		).toBe(false);

		resetDegradationLedger();
		_resetGeneratedArtifactCaches();
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"marked.ts linguist-generated\n",
		);
		const marked = path.join(root, "marked.ts");
		fs.writeFileSync(marked, "export const x = 1;\n");
		vi.spyOn(safeSpawnModule, "safeSpawn").mockReturnValue({
			stdout: "",
			stderr: "fatal: simulated failure",
			status: 128,
		});
		expect(
			isGeneratedOrArtifact(marked, { content: "export const x = 1;\n" }),
		).toBe(false);
		expect(isGeneratedOrArtifact(marked)).toBe(false);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "git-attributes-unavailable",
			)?.count,
		).toBe(1);

		vi.restoreAllMocks();
		resetDegradationLedger();
		_resetGeneratedArtifactCaches();
		vi.spyOn(safeSpawnModule, "safeSpawn").mockReturnValue({
			stdout: "",
			stderr: "",
			status: null,
			error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
		} as never);
		expect(isGeneratedOrArtifact(marked)).toBe(false);
		expect(isGeneratedOrArtifact(marked)).toBe(false);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "git-attributes-unavailable",
			)?.count,
		).toBe(1);
	});

	it(
		"keeps every answer for 8,200 generated files beyond the shared answer cache",
		{ timeout: 15_000 },
		() => {
			initRepo(root);
			fs.writeFileSync(
				path.join(root, ".gitattributes"),
				"*.ts linguist-generated\n",
			);
			const files = Array.from({ length: 8200 }, (_, index) =>
				path.join(root, `f${index}.ts`),
			);
			const calls: string[][] = [];
			const originalSpawn = safeSpawnModule.safeSpawn;
			vi.spyOn(safeSpawnModule, "safeSpawn").mockImplementation(
				(command, args, options) => {
					calls.push([command, ...args]);
					return originalSpawn(command, args, options);
				},
			);
			_resetGeneratedArtifactCaches();
			expect(
				detectFileRolesBatch(files).every((role) => role === "generated"),
			).toBe(true);
			expect(calls.filter((call) => call.includes("check-attr"))).toHaveLength(
				3,
			);
			_resetGeneratedArtifactCaches();
			expect(filterSourceFiles(files)).toEqual([]);
		},
	);

	it("keeps batch roles identical to single-path roles over a mixed attributed corpus", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.pb.ts linguist-generated\nfoo.gen.ts linguist-generated=false\n",
		);
		const paths = [
			"src/source.ts",
			"src/generated.pb.ts",
			"src/foo.gen.ts",
			"tests/foo.test.ts",
			"dist/bundle.js",
			"src/index.ts",
			"vite.config.ts",
			"db/migrations/0001_init.ts",
		].map((relative) => {
			const file = path.join(root, relative);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "export const x = 1;\n");
			return file;
		});
		_resetGeneratedArtifactCaches();
		try {
			const batch = detectFileRolesBatch(paths);
			_resetGeneratedArtifactCaches();
			const single = paths.map((file) => detectFileRole(file));
			expect(batch).toEqual(single);
			expect(batch).toEqual([
				"source",
				"generated",
				"source",
				"test",
				"generated",
				"init",
				"config",
				"migration",
			]);
		} finally {
			_resetGeneratedArtifactCaches();
		}
	});

	it(
		"keeps every answer for a 300-byte attribute value on one path and a full chunk",
		{ timeout: 15_000 },
		() => {
			initRepo(root);
			const longValue = "v".repeat(300);
			fs.writeFileSync(
				path.join(root, ".gitattributes"),
				`*.ts linguist-generated=${longValue}\n`,
			);
			const tokensFor = (paths: string[]) =>
				paths.map((filePath) => {
					const probe = probeGitAttribute(filePath);
					expect(probe.kind).toBe("pending");
					if (probe.kind !== "pending") throw new Error("no pending probe");
					return probe.token;
				});
			const cases = [
				[path.join(root, "one.ts")],
				Array.from({ length: 4096 }, (_, index) =>
					path.join(root, `f${String(index).padStart(4, "0")}.ts`),
				),
			];
			for (const paths of cases) {
				_resetGeneratedArtifactCaches();
				resetDegradationLedger();
				const tokens = tokensFor(paths);
				const answers = resolvePendingGitAttributes(tokens);
				expect(answers.size).toBe(tokens.length);
				for (const token of tokens) {
					expect(answers.get(token.answerKey)).toBe(longValue);
				}
				const values = [...answers.values()];
				expect(values).toHaveLength(paths.length);
				expect(values.every((value) => value === longValue)).toBe(true);
				expect(
					getDegradationSummary().some(
						(group) => group.kind === "git-attributes-unavailable",
					),
				).toBe(false);
			}
		},
	);

	it(
		"uses the 1 MiB buffer floor for one attribute value longer than the derived tail",
		{ timeout: 15_000 },
		() => {
			initRepo(root);
			const longValue = "v".repeat(1000);
			fs.writeFileSync(
				path.join(root, ".gitattributes"),
				`*.ts linguist-generated=${longValue}\n`,
			);
			const file = path.join(root, "one.ts");
			const probe = probeGitAttribute(file);
			expect(probe.kind).toBe("pending");
			if (probe.kind !== "pending") throw new Error("no pending probe");
			_resetGeneratedArtifactCaches();
			resetDegradationLedger();
			const answers = resolvePendingGitAttributes([probe.token]);
			expect(answers.get(probe.token.answerKey)).toBe(longValue);
			expect(
				getDegradationSummary().some(
					(group) => group.kind === "git-attributes-unavailable",
				),
			).toBe(false);
		},
	);

	it(
		"answers 4,096 paths of about 250 bytes without overflowing spawnSync",
		{ timeout: 15_000 },
		() => {
			initRepo(root);
			fs.writeFileSync(
				path.join(root, ".gitattributes"),
				"*.ts linguist-generated\n",
			);
			const longDir = path.join(root, "a".repeat(120), "b".repeat(120));
			const files = Array.from({ length: 4096 }, (_, index) =>
				path.join(longDir, `f${String(index).padStart(4, "0")}.ts`),
			);
			expect(Buffer.byteLength(path.relative(root, files[0]!), "utf8")).toBe(
				250,
			);
			_resetGeneratedArtifactCaches();
			resetDegradationLedger();
			expect(
				detectFileRolesBatch(files).every((role) => role === "generated"),
			).toBe(true);
			expect(
				getDegradationSummary().some(
					(group) => group.kind === "git-attributes-unavailable",
				),
			).toBe(false);
		},
	);
});

describe("review graph per-file context does not ask git for attribute roles", () => {
	it(
		"counts zero check-attr processes over 2,000 attributed files",
		{ timeout: 30_000 },
		async () => {
			initRepo(root);
			fs.writeFileSync(
				path.join(root, ".gitattributes"),
				"*.pb.ts linguist-generated\n",
			);
			const content = "export const x = 1;\n";
			const files = Array.from({ length: 2000 }, (_, index) => {
				const file = path.join(root, `f${index}.ts`);
				fs.writeFileSync(file, content);
				return file;
			});
			const calls: string[][] = [];
			const original = safeSpawnModule.safeSpawn;
			const spawnSpy = vi
				.spyOn(safeSpawnModule, "safeSpawn")
				.mockImplementation((command, args, options) => {
					if (command === "git" && args[0] === "check-attr") {
						const input =
							(options as { input?: string } | undefined)?.input ?? "";
						const paths = input.split("\0").filter(Boolean);
						calls.push(paths);
						return {
							stdout: paths
								.map((file) => `${file}\0linguist-generated\0unspecified\0`)
								.join(""),
							stderr: "",
							status: 0,
						};
					}
					return original(command, args, options);
				});
			try {
				for (const file of files) {
					const result = await captureReviewGraphStructuralIr(
						file,
						root,
						content,
						new FactStore("review-graph-role-test"),
					);
					expect(result.complete).toBe(true);
				}
				expect(calls).toHaveLength(0);
			} finally {
				spawnSpy.mockRestore();
				clearReviewGraphWorkspaceCache();
				_resetGeneratedArtifactCaches();
			}
		},
	);

	it(
		"applies an attribute edit between two graph builds at once",
		{ timeout: 15_000 },
		async () => {
			initRepo(root);
			const attributes = path.join(root, ".gitattributes");
			fs.writeFileSync(attributes, "a.ts linguist-generated\n");
			fs.writeFileSync(
				path.join(root, "a.ts"),
				"export function a(): number { return 1; }\n",
			);
			fs.writeFileSync(
				path.join(root, "b.ts"),
				"export function b(): number { return 2; }\n",
			);
			const builtFiles = (
				graph: Awaited<ReturnType<typeof buildOrUpdateGraph>>,
			) =>
				[
					...new Set(
						[...graph.nodes.values()]
							.map((node) => node.filePath)
							.filter((file): file is string => Boolean(file))
							.map((file) => path.basename(file)),
					),
				].sort();
			clearReviewGraphWorkspaceCache();
			_resetGeneratedArtifactCaches();
			try {
				const first = await buildOrUpdateGraph(root, [], new FactStore("t1"));
				expect(builtFiles(first)).toEqual(["b.ts"]);
				fs.writeFileSync(attributes, "*.ts text\n");
				const second = await buildOrUpdateGraph(root, [], new FactStore("t2"));
				expect(builtFiles(second)).toEqual(["a.ts", "b.ts"]);
			} finally {
				clearReviewGraphWorkspaceCache();
				_resetGeneratedArtifactCaches();
			}
		},
	);
});

describe("codebase model ranked loop batches attribute roles", () => {
	function makeModelGraph(keys: string[]): FunctionCallGraph {
		const entries = keys.map(
			(key, index) => [key, keys.length - index] as const,
		);
		return {
			inDegree: new Map(entries),
			callers: new Map(),
			callees: new Map(),
			edges: [],
			unresolvedRefs: 0,
			totalRefs: 0,
			builtAt: "",
		};
	}

	it(
		"asks git in small batches over 2,000 attributed files and nothing without an attribute file",
		{ timeout: 20_000 },
		() => {
			initRepo(root);
			const attributes = path.join(root, ".gitattributes");
			fs.writeFileSync(attributes, "*.pb.ts linguist-generated\n");
			const filePaths = Array.from({ length: 2000 }, (_, index) =>
				path.join(root, `f${index}.ts`),
			);
			for (const file of filePaths)
				fs.writeFileSync(file, "export const x = 1;\n");
			const graph = makeModelGraph(
				filePaths.map((file, index) => `${file}:fn${index}`),
			);
			const calls: string[][] = [];
			const original = safeSpawnModule.safeSpawn;
			const spawnSpy = vi
				.spyOn(safeSpawnModule, "safeSpawn")
				.mockImplementation((command, args, options) => {
					if (command === "git" && args[0] === "check-attr") {
						const input =
							(options as { input?: string } | undefined)?.input ?? "";
						const paths = input.split("\0").filter(Boolean);
						calls.push(paths);
						return {
							stdout: paths
								.map((file) => `${file}\0linguist-generated\0unspecified\0`)
								.join(""),
							stderr: "",
							status: 0,
						};
					}
					return original(command, args, options);
				});
			try {
				_resetGeneratedArtifactCaches();
				const model = buildCodebaseModel(graph, root, 10_000_000);
				expect(model.entries).toHaveLength(2000);
				expect(calls.length).toBeGreaterThan(1);
				expect(calls.length).toBeLessThanOrEqual(8);
				for (const batch of calls)
					expect(batch.length).toBeLessThanOrEqual(256);

				fs.writeFileSync(attributes, "*.pb.ts text\n");
				calls.length = 0;
				_resetGeneratedArtifactCaches();
				const withoutAttribute = buildCodebaseModel(graph, root, 10_000_000);
				expect(withoutAttribute.entries).toHaveLength(2000);
				expect(calls).toHaveLength(0);
			} finally {
				spawnSpy.mockRestore();
				_resetGeneratedArtifactCaches();
			}
		},
	);

	it("keeps the same ranked entries over a mixed attributed corpus", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.pb.ts linguist-generated\nfoo.gen.ts linguist-generated=false\n",
		);
		const cases = {
			source: "src/source.ts",
			attributeGenerated: "src/generated.pb.ts",
			attributeDenied: "src/foo.gen.ts",
			test: "tests/foo.test.ts",
			strongGenerated: "dist/bundle.js",
			init: "src/index.ts",
			config: "vite.config.ts",
			migration: "db/migrations/0001_init.ts",
			vendor: "node_modules/pkg/index.ts",
		};
		const keys: string[] = [];
		const expected: string[] = [];
		for (const [name, relative] of Object.entries(cases)) {
			const file = path.join(root, relative);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "export const x = 1;\n");
			keys.push(`${file}:${name}`);
			if (
				!["attributeGenerated", "test", "strongGenerated", "vendor"].includes(
					name,
				)
			) {
				expected.push(name);
			}
		}
		_resetGeneratedArtifactCaches();
		try {
			const model = buildCodebaseModel(makeModelGraph(keys), root, 10_000);
			expect(model.entries.map((entry) => entry.name)).toEqual(expected);
		} finally {
			_resetGeneratedArtifactCaches();
		}
	});

	it("applies an attribute edit between two builds at once", () => {
		initRepo(root);
		const attributes = path.join(root, ".gitattributes");
		fs.writeFileSync(attributes, "a.ts linguist-generated\n");
		const a = path.join(root, "a.ts");
		const b = path.join(root, "b.ts");
		fs.writeFileSync(a, "export const a = 1;\n");
		fs.writeFileSync(b, "export const b = 1;\n");
		const graph = makeModelGraph([`${a}:a`, `${b}:b`]);
		_resetGeneratedArtifactCaches();
		try {
			expect(
				buildCodebaseModel(graph, root, 10_000).entries.map((e) => e.name),
			).toEqual(["b"]);
			fs.writeFileSync(attributes, "b.ts linguist-generated\n");
			expect(
				buildCodebaseModel(graph, root, 10_000).entries.map((e) => e.name),
			).toEqual(["a"]);
			fs.writeFileSync(attributes, "*.ts text\n");
			expect(
				buildCodebaseModel(graph, root, 10_000).entries.map((e) => e.name),
			).toEqual(["a", "b"]);
		} finally {
			_resetGeneratedArtifactCaches();
		}
	});
});

describe("secret scanning still covers attribute-generated files", () => {
	it("dispatch keeps secret findings and filters non-secret findings from a generated file", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"generated.ts linguist-generated\n",
		);
		const generated = path.join(root, "generated.ts");
		fs.writeFileSync(generated, '// password: "hunter2secret"\ndebugger;\n');
		const registry = new RunnerRegistry();
		registerDefaultRunners(registry);
		const ctx = createDispatchContext(
			generated,
			root,
			{ getFlag: (flag) => flag === "no-delta" },
			new FactStore("test"),
			false,
		);
		expect(ctx.fileRole).toBe("generated");
		expect(ctx.generatedEvidence).toBe("attribute");
		await runProviders(ctx);
		const result = await dispatchForFile(
			ctx,
			[
				{
					mode: "all",
					runnerIds: ["fact-rules", "tree-sitter", "ast-grep-napi"],
				},
			],
			registry,
		);
		expect(
			result.diagnostics.some((d) => d.rule === "no-commented-credentials"),
		).toBe(true);
		expect(
			result.diagnostics.some((d) => d.rule === "debugger-statement"),
		).toBe(false);
	});

	it("dispatch does not run a non-secret runner on an attribute-generated file", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"generated.ts linguist-generated\n",
		);
		const generated = path.join(root, "generated.ts");
		fs.writeFileSync(generated, "export const x = 1;\n");
		const registry = new RunnerRegistry();
		let runs = 0;
		registry.register(
			createMockRunner({
				id: "would-report",
				appliesTo: [],
				runResult: {
					status: "succeeded",
					diagnostics: [],
					semantic: "warning",
				},
				when: () => {
					runs += 1;
					return true;
				},
			}),
		);
		const ctx = createDispatchContext(
			generated,
			root,
			{ getFlag: (flag) => flag === "no-delta" },
			new FactStore("test"),
			false,
		);
		const result = await dispatchForFile(
			ctx,
			[{ mode: "all", runnerIds: ["would-report"] }],
			registry,
		);
		expect(runs).toBe(0);
		expect(result.verdict).toMatchObject({
			checked: false,
			reason: "generated file (not analyzed)",
		});
	});

	it("keeps the generated skip reading when the secret pass finds nothing", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"clean.ts linguist-generated\n",
		);
		const clean = path.join(root, "clean.ts");
		fs.writeFileSync(clean, "export const x = 1;\n");
		const registry = new RunnerRegistry();
		registerDefaultRunners(registry);
		const ctx = createDispatchContext(
			clean,
			root,
			{ getFlag: (flag) => flag === "no-delta" },
			new FactStore("test"),
			false,
		);
		await runProviders(ctx);
		const result = await dispatchForFile(
			ctx,
			[{ mode: "all", runnerIds: ["fact-rules"] }],
			registry,
		);
		expect(result.diagnostics).toEqual([]);
		expect(result.verdict).toMatchObject({
			checked: false,
			reason: "generated file (not analyzed)",
		});
	});

	it("admits only secret-capable dispatch runners and leaves lsp out (F2)", () => {
		expect(isSecretScanRunner("tree-sitter")).toBe(true);
		expect(isSecretScanRunner("ast-grep-napi")).toBe(true);
		expect(isSecretScanRunner("fact-rules")).toBe(true);
		expect(isSecretScanRunner("lsp")).toBe(false);
		expect(isSecretScanRunner("eslint")).toBe(false);
	});

	it("dispatch keeps failed, timed-out and missing secret runner state instead of generated skip (F1)", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"generated.ts linguist-generated\n",
		);
		const generated = path.join(root, "generated.ts");
		fs.writeFileSync(generated, "export const x = 1;\n");
		const cases: Array<{
			status: "failed" | "skipped";
			failureKind?: string;
			failureMessage?: string;
			skipReason?: "not-installed";
		}> = [
			{ status: "failed", failureKind: "timeout" },
			{
				status: "failed",
				failureKind: "exception",
				failureMessage: "scanner crashed",
			},
			{ status: "skipped", skipReason: "not-installed" },
		];
		for (const [index, result] of cases.entries()) {
			const registry = new RunnerRegistry();
			registry.register(
				createMockRunner({
					id: "fact-rules",
					appliesTo: ["jsts"],
					runResult: {
						status: result.status,
						diagnostics: [],
						semantic: "warning",
						...(result.failureKind !== undefined && {
							failureKind: result.failureKind,
						}),
						...(result.failureMessage !== undefined && {
							failureMessage: result.failureMessage,
						}),
						...(result.skipReason !== undefined && {
							skipReason: result.skipReason,
						}),
					},
				}),
			);
			const file = path.join(root, `generated-${index}.ts`);
			fs.writeFileSync(file, "export const x = 1;\n");
			fs.writeFileSync(
				path.join(root, ".gitattributes"),
				`${path.basename(file)} linguist-generated\n`,
			);
			_resetGeneratedArtifactCaches();
			const ctx = createDispatchContext(
				file,
				root,
				{ getFlag: (flag) => flag === "no-delta" },
				new FactStore("test"),
				false,
			);
			expect(ctx.generatedEvidence).toBe("attribute");
			const dispatch = await dispatchForFile(
				ctx,
				[{ mode: "all", runnerIds: ["fact-rules"] }],
				registry,
			);
			expect(dispatch.verdict).not.toMatchObject({
				checked: false,
				reason: "generated file (not analyzed)",
			});
			expect(dispatch.inconclusiveSources?.runnerIds).toContain("fact-rules");
			expect(
				dispatch.latencyReport?.runners.find(
					(row) => row.runnerId === "fact-rules",
				)?.status,
			).toBe(result.status);
		}
	});

	it("dispatch never runs the lsp runner on an attribute-generated file (F2)", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"generated.ts linguist-generated\n",
		);
		const generated = path.join(root, "generated.ts");
		fs.writeFileSync(generated, "export const x = 1;\n");
		const registry = new RunnerRegistry();
		let lspRuns = 0;
		let secretRuns = 0;
		registry.register(
			createMockRunner({
				id: "lsp",
				appliesTo: ["jsts"],
				runResult: { status: "succeeded", diagnostics: [], semantic: "none" },
				when: () => {
					lspRuns += 1;
					return true;
				},
			}),
		);
		registry.register(
			createMockRunner({
				id: "fact-rules",
				appliesTo: ["jsts"],
				runResult: { status: "succeeded", diagnostics: [], semantic: "none" },
				when: () => {
					secretRuns += 1;
					return true;
				},
			}),
		);
		const ctx = createDispatchContext(
			generated,
			root,
			{ getFlag: (flag) => flag === "no-delta" },
			new FactStore("test"),
			false,
		);
		const dispatch = await dispatchForFile(
			ctx,
			[{ mode: "all", runnerIds: ["lsp", "fact-rules"] }],
			registry,
		);
		expect(lspRuns).toBe(0);
		expect(secretRuns).toBe(1);
		expect(dispatch.verdict).toMatchObject({
			checked: false,
			reason: "generated file (not analyzed)",
		});
	});

	it("late collect-later results of an attribute-generated file pass the same secret filter (CR2)", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"generated.ts linguist-generated\n",
		);
		const generated = path.join(root, "generated.ts");
		fs.writeFileSync(generated, "export const x = 1;\n");
		observeRunnerLatency({
			projectRoot: root,
			runnerId: "fact-rules",
			durationMs: 999_999,
		});
		const registry = new RunnerRegistry();
		registry.register(
			createMockRunner({
				id: "fact-rules",
				appliesTo: ["jsts"],
				runResult: {
					status: "succeeded",
					semantic: "warning",
					diagnostics: [
						{
							id: "secret-row",
							message: "hardcoded secret hunter2",
							filePath: generated,
							line: 1,
							severity: "error",
							semantic: "warning",
							tool: "fact-rules",
							rule: "hardcoded-secret",
						},
						{
							id: "debugger-row",
							message: "debugger statement",
							filePath: generated,
							line: 1,
							severity: "warning",
							semantic: "warning",
							tool: "fact-rules",
							rule: "debugger-statement",
						},
					],
				},
			}),
		);
		const ctx = createDispatchContext(
			generated,
			root,
			{ getFlag: (flag) => flag === "no-delta" },
			new FactStore("test"),
			false,
		);
		Object.defineProperty(ctx, "writeIndex", { value: 1 });
		const pending = await dispatchForFile(
			ctx,
			[{ mode: "all", runnerIds: ["fact-rules"] }],
			registry,
		);
		expect(pending.inconclusiveSources?.runnerIds).toContain("fact-rules");
		const settled = await drainPendingRunnerFindings(100);
		expect(settled).toHaveLength(1);
		expect(settled[0]?.result?.diagnostics.map((d) => d.rule)).toEqual([
			"hardcoded-secret",
		]);
	});

	it("pre-edit capture skips an attribute-generated file", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"generated.ts linguist-generated\n",
		);
		const generated = path.join(root, "generated.ts");
		fs.writeFileSync(generated, "export const x = 1;\n");
		const outcome = await capturePreEditLinterFindings(
			generated,
			root,
			{ getFlag: () => undefined },
			{ isCurrent: () => true },
		);
		expect(outcome).toMatchObject({ outcome: "skipped", reason: "generated" });
	});

	it("project scan runs secret rules but filters other rules on attribute-generated files", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"generated.ts linguist-generated\ngenerated.py linguist-generated\ngenerated-script.js linguist-generated\nsource.ts linguist-generated=false\n",
		);
		fs.writeFileSync(
			path.join(root, "generated.ts"),
			[
				'// password: "hunter2secret"',
				"// This can be extended in the future",
				"debugger;",
				"",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(root, "generated.py"),
			['password = "hunter2secret"', "eval(cmd)", ""].join("\n"),
		);
		fs.writeFileSync(
			path.join(root, "generated-script.js"),
			[
				"import session from 'express-session';",
				'const config = { secret: "hunter2secret" };',
				"console.log(config.secret);",
				"debugger;",
				"",
			].join("\n"),
		);
		fs.writeFileSync(path.join(root, "source.ts"), "debugger;\n");

		const snapshot = await scanProjectDiagnostics({
			cwd: root,
			tier: "cheap",
		});
		const generatedRows = snapshot.diagnostics.filter(
			(d) => d.filePath === path.join(root, "generated.ts"),
		);
		expect(
			generatedRows.some((d) => d.rule === "no-commented-credentials"),
		).toBe(true);
		expect(generatedRows.some((d) => d.rule === "debugger-statement")).toBe(
			false,
		);
		expect(generatedRows.some((d) => d.rule === "placeholder-comments")).toBe(
			false,
		);
		const pythonRows = snapshot.diagnostics.filter(
			(d) => d.filePath === path.join(root, "generated.py"),
		);
		expect(pythonRows.some((d) => d.rule === "python-hardcoded-secrets")).toBe(
			true,
		);
		expect(pythonRows.some((d) => d.rule === "eval-exec")).toBe(false);
		const jsRows = snapshot.diagnostics.filter(
			(d) => d.filePath === path.join(root, "generated-script.js"),
		);
		expect(
			jsRows.some(
				(d) => d.rule === "express-session-hardcoded-secret-javascript",
			),
		).toBe(true);
		expect(jsRows.some((d) => d.rule === "no-console-except-error-js")).toBe(
			false,
		);
		expect(jsRows.some((d) => d.rule === "debugger-statement")).toBe(false);
		expect(
			snapshot.diagnostics.some(
				(d) =>
					d.filePath === path.join(root, "source.ts") &&
					d.rule === "debugger-statement",
			),
		).toBe(true);
	});

	it("gitleaks, trivy, and opengrep scan findings still report a secret in an attribute-generated file", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"secret.txt linguist-generated\n",
		);
		const secretFile = path.join(root, "secret.txt");
		fs.writeFileSync(
			secretFile,
			'aws_secret_access_key = "AKIAIOSFODNN7EXAMPLE"\n',
		);
		expect(classifyGeneratedOrArtifactDetailed(secretFile)).toMatchObject({
			verdict: "generated",
			evidence: "attribute",
		});
		const originalAsync = safeSpawnModule.safeSpawnAsync;

		vi.spyOn(safeSpawnModule, "safeSpawnAsync").mockImplementation(
			async (command, args, options) => {
				if (command === "gitleaks") {
					const reportPath = args[args.indexOf("--report-path") + 1];
					fs.writeFileSync(
						reportPath,
						JSON.stringify([
							{
								RuleID: "aws-secret-access-key",
								File: secretFile,
								StartLine: 1,
								Description: "AWS secret access key",
							},
						]),
					);
					return { status: 0, stdout: "", stderr: "" };
				}
				if (command === "trivy") {
					const reportPath = args[args.indexOf("--output") + 1];
					fs.writeFileSync(
						reportPath,
						JSON.stringify({
							Results: [
								{
									Target: secretFile,
									Class: "secret",
									Secrets: [
										{
											RuleID: "aws-access-key-id",
											Title: "AWS Access Key ID",
											StartLine: 1,
										},
									],
								},
							],
						}),
					);
					return { status: 0, stdout: "", stderr: "" };
				}
				if (command === "opengrep") {
					const reportPath = args[args.indexOf("--json-output") + 1];
					fs.writeFileSync(
						reportPath,
						JSON.stringify({
							results: [
								{
									check_id: "generic.secrets.security.aws-key",
									path: "secret.txt",
									start: { line: 1, col: 1 },
									end: { line: 1, col: 20 },
									extra: {
										message: "AWS access key hardcoded secret",
										severity: "ERROR",
										metadata: {},
									},
								},
							],
							errors: [],
							paths: { scanned: ["secret.txt"] },
						}),
					);
					return { status: 0, stdout: "", stderr: "" };
				}
				return originalAsync(command, args, options);
			},
		);

		const gitleaks = new GitleaksClient(false);
		vi.spyOn(gitleaks, "ensureAvailable").mockResolvedValue(true);
		const gitleaksResult = await gitleaks.scan(root, {
			requireSignal: false,
		});
		expect(
			gitleaksResult.findings.some(
				(finding) => path.resolve(root, finding.file) === secretFile,
			),
		).toBe(true);

		fs.writeFileSync(
			path.join(root, ".pi-lens.json"),
			JSON.stringify({ trivy: { enabled: true } }),
		);
		fs.writeFileSync(path.join(root, "package.json"), "{}");
		resetProjectLensConfigCache();
		const trivy = new TrivyClient(false);
		vi.spyOn(trivy, "ensureAvailable").mockResolvedValue(true);
		const trivyResult = await trivy.scan(root);
		expect(
			trivyResult.secrets.some(
				(secret) => path.resolve(root, secret.file) === secretFile,
			),
		).toBe(true);

		const opengrep = new OpengrepClient(false);
		vi.spyOn(opengrep, "ensureAvailable").mockResolvedValue(true);
		const opengrepResult = await opengrep.scan(root);
		expect(
			opengrepResult.findings.some(
				(finding) => path.resolve(root, finding.path) === secretFile,
			),
		).toBe(true);
	});

	it("the commit gate still blocks a planted secret in an attribute-generated file", async () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"secret.c linguist-generated\n",
		);
		const secretFile = path.join(root, "secret.c");
		fs.writeFileSync(
			secretFile,
			'const char *password = "hunter2secret";\nint x = 010;\n',
		);
		expect(classifyGeneratedOrArtifactDetailed(secretFile)).toMatchObject({
			verdict: "generated",
			evidence: "attribute",
		});
		git(["add", ".gitattributes", "secret.c"], root);
		const decision = await gateStagedDelta(
			"bash",
			{ command: "git commit -m test" },
			{
				cwd: root,
				projectRoot: root,
				getFlag: (flag) => flag === "no-delta",
			},
			undefined,
			20000,
		);
		expect(decision.block).toBe(true);
		expect(decision.reason).toContain("secret.c");
		expect(decision.reason).toBeDefined();
		expect(decision.reason).toMatch(/hard-coded secret/i);
		expect(decision.reason).not.toMatch(/octal/i);
	});
});
