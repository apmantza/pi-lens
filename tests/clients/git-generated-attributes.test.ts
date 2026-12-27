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

	it("batches repository attribute reads, keeps the answer, and invalidates on .gitattributes, info/attributes, or index change", () => {
		initRepo(root);
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.marked.ts linguist-generated\n",
		);
		for (let i = 0; i < 20; i++)
			fs.writeFileSync(path.join(root, `plain${i}.ts`), "export {};\n");
		fs.writeFileSync(path.join(root, "one.marked.ts"), "export {};\n");
		fs.writeFileSync(path.join(root, "changed.ts"), "export {};\n");

		const original = safeSpawnModule.safeSpawn;
		const calls: string[][] = [];
		vi.spyOn(safeSpawnModule, "safeSpawn").mockImplementation(
			(command, args, options) => {
				calls.push([command, ...args]);
				return original(command, args, options);
			},
		);

		for (let i = 0; i < 20; i++)
			expect(isGeneratedOrArtifact(path.join(root, `plain${i}.ts`))).toBe(
				false,
			);
		expect(isGeneratedOrArtifact(path.join(root, "one.marked.ts"))).toBe(true);
		expect(calls.filter((a) => a[1] === "check-attr")).toHaveLength(1);
		expect(calls.length).toBeLessThanOrEqual(4);

		const beforeEdit = calls.length;
		fs.writeFileSync(
			path.join(root, ".gitattributes"),
			"*.marked.ts linguist-generated\nchanged.ts linguist-generated\n",
		);
		expect(isGeneratedOrArtifact(path.join(root, "changed.ts"))).toBe(true);
		expect(calls.length).toBeGreaterThan(beforeEdit);

		const beforeNested = calls.length;
		const freshDir = path.join(root, "freshdir");
		fs.mkdirSync(freshDir);
		fs.writeFileSync(
			path.join(freshDir, ".gitattributes"),
			"*.ts linguist-generated\n",
		);
		const freshFile = path.join(freshDir, "fresh.ts");
		fs.writeFileSync(freshFile, "export {};\n");
		expect(isGeneratedOrArtifact(freshFile)).toBe(true);
		expect(calls.length).toBeGreaterThan(beforeNested);

		const beforeInfo = calls.length;
		const infoDir = path.join(root, ".git", "info");
		fs.mkdirSync(infoDir, { recursive: true });
		fs.writeFileSync(
			path.join(infoDir, "attributes"),
			"plain0.ts linguist-generated\n",
		);
		expect(isGeneratedOrArtifact(path.join(root, "plain0.ts"))).toBe(true);
		expect(calls.length).toBeGreaterThan(beforeInfo);

		const beforeAdd = calls.length;
		git(["add", "changed.ts"], root);
		isGeneratedOrArtifact(path.join(root, "plain1.ts"));
		expect(calls.length).toBeGreaterThan(beforeAdd);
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

	it("bounds the collected attribute-generated secret files by maxFiles", async () => {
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
		const asyncResult = await collectSourceFilesWithBudgetAsync(root, {
			maxFiles: 2,
		});
		expect(asyncResult.files).toEqual([]);
		expect(asyncResult.attributeGeneratedFiles).toHaveLength(2);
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

	it("admits only secret-capable dispatch runners in the generated-file pass", () => {
		expect(isSecretScanRunner("tree-sitter")).toBe(true);
		expect(isSecretScanRunner("ast-grep-napi")).toBe(true);
		expect(isSecretScanRunner("fact-rules")).toBe(true);
		expect(isSecretScanRunner("lsp")).toBe(true);
		expect(isSecretScanRunner("eslint")).toBe(false);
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
