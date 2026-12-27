// flake-shape: real-process-spawn — the subject is git's own `check-attr` answer for a real repository and the real dispatcher and project-scan runners over it; a stub encodes the wrong premise.
/**
 * #6647: a file whose `.gitattributes` (or `.git/info/attributes`) marks
 * `linguist-generated` as `set`/`true` counts as generated through the one
 * generated-artifacts seam, while secret scanning still covers it.
 */
import * as fs from "node:fs";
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
} from "../../clients/source-filter.js";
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
		expect(calls[0]).toContain("-c");
		expect(calls[0]).toContain("core.attributesFile=");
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

	it("ignores global core.attributesFile entries and disables core.attributesFile for git", () => {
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
		expect(isGeneratedOrArtifact(globalOnly)).toBe(false);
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
		const capped = collectSourceFilesWithBudget(mixed, { maxFiles: 2 });
		expect(capped.files).toEqual([path.join(mixed, "ordinary.ts")]);
		expect(capped.attributeGeneratedFiles).toEqual([
			path.join(mixed, "secret-a.ts"),
		]);
		expect(capped.attributeGeneratedFilesTruncated).toBe(true);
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
