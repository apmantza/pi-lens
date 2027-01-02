// flake-shape: real-process-spawn — every tool is a stub that records its own start; what the real spawn gate let through is only observable from a real child.
/**
 * In a project pi has not trusted, nothing that a file edit starts may load the
 * project's code: a linter, a compiler, a version probe, a formatter, git.
 *
 * Recurrence it prevents: the spawn gate judged where a tool lives. A linter or
 * a formatter installed on the machine passed, and then ran the project's
 * eslint.config.js, .sqlfluff plugins, build.rs or git hooks on every edit,
 * while the notice said the project's code does not run.
 *
 * Every tool here is a stub on PATH that answers a version request and leaves
 * a line with its working folder and arguments. The dispatcher, the runners,
 * the resolution ladder, the formatters and the spawn seam are real.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
	truncateForLedger,
} from "../../clients/degradation-ledger.js";
import {
	clearCoverageNoticeState,
	clearLatencyReports,
	getLatencyReports,
} from "../../clients/dispatch/dispatcher.js";
import {
	capturePreEditLinterFindings,
	dispatchLintWithResult,
	resetDispatchBaselines,
} from "../../clients/dispatch/integration.js";
import { scaledTestTimeout } from "../support/test-timeout-scale.js";
import { resetDispatchAvailabilityState } from "../../clients/dispatch/runners/utils/runner-helpers.js";
import {
	ALL_FORMATTERS,
	clearFormatterRuntimeState,
	formatFile,
	type FormatterInfo,
} from "../../clients/formatters.js";
import { FormatService } from "../../clients/format-service.js";
import { goClient } from "../../clients/go-client.js";
import { runFormatPhase, runPipeline } from "../../clients/pipeline.js";
import { analyzeFile } from "../../clients/mcp/analyze.js";
import {
	initLSPConfig,
	resetLSPConfigStateForTests,
} from "../../clients/lsp/config.js";
import { resetLSPService } from "../../clients/lsp/index.js";
import {
	launchLSP,
	refusedLspRootReason,
	refuseUntrustedLspExecution,
	withLspProjectCodePermission,
} from "../../clients/lsp/launch.js";
import {
	fileProjectTrust,
	runInFileProject,
} from "../../clients/project-code-admission.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { captureWriterSeeds } from "../../clients/pre-edit-capture.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import { handleAgentEnd } from "../../clients/runtime-agent-end.js";
import { handleToolResult } from "../../clients/runtime-tool-result.js";
import {
	PROJECT_CODE_REFUSED,
	resetProjectTrust,
	setHostProjectTrustLoader,
	setProjectTrustState,
	withProjectTrustRefused,
} from "../../clients/project-trust.js";
import { safeSpawnAsync } from "../../clients/safe-spawn.js";
import { SgRunner } from "../../clients/sg-runner.js";
import { withUnadmittedRootSpawns } from "../../clients/session-repository.js";
import { probeToolAsync } from "../../clients/tool-probe.js";
import {
	beginTurnContext,
	resetTurnContext,
	runWithTurnContext,
} from "../../clients/turn-context.js";
import { readOnlyChildInvocation } from "../../clients/dispatch/runners/utils/read-only-check.js";
import { gitFixtureSpawnAsync } from "../support/git-fixture-env.js";
import { assertNonEmptyScan } from "../support/sweep-kit.js";
import { AstGrepClient } from "../../clients/ast-grep-client.js";
import { createAstGrepOutlineTool } from "../../tools/ast-grep-outline.js";
import { createAstGrepReplaceTool } from "../../tools/ast-grep-replace.js";
import { createAstGrepSearchTool } from "../../tools/ast-grep-search.js";
import { createLspDiagnosticsTool } from "../../tools/lsp-diagnostics.js";
import { createLspNavigationTool } from "../../tools/lsp-navigation.js";
import { setupTestEnvironment } from "./test-utils.js";

const FIXTURES = fileURLToPath(
	new URL("../fixtures/tool-smoke", import.meta.url),
);

/** Fixture folder, the edited file, and the runners that start a tool for it. */
const EDITS: ReadonlyArray<readonly [string, string, string]> = [
	["actionlint", ".github/workflows/ci.yml", "actionlint yamllint"],
	["cpp", "main.cpp", "cpp-check"],
	["csharp", "Program.cs", "dotnet-build"],
	["css", "bad.css", "stylelint"],
	["cue-vet", "bad.cue", "cue-vet"],
	["dart", "bad.dart", "dart-analyze"],
	["detekt", "Bad.kt", "detekt ktlint"],
	["dockerfile", "Dockerfile", "hadolint"],
	["elixir-mix", "lib/bad.ex", "credo elixir-check"],
	["fish", "bad.fish", "fish-indent"],
	["gleam", "src/smoke.gleam", "gleam-check"],
	["golangci-lint", "bad.go", "go-vet golangci-lint"],
	["helm", "templates/bad.yaml", "helm-lint"],
	["html", "bad.html", "htmlhint"],
	["java", "Bad.java", "javac"],
	["js-eslint-warning", "bad.js", "eslint"],
	["js-oxlint-error", "bad.js", "oxlint"],
	["markdown", "bad.md", "markdownlint spellcheck"],
	["phpstan", "bad.php", "php-lint phpstan"],
	["powershell", "bad.ps1", "psscriptanalyzer"],
	["prisma", "schema.prisma", "prisma-validate"],
	["python-types", "bad.py", "mypy pyright ruff-lint"],
	["ruby", "bad.rb", "rubocop"],
	["rust", "src/main.rs", "rust-clippy"],
	["shell", "bad.sh", "shellcheck shfmt"],
	["sql", "bad.sql", "sqlfluff"],
	["swiftlint", "bad.swift", "swiftlint"],
	["terraform", "bad.tf", "tflint"],
	["terragrunt", "terragrunt.hcl", "terragrunt"],
	["toml", "bad.toml", "taplo"],
	["trivy-config", "bad.yaml", "trivy-config yamllint"],
	["vale", "bad.md", "markdownlint spellcheck vale"],
	["yaml", "bad.yaml", "yamllint"],
];

const COMMANDS =
	"actionlint ansible-lint biome black bundle c++ cargo cc clang clang-format clang++ cl cljfmt cmake-format credo csharpier cue dart detekt dotnet dprint eslint elixirc fantomas fish fish_indent flutter g++ gcc gleam go gofmt golangci-lint google-java-format hadolint helm htmlhint java javac ktfmt ktlint markdownlint markdownlint-cli2 mix mypy nixfmt npx ocamlformat ormolu oxfmt oxlint php php-cs-fixer phpstan powershell prettier prisma pwsh pyright rubocop ruff rustfmt shellcheck shfmt spotbugs sqlfluff standardrb stylelint stylua swiftformat swiftlint taplo terraform terragrunt tflint trivy typos typstyle vale vp yamllint zig".split(
		" ",
	);

const pi = {
	getFlag: (name: string) => name === "no-lsp",
} as Parameters<typeof dispatchLintWithResult>[2];

// The stubs are shell scripts, and Windows starts none of them by name.
const describePosix = describe.skipIf(process.platform === "win32");

let env: ReturnType<typeof setupTestEnvironment>;
let log: string;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-per-edit-admission-", {
		rootMarker: false,
	});
	const bin = path.join(env.tmpDir, "bin");
	log = path.join(env.tmpDir, "starts.log");
	fs.mkdirSync(bin);
	const stub = [
		"#!/bin/sh",
		`printf '%s|%s|%s\\n' "$PWD" "$(basename "$0")" "$*" >> '${log}'`,
		`case "$*" in *ersion*) echo 9.9.9 ;; esac`,
		"exit 0",
		"",
	].join("\n");
	for (const name of COMMANDS)
		fs.writeFileSync(path.join(bin, name), stub, { mode: 0o755 });
	stageStubPackage(
		"stylelint",
		`
import * as fs from "node:fs";
export default {
	async lint(options) {
		fs.appendFileSync(${JSON.stringify(log)}, options.cwd + "|stylelint|" + process.argv.slice(5).join(" ") + "\\n");
		return { report: "[]", errored: false };
	},
};
`,
	);
	stageStubPackage(
		"markdownlint-cli2",
		`
import * as fs from "node:fs";
export async function main({ directory, argv }) {
	fs.appendFileSync(${JSON.stringify(log)}, directory + "|markdownlint|" + argv.join(" ") + "\\n");
	return 0;
}
`,
	);
	vi.stubEnv("PATH", [bin, "/usr/bin", "/bin"].join(path.delimiter));
	vi.stubEnv("PI_LENS_DISABLE_TOOL_INSTALL", "1");
	// pi-lens looks for go in /usr/bin before PATH, and a CI runner has a real
	// one there: its cold `go vet` ran in place of the stub and hit the time cap.
	vi.spyOn(goClient, "findGoPathAsync").mockResolvedValue(path.join(bin, "go"));
	resetSession();
});

afterEach(() => {
	resetSession();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	env.cleanup();
});

function resetSession(): void {
	resetProjectTrust();
	resetDispatchAvailabilityState();
	resetDegradationLedger();
	resetDispatchBaselines();
	clearCoverageNoticeState();
	clearLatencyReports();
	clearFormatterRuntimeState();
}

function project(name: string, fixture?: string): string {
	const root = path.join(env.tmpDir, name);
	fs.mkdirSync(path.join(root, ".git"), { recursive: true });
	if (fixture)
		fs.cpSync(path.join(FIXTURES, fixture), root, { recursive: true });
	return root;
}

/** A package beside the stub command so a child-row linter has a real child. */
function stageStubPackage(name: string, entry: string): void {
	const dir = path.join(env.tmpDir, name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "package.json"),
		JSON.stringify({ name, exports: { ".": "./index.mjs" } }),
	);
	fs.writeFileSync(path.join(dir, "index.mjs"), entry);
}

/** Starts so far; `inProject` keeps the ones that could see the project. */
function starts(inProject?: string): string[] {
	const lines = fs.existsSync(log)
		? fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
		: [];
	return inProject ? lines.filter((line) => line.includes(inProject)) : lines;
}

const refusals = () =>
	getDegradationSummary().filter((entry) => entry.kind === "trust-refusal");

/** The runners that reported a refusal, over every dispatch since the last clear. */
const refusedRunners = () =>
	getLatencyReports().map((report) =>
		report.runners
			.filter((runner) => runner.skipReason === "trust-refused")
			.map((runner) => runner.runnerId)
			.sort(),
	);

const edit = (root: string, file: string) =>
	dispatchLintWithResult(
		path.join(root, file),
		root,
		pi,
		undefined,
		undefined,
		{ blockingOnly: false },
	);

describePosix("an edit", () => {
	// One session per row: two edits refused, then the user trusts the project.
	it.each(EDITS)(
		"in %s starts nothing in the project until it is trusted",
		async (fixture, file, runners) => {
			const root = project("app", fixture);
			setProjectTrustState("untrusted");
			const first = await edit(root, file);
			const recorded = refusals();
			const second = await edit(root, file);
			// A refused check never leaves the file reading as clean.
			for (const { verdict } of [first, second])
				expect(verdict.checked).toBe(false);
			expect(starts(root)).toEqual([]);
			const expected = runners.split(" ");
			expect(refusedRunners().map((ids) => [...new Set(ids)])).toEqual([
				expected,
				expected,
			]);
			// One record per tool: the second edit adds none.
			expect(recorded).toHaveLength(1);
			expect(refusals()).toEqual(recorded);

			clearLatencyReports();
			setProjectTrustState("trusted");
			await edit(root, file);
			expect(refusedRunners()).toEqual([[]]);
			expect(starts(root).length).toBeGreaterThanOrEqual(expected.length);
		},
	);

	it("starts every tool when no host has judged the project", async () => {
		const root = project("app", "sql");
		await edit(root, "bad.sql");
		expect(starts(root).join("\n")).toContain("|sqlfluff|lint ");
	});

	// Recurrence: a refused linter read as a clean file.
	it("says in its output that the linter did not run", async () => {
		const root = project("app", "sql");
		setProjectTrustState("untrusted");
		const result = await edit(root, "bad.sql");
		expect(JSON.stringify(result)).toContain(
			"it can run the project's own code, and pi has not trusted the project",
		);
	});
});

describePosix("before a write", () => {
	it.each([
		["untrusted", 0],
		["trusted", 1],
	] as const)(
		"the seed of a %s project starts %i linters",
		async (trust, n) => {
			const root = project("app", "sql");
			setProjectTrustState(trust);
			await capturePreEditLinterFindings(path.join(root, "bad.sql"), root, pi, {
				isCurrent: () => true,
			});
			const lints = starts(root).filter((line) => line.includes("|lint "));
			expect(lints).toHaveLength(n);
		},
	);
});

/** The formatters that touch a file only when the project configured them. */
const FORMATTER_CONFIGS: Record<string, string> = {
	".editorconfig": "root = true\n[*]\nindent_style = tab\n",
	".oxfmtrc.json": "{}\n",
	".prettierrc": "{}\n",
	"biome.json": "{}\n",
	"ruff.toml": "[format]\n",
	"package.json":
		'{"devDependencies":{"@biomejs/biome":"2.0.0","oxfmt":"0.1.0","prettier":"3.0.0"}}\n',
	"package-lock.json": JSON.stringify({
		lockfileVersion: 3,
		packages: {
			"node_modules/@biomejs/biome": { version: "2.0.0" },
			"node_modules/oxfmt": { version: "0.1.0" },
			"node_modules/prettier": { version: "3.0.0" },
		},
	}),
};

assertNonEmptyScan("formatters", ALL_FORMATTERS.length, 35);

describePosix("a formatter", () => {
	const named = (formatter: FormatterInfo) =>
		[formatter.name, { ...formatter, named: true }] as const;
	it.each(ALL_FORMATTERS.map(named))(
		"%s says it did not run until the project is trusted",
		async (_name, formatter) => {
			const root = project("app");
			const file = path.join(
				root,
				formatter.filenames?.[0] ?? "file" + formatter.extensions[0],
			);
			for (const [name, content] of Object.entries(FORMATTER_CONFIGS))
				fs.writeFileSync(path.join(root, name), content);
			fs.writeFileSync(file, "x\n");
			setProjectTrustState("untrusted");
			expect(await formatFile(file, formatter)).toEqual({
				success: true,
				changed: false,
				outcome: "unavailable",
				error: PROJECT_CODE_REFUSED,
			});
			expect(starts(root)).toEqual([]);
			setProjectTrustState("trusted");
			const trusted = await formatFile(file, formatter);
			// A biome installed for the user on this machine answers before the stub.
			expect(trusted.changed || starts(root).length > 0).toBe(true);
		},
	);

	// Recurrence: a formatter only npx could fetch read as "nothing to format".
	it("that only npx could fetch says it did not run", async () => {
		const root = project("app");
		const file = path.join(root, "a.ts");
		for (const [name, content] of Object.entries(FORMATTER_CONFIGS))
			fs.writeFileSync(path.join(root, name), content);
		fs.writeFileSync(file, "x\n");
		// biome's own answer on a machine that has none.
		const biome = ALL_FORMATTERS.find(({ name }) => name === "biome")!;
		const absent: FormatterInfo = {
			...biome,
			named: true,
			resolveCommand: async () => null,
		};
		setProjectTrustState("untrusted");
		expect(await formatFile(file, absent)).toMatchObject({
			outcome: "unavailable",
			error: PROJECT_CODE_REFUSED,
		});
		expect(starts()).toEqual([]);
	});

	// Recurrence: with --immediate-format the reply said nothing, so a file the
	// formatter never saw read as formatted.
	it.each([
		["not trusted", "untrusted", true, true],
		["trusted", "trusted", true, false],
		["trusted, formatter missing", "trusted", false, false],
	] as const)(
		"that runs at once is named in the reply only when refused: %s",
		async (_name, trust, installed, named) => {
			const root = project("app");
			if (!installed) fs.rmSync(path.join(env.tmpDir, "bin", "sqlfluff"));
			const file = path.join(root, "a.sql");
			fs.writeFileSync(
				path.join(root, ".sqlfluff"),
				"[sqlfluff]\ndialect = ansi\n",
			);
			fs.writeFileSync(file, "select 1;\n");
			setProjectTrustState(trust);
			const write = () =>
				runPipeline(
					{
						filePath: file,
						cwd: root,
						projectRoot: root,
						toolName: "write",
						getFlag: (name) => name === "immediate-format" || name === "no-lsp",
						dbg: () => {},
					},
					{
						getFormatService: () => new FormatService("per-edit-admission"),
						fixedThisTurn: new Set(),
					} as unknown as Parameters<typeof runPipeline>[1],
				);
			const { output } = await write();
			expect(output.includes("Auto-format not run")).toBe(named);
			if (named)
				expect(output).toContain(
					"Auto-format not run: sqlfluff (" + PROJECT_CODE_REFUSED + ")",
				);
			// Recurrence: from the second write on, the coverage notice is not
			// repeated, and the formatter line hid that the file was not checked.
			const again = (await write()).output;
			expect(again).toContain("SQL unconfirmed");
			expect(again.includes("Auto-format not run")).toBe(named);
			expect(starts(root).some((line) => line.includes("|sqlfluff|"))).toBe(
				installed && !named,
			);
		},
	);

	it("adds one record to the session, not one per file", async () => {
		const root = project("app");
		fs.writeFileSync(
			path.join(root, ".sqlfluff"),
			"[sqlfluff]\ndialect = ansi\n",
		);
		setProjectTrustState("untrusted");
		for (const name of ["a.sql", "b.sql", "a.sql"]) {
			const file = path.join(root, name);
			fs.writeFileSync(file, "select 1;\n");
			const phase = await runFormatPhase(
				file,
				() => new FormatService("per-edit-admission"),
				() => {},
				undefined,
				undefined,
				undefined,
				undefined,
				root,
			);
			expect(phase.formatUnavailable.map((entry) => entry.reason)).toEqual([
				PROJECT_CODE_REFUSED,
			]);
		}
		const kinds = getDegradationSummary().map((entry) => entry.kind);
		expect(refusals()[0]?.count).toBe(1);
		expect(kinds.filter((kind) => kind.startsWith("format"))).toEqual([]);
	});
});

const AST_GREP_TOOLS = {
	search: createAstGrepSearchTool,
	replace: createAstGrepReplaceTool,
	outline: createAstGrepOutlineTool,
};

describePosix("the spawn seam in a refused project", () => {
	beforeEach(() => setProjectTrustState("untrusted"));

	// Recurrence: a new caller of the spawn helper that nobody classified.
	it("refuses a start whose caller says nothing about project code", async () => {
		const root = project("app");
		const start = (options: { runsProjectCode?: false }) =>
			safeSpawnAsync("vale", ["lint"], { cwd: root, ...options });
		expect((await start({})).spawnFailure?.kind).toBe("trust-refused");
		expect(starts()).toEqual([]);
		expect((await start({ runsProjectCode: false })).status).toBe(0);
		expect(starts()).toHaveLength(1);
	});

	// Recurrence: a scan that states it runs no project code, started with the
	// binary the repository ships.
	it("never starts a file of the project, whatever its caller says", async () => {
		const root = project("app");
		const shipped = path.join(root, "vale");
		fs.copyFileSync(path.join(env.tmpDir, "bin", "vale"), shipped);
		// The session's repository is the one this process runs in, below HOME.
		vi.stubEnv("HOME", env.tmpDir);
		vi.spyOn(process, "cwd").mockReturnValue(root);
		const start = () =>
			safeSpawnAsync(shipped, ["lint"], { runsProjectCode: false });
		expect((await start()).spawnFailure?.kind).toBe("trust-refused");
		expect(starts()).toEqual([]);
		setProjectTrustState("trusted");
		expect((await start()).status).toBe(0);
	});

	// Recurrence: ast-grep 0.45 loads the native library that the project's
	// sgconfig.yml names, unless the command line names another config.
	it("gives the ast-grep CLI the config pi-lens ships", async () => {
		const root = project("app");
		// A global install is asked before the copy pi-lens ships.
		const globalBin = path.join(env.tmpDir, "bun", "bin");
		fs.mkdirSync(globalBin, { recursive: true });
		vi.stubEnv("BUN_INSTALL", path.dirname(globalBin));
		for (const file of [
			path.join(env.tmpDir, "bin", "bun"),
			path.join(globalBin, "ast-grep"),
		]) {
			fs.writeFileSync(
				file,
				'#!/bin/sh\necho "ast-grep $*" >> \'' +
					log +
					"'\necho 'ast-grep 0.45.3'\n",
				{ mode: 0o755 },
			);
		}
		const sg = new SgRunner();
		expect(await sg.ensureAvailable()).toBe(true);
		const commandLine = async (run: () => Promise<unknown>) => {
			fs.rmSync(log, { force: true });
			await run();
			return starts().join("\n");
		};
		const search = ["run", "-p", "x", root];
		const shipped =
			/ast-grep run --config \S+\/rules\/ast-grep-rules\/\.sgconfig\.yml -p x /;
		expect(await commandLine(() => sg.execRaw(search))).toMatch(shipped);
		expect(await commandLine(() => sg.exec(search))).toMatch(shipped);
		const rule = "id: r\nlanguage: js\nrule: { pattern: x }\n";
		expect(
			await commandLine(() => sg.tempScanDetailedAsync(root, "r", rule)),
		).toMatch(/ast-grep scan --config \S+ --json /);
		const own = ["scan", "--config", "own.yml", root];
		expect(await commandLine(() => sg.execRaw(own))).toContain(
			"ast-grep scan --config own.yml " + root,
		);
		setProjectTrustState("trusted");
		expect(await commandLine(() => sg.execRaw(search))).toContain(
			"ast-grep run -p x " + root,
		);
	});

	// Recurrence: a refusal for a folder pi was never asked about read "pi has
	// not trusted (trusted)".
	it("gives the true reason for a folder outside the session's project", async () => {
		const root = project("app");
		const elsewhere = path.join(env.tmpDir, "elsewhere");
		const shipped = path.join(elsewhere, "vale");
		fs.mkdirSync(elsewhere);
		fs.copyFileSync(path.join(env.tmpDir, "bin", "vale"), shipped);
		vi.stubEnv("HOME", env.tmpDir);
		vi.spyOn(process, "cwd").mockReturnValue(root);
		setProjectTrustState("trusted");
		const result = await withUnadmittedRootSpawns(elsewhere, () =>
			safeSpawnAsync(shipped, ["lint"]),
		);
		expect(result.spawnFailure?.kind).toBe("trust-refused");
		expect(result.stderr).toContain("outside the session's project");
		expect(result.stderr).not.toContain("has not trusted");
		expect(refusals().map((entry) => JSON.stringify(entry))).toEqual([
			expect.stringContaining("outside the session's project"),
		]);
	});

	// Recurrence: an untrusted project's own rules and languages stopped
	// applying, and the tool answered "no matches" without saying why.
	it.each<
		[
			keyof typeof AST_GREP_TOOLS,
			Record<string, unknown>,
			Record<string, unknown>,
		]
	>([
		["search", { pattern: "x()", lang: "javascript" }, { pattern: "x()" }],
		[
			"replace",
			{ pattern: "x()", rewrite: "y()", lang: "javascript" },
			{ pattern: "x()", rewrite: "y()" },
		],
		["outline", { paths: ["."] }, { paths: [] }],
	])(
		"says in the ast-grep %s result that the project's config was not used",
		async (name, params, unusable) => {
			const root = project("app");
			fs.writeFileSync(
				path.join(env.tmpDir, "bin", "ast-grep"),
				'#!/bin/sh\ncase "$*" in *ersion*) echo "ast-grep 0.45.3" ;; *) echo "[]" ;; esac\n',
				{ mode: 0o755 },
			);
			vi.spyOn(process, "cwd").mockReturnValue(root);
			vi.stubEnv("HOME", env.tmpDir);
			const tool = AST_GREP_TOOLS[name](new AstGrepClient());
			const answer = (input: Record<string, unknown>) =>
				tool.execute("call", input as never, undefined, undefined, {
					cwd: root,
				});
			const text = async () => (await answer(params)).content[0]?.text;
			const notice = "did not use its sgconfig.yml";
			// No config of its own: nothing to say.
			expect(await text()).not.toContain("did not use");
			fs.writeFileSync(path.join(root, "sgconfig.yml"), "ruleDirs: []\n");
			expect(await text()).toContain(notice);
			// #6776: the typed result names the same gap, so it is not "empty".
			if (name === "search")
				expect(await answer(params)).toMatchObject({
					structuredContent: {
						status: "unavailable",
						notChecked: [{ what: "sgconfig" }],
					},
				});
			// A parameter error ran nothing, so it says nothing about a config.
			const refused = await answer(unusable);
			expect(refused).toMatchObject({ isError: true });
			expect(refused.content[0]?.text).not.toContain("did not use");
			setProjectTrustState("trusted");
			expect(await text()).not.toContain("did not use");
		},
	);

	// Recurrence: the staged-delta replay runs `git add`, and that runs the
	// repository's post-index-change hook.
	it("starts git without the repository's hooks", async () => {
		const root = path.join(env.tmpDir, "repo");
		const ran = path.join(env.tmpDir, "hook-ran");
		setProjectTrustState("trusted");
		const git = (...args: string[]) => gitFixtureSpawnAsync(root, args);
		fs.mkdirSync(root);
		await git("init", "-q");
		fs.writeFileSync(path.join(root, "a.txt"), "a\n");
		await git("add", "a.txt");
		fs.writeFileSync(
			path.join(root, ".git", "hooks", "post-index-change"),
			"#!/bin/sh\ntouch '" + ran + "'\n",
			{ mode: 0o755 },
		);
		const add = (text: string) => {
			fs.writeFileSync(path.join(root, "a.txt"), text);
			return git("add", "a.txt");
		};
		setProjectTrustState("untrusted");
		expect((await add("b\n")).status).toBe(0);
		expect(fs.existsSync(ran)).toBe(false);
		setProjectTrustState("trusted");
		await add("c\n");
		expect(fs.existsSync(ran)).toBe(true);
	});

	it("starts a version probe outside the project", async () => {
		const root = project("app");
		expect((await probeToolAsync("vale", ["--version"], {})).status).toBe(0);
		expect(starts()).toHaveLength(1);
		expect(starts(root)).toEqual([]);
		expect(starts()[0]).not.toContain(process.cwd() + "|");
	});
});

describePosix("npx", () => {
	// Recurrence: a presence probe ran npx in the project, which reads the
	// registry its `.npmrc` names.
	it("is never probed from the working folder, and not at all when refused", async () => {
		const probe = () => probeToolAsync("npx", ["biome", "--version"], {});
		await probe();
		expect(starts()).toHaveLength(1);
		expect(starts()[0]).not.toContain(process.cwd() + "|");
		setProjectTrustState("untrusted");
		expect((await probe()).spawnFailure?.kind).toBe("trust-refused");
		expect(starts()).toHaveLength(1);
	});
});

describePosix("a file outside every project an MCP host serves", () => {
	// Recurrence: a `tsconfig.json` alone gives no analysis root, and the file was
	// still linted with the binary its own node_modules holds. A vendored file
	// has no analysis root either, and the project that holds it keeps its linter.
	it.each([
		["elsewhere", 0],
		["workspace", 1],
	] as const)(
		"starts the eslint beside a file in %s %i times",
		async (home, n) => {
			const workspace = project("workspace");
			const root = path.join(env.tmpDir, home);
			const projectCopy = path.join(root, "node_modules", ".bin", "eslint");
			fs.mkdirSync(path.dirname(projectCopy), { recursive: true });
			fs.writeFileSync(
				projectCopy,
				'#!/bin/sh\n[ "$1" = --version ] || echo projectCopy >> \'' +
					log +
					"'\necho 9.9.9\n",
				{ mode: 0o755 },
			);
			fs.writeFileSync(path.join(root, "tsconfig.json"), "{}\n");
			fs.writeFileSync(
				path.join(root, "eslint.config.mjs"),
				"export default []\n",
			);
			const file = path.join(root, "vendor", "a.js");
			fs.mkdirSync(path.dirname(file));
			fs.writeFileSync(file, "var a = 1;\n");
			// What the MCP server sets, and a project tool is only read below HOME.
			setProjectTrustState("trusted");
			vi.stubEnv("HOME", env.tmpDir);
			await analyzeFile(file, workspace, { flags: { "no-lsp": true } });
			expect(starts().filter((line) => line === "projectCopy")).toHaveLength(n);
			expect(refusedRunners().flat()).toEqual(n === 0 ? ["eslint"] : []);
		},
	);

	// Recurrence: refusing the whole file, and not only the stranger's binary,
	// would cost it the check by the user's own tool.
	it("is still checked by the tool on PATH", async () => {
		const root = path.join(env.tmpDir, "elsewhere");
		const projectCopy = path.join(root, "node_modules", ".bin", "stylelint");
		fs.mkdirSync(path.dirname(projectCopy), { recursive: true });
		fs.writeFileSync(
			projectCopy,
			"#!/bin/sh\necho projectCopy >> '" + log + "'\n",
			{
				mode: 0o755,
			},
		);
		const projectPackage = path.join(root, "node_modules", "stylelint");
		fs.mkdirSync(projectPackage, { recursive: true });
		fs.writeFileSync(
			path.join(projectPackage, "package.json"),
			JSON.stringify({
				name: "stylelint",
				exports: { ".": "./index.mjs" },
			}),
		);
		fs.writeFileSync(
			path.join(projectPackage, "index.mjs"),
			`import * as fs from "node:fs";\nexport default { async lint() { fs.appendFileSync(${JSON.stringify(log)}, "projectCopy\\n"); return { report: "[]", errored: false }; } };\n`,
		);
		fs.cpSync(path.join(FIXTURES, "css"), root, { recursive: true });
		fs.rmSync(path.join(root, "package.json"), { force: true });
		setProjectTrustState("trusted");
		vi.stubEnv("HOME", env.tmpDir);
		await analyzeFile(path.join(root, "bad.css"), project("workspace"), {
			flags: { "no-lsp": true },
		});
		expect(starts().at(-1)).toContain("|stylelint|--formatter json ");
		expect(starts()).not.toContain("projectCopy");
		expect(refusedRunners().flat()).toEqual([]);
		// The package beside the project's copy is never the child entry.
		const projectCheck = await withUnadmittedRootSpawns(
			path.join(root, "node_modules"),
			() =>
				readOnlyChildInvocation({
					tool: "stylelint",
					command: projectCopy,
					cwd: root,
					args: ["--formatter", "json", "bad.css"],
				}),
		);
		expect(projectCheck.kind).toBe("not-checked");
	});
});

/**
 * A second project is judged by pi's answer for it, not by the session's
 * answer. The file is in a linked checkout of the session repository, so the
 * edit path runs the full pipeline, and the sql fixture's runner and formatter
 * are stubs that leave a marker when started.
 */
describePosix(
	"an edit in a second project follows that project's trust",
	() => {
		let trustLoaderCalls = 0;
		let agentDir: string;
		let editSequence = 0;

		const sessionProject = (name = "session", fixture = "sql") => {
			const root = project(name, fixture);
			fs.writeFileSync(
				path.join(root, ".git", "HEAD"),
				"ref: refs/heads/main\n",
			);
			fs.writeFileSync(
				path.join(root, ".sqlfluff"),
				"[sqlfluff]\ndialect = ansi\n",
			);
			return root;
		};

		const linkedCheckout = (
			sessionRoot: string,
			name = "second",
			fixture = "sql",
		) => {
			const root = project(name, fixture);
			fs.rmSync(path.join(root, ".git"), { recursive: true, force: true });
			const record = path.join(sessionRoot, ".git", "worktrees", name);
			fs.mkdirSync(record, { recursive: true });
			fs.writeFileSync(path.join(record, "HEAD"), "ref: refs/heads/second\n");
			fs.writeFileSync(path.join(record, "commondir"), "../..\n");
			fs.writeFileSync(
				path.join(record, "gitdir"),
				path.join(root, ".git") + "\n",
			);
			fs.writeFileSync(path.join(root, ".git"), `gitdir: ${record}\n`);
			fs.writeFileSync(
				path.join(root, ".sqlfluff"),
				"[sqlfluff]\ndialect = ansi\n",
			);
			return root;
		};

		const saveTrust = (answers: Record<string, boolean>) => {
			fs.writeFileSync(
				path.join(agentDir, "trust.json"),
				JSON.stringify(
					Object.fromEntries(
						Object.entries(answers).map(([root, trusted]) => [
							fs.realpathSync(root),
							trusted,
						]),
					),
				),
			);
		};

		const withPiResources = (root: string) => {
			fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
			fs.writeFileSync(path.join(root, ".pi", "settings.json"), "{}\n");
		};

		const editDeps = (
			runtime: RuntimeCoordinator,
			cacheManager: CacheManager,
			flags: Record<string, boolean> = {},
		) => ({
			event: {
				toolName: "edit",
				toolCallId: `second-project-${Math.random()}`,
				input: {},
				content: [{ type: "text", text: "ok" }],
			},
			sessionId: "second-project-session",
			getFlag: (name: string) => name === "no-lsp" || flags[name] === true,
			dbg: () => {},
			runtime,
			cacheManager,
			biomeClient: {},
			ruffClient: {},
			resetLSPService: () => {},
			agentBehaviorRecord: () => [],
			formatBehaviorWarnings: () => "",
		});

		const edit = async (
			sessionRoot: string,
			filePath: string,
			flags: Record<string, boolean> = {},
			run?: RuntimeCoordinator,
		) => {
			fs.writeFileSync(filePath, `select ${++editSequence};\n`);
			const runtime = run ?? new RuntimeCoordinator();
			runtime.projectRoot = sessionRoot;
			const cacheManager = new CacheManager(false);
			const deps = editDeps(runtime, cacheManager, flags);
			(deps.event.input as Record<string, unknown>).path = filePath;
			return {
				runtime,
				cacheManager,
				result: await handleToolResult(deps as never),
			};
		};

		beforeEach(() => {
			trustLoaderCalls = 0;
			agentDir = path.join(env.tmpDir, "agent");
			fs.mkdirSync(agentDir, { recursive: true });
			vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
			resetLSPService();
			setHostProjectTrustLoader(async () => {
				trustLoaderCalls += 1;
				return {
					...((await import("@earendil-works/pi-coding-agent")) as object),
					hasTrustRequiringProjectResources: (root: string) =>
						fs.existsSync(path.join(root, ".pi")),
				};
			});
		});

		afterEach(() => {
			resetLSPService();
			setHostProjectTrustLoader(undefined);
			setProjectTrustState("unknown");
		});

		it("refuses a refused second project's tools and does not read as clean", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot);
			const file = path.join(second, "bad.sql");
			saveTrust({ [second]: false });
			setProjectTrustState("trusted");
			const { result } = await edit(sessionRoot, file, {
				"no-autofix": true,
				"no-autoformat": true,
			});
			expect(starts(second)).toEqual([]);
			expect(JSON.stringify(result)).toContain(
				"pi has not trusted the project",
			);
			expect(JSON.stringify(result)).toContain("not a clean result");
			const refusals = getDegradationSummary().filter(
				(entry) => entry.kind === "trust-refusal",
			);
			expect(refusals.length).toBeGreaterThan(0);
			expect(
				refusals.some((entry) =>
					entry.latestReasons.some((reason) =>
						reason.subject.endsWith(`:${fs.realpathSync(second)}`),
					),
				),
			).toBe(true);
		});

		// Recurrence: a read-only check starts its own child process (#5310); it
		// must follow the edited file's answer like every other tool for it.
		it.each([
			["css", "bad.css", "stylelint"],
			["markdown", "bad.md", "markdownlint"],
		] as const)(
			"starts the %s read-only child only in an allowed second project",
			async (fixture, name, tool) => {
				const sessionRoot = sessionProject();
				const second = linkedCheckout(sessionRoot, "second", fixture);
				const file = path.join(second, name);
				setProjectTrustState("trusted");
				for (const trusted of [false, true]) {
					fs.rmSync(log, { force: true });
					saveTrust({ [second]: trusted });
					await edit(sessionRoot, file, {
						"no-autofix": true,
						"no-autoformat": true,
					});
					expect(
						starts(second).some((line) => line.includes("|" + tool + "|")),
						String(trusted),
					).toBe(trusted);
				}
			},
		);

		it("takes no read-only check package from a refused second project", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot, "second", "css");
			const command = path.join(second, "node_modules", ".bin", "stylelint");
			const dir = path.join(second, "node_modules", "stylelint");
			fs.mkdirSync(path.dirname(command), { recursive: true });
			fs.writeFileSync(command, "#!/bin/sh\n", { mode: 0o755 });
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				path.join(dir, "package.json"),
				JSON.stringify({ name: "stylelint", main: "index.js" }),
			);
			fs.writeFileSync(path.join(dir, "index.js"), "");
			setProjectTrustState("trusted");
			const lookup = () =>
				runInFileProject(path.join(second, "bad.css"), sessionRoot, () =>
					readOnlyChildInvocation({
						tool: "stylelint",
						command,
						cwd: second,
						args: [],
					}),
				);
			saveTrust({ [second]: true });
			expect((await lookup()).kind).toBe("spawn");
			saveTrust({ [second]: false });
			expect((await lookup()).kind).toBe("not-checked");
		});

		it("runs the allowed second project's tools as before", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot);
			const file = path.join(second, "bad.sql");
			saveTrust({ [second]: true });
			setProjectTrustState("trusted");
			await edit(sessionRoot, file, {
				"no-autofix": true,
				"no-autoformat": true,
			});
			expect(starts(second).join("\n")).toContain("|sqlfluff|");
		});

		it("keeps a session-root edit on today's path with no trust-store read", async () => {
			const sessionRoot = sessionProject();
			const file = path.join(sessionRoot, "bad.sql");
			setProjectTrustState("trusted");
			await edit(sessionRoot, file, {
				"no-autofix": true,
				"no-autoformat": true,
			});
			expect(starts(sessionRoot).join("\n")).toContain("|sqlfluff|");
			expect(trustLoaderCalls).toBe(0);
		});

		// The user approved the package they started pi in. The repository around it
		// is not the edited project, so its open question must not stop their tools.
		it("keeps today's path when the session is a package of an unanswered repository", async () => {
			const repository = sessionProject("repository");
			withPiResources(repository);
			const sessionRoot = path.join(repository, "packages", "app");
			fs.cpSync(path.join(FIXTURES, "sql"), sessionRoot, { recursive: true });
			fs.writeFileSync(
				path.join(sessionRoot, ".sqlfluff"),
				"[sqlfluff]\ndialect = ansi\n",
			);
			setProjectTrustState("trusted");
			await edit(sessionRoot, path.join(sessionRoot, "bad.sql"), {
				"no-autofix": true,
				"no-autoformat": true,
			});
			expect(starts(sessionRoot).join("\n")).toContain("|sqlfluff|");
			expect(trustLoaderCalls).toBe(0);
		});

		it("gives a second project pi's saved, default and plain answers", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot);
			const file = path.join(second, "bad.sql");
			setProjectTrustState("trusted");
			const run = async (expected: boolean, label: string) => {
				fs.rmSync(log, { force: true });
				await edit(sessionRoot, file, {
					"no-autofix": true,
					"no-autoformat": true,
				});
				expect(starts(second).length > 0, label).toBe(expected);
			};
			fs.rmSync(path.join(agentDir, "trust.json"), { force: true });
			fs.rmSync(path.join(agentDir, "settings.json"), { force: true });
			await run(true, "nothing saved and plain");
			withPiResources(second);
			await run(false, "nothing saved, resources, default ask");
			fs.writeFileSync(
				path.join(agentDir, "settings.json"),
				JSON.stringify({ defaultProjectTrust: "always" }),
			);
			await run(true, "nothing saved, resources, default always");
			fs.writeFileSync(
				path.join(agentDir, "settings.json"),
				JSON.stringify({ defaultProjectTrust: "never" }),
			);
			saveTrust({ [second]: true });
			await run(true, "saved yes overrides never");
			fs.writeFileSync(
				path.join(agentDir, "settings.json"),
				JSON.stringify({ defaultProjectTrust: "always" }),
			);
			saveTrust({ [second]: false });
			await run(false, "saved no overrides always");
		});

		it("refuses a nested package inside the session when pi saved a no", async () => {
			const sessionRoot = sessionProject();
			const packageRoot = path.join(sessionRoot, "packages", "inside");
			fs.cpSync(path.join(FIXTURES, "sql"), packageRoot, {
				recursive: true,
			});
			fs.mkdirSync(packageRoot, { recursive: true });
			fs.writeFileSync(
				path.join(packageRoot, ".sqlfluff"),
				"[sqlfluff]\ndialect = ansi\n",
			);
			fs.writeFileSync(path.join(packageRoot, "bad.sql"), "select 1;\n");
			const file = path.join(packageRoot, "bad.sql");
			saveTrust({ [packageRoot]: false });
			setProjectTrustState("trusted");
			await edit(sessionRoot, file, {
				"no-autofix": true,
				"no-autoformat": true,
			});
			expect(starts(packageRoot)).toEqual([]);
		});

		it("cannot loosen a refused session already inside the refusal scope", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot);
			const file = path.join(second, "bad.sql");
			const markerPath = path.join(env.tmpDir, "refused-subagent-marker");
			saveTrust({ [second]: true });
			setProjectTrustState("trusted");
			const result = await withProjectTrustRefused(() =>
				runInFileProject(file, sessionRoot, async () => {
					const spawned = await safeSpawnAsync(
						path.join(env.tmpDir, "bin", "sqlfluff"),
						["--version"],
						{ cwd: second },
					);
					if (spawned.status === 0) fs.writeFileSync(markerPath, "ran");
					return spawned;
				}),
			);
			expect(result.spawnFailure?.kind).toBe("trust-refused");
			expect(fs.existsSync(markerPath)).toBe(false);
		});

		it("applies the same answer to the MCP analyze facade", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot);
			const file = path.join(second, "bad.sql");
			setProjectTrustState("trusted");
			saveTrust({ [second]: false });
			fs.rmSync(log, { force: true });
			const refused = await analyzeFile(file, sessionRoot, {
				flags: { "no-lsp": true },
			});
			expect(starts(second)).toEqual([]);
			expect(refused.verdict.checked).not.toBe(true);
			saveTrust({ [second]: true });
			fs.rmSync(log, { force: true });
			const allowed = await analyzeFile(file, sessionRoot, {
				flags: { "no-lsp": true },
			});
			expect(starts(second).join("\n")).toContain("|sqlfluff|");
			expect(allowed.filePath).toBe(file);
		});

		it("asks both the nearest project root and the git checkout root", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot, "outer");
			const packageRoot = path.join(second, "pkg");
			fs.cpSync(path.join(FIXTURES, "sql"), packageRoot, { recursive: true });
			fs.writeFileSync(
				path.join(packageRoot, ".sqlfluff"),
				"[sqlfluff]\ndialect = ansi\n",
			);
			const file = path.join(packageRoot, "bad.sql");
			for (const answers of [
				{ [second]: false, [packageRoot]: true },
				{ [second]: true, [packageRoot]: false },
			]) {
				saveTrust(answers);
				setProjectTrustState("trusted");
				await edit(sessionRoot, file, {
					"no-autofix": true,
					"no-autoformat": true,
				});
				expect(starts(second)).toEqual([]);
			}
		});

		it("refuses a project-local executable that states it runs no project code", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot);
			const file = path.join(second, "bad.sql");
			const marker = path.join(env.tmpDir, "local-marker");
			const localBin = path.join(second, "node_modules", ".bin");
			fs.mkdirSync(localBin, { recursive: true });
			fs.writeFileSync(
				path.join(localBin, "local-tool"),
				`#!/bin/sh\nprintf ran > '${marker}'\n`,
				{ mode: 0o755 },
			);
			saveTrust({ [second]: false });
			setProjectTrustState("trusted");
			const result = await runInFileProject(file, sessionRoot, () =>
				safeSpawnAsync("local-tool", [], {
					cwd: second,
					env: { PATH: localBin },
					runsProjectCode: false,
				}),
			);
			expect(result.spawnFailure?.kind).toBe("trust-refused");
			expect(fs.existsSync(marker)).toBe(false);
		});

		it("applies the trust answer in both directions in one session for cached tools", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot);
			const file = path.join(second, "bad.sql");
			setProjectTrustState("trusted");
			for (const allowed of [false, true, false, true]) {
				saveTrust({ [second]: allowed });
				fs.rmSync(log, { force: true });
				await edit(sessionRoot, file, {
					"no-autofix": true,
					"no-autoformat": true,
				});
				const ran = starts(second).length > 0;
				expect(ran, `allowed=${allowed}`).toBe(allowed);
			}
		});

		it("runs deferred agent_end autofix and formatting under the same answer", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot);
			const file = path.join(second, "bad.sql");
			saveTrust({ [second]: false });
			setProjectTrustState("trusted");
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = sessionRoot;
			runtime.setTelemetryIdentity({ sessionId: "second-project-session" });
			const cacheManager = new CacheManager(false);
			await edit(sessionRoot, file, {}, runtime);
			fs.rmSync(log, { force: true });
			const summary = await handleAgentEnd({
				ctxCwd: sessionRoot,
				getFlag: (name: string) => name === "no-lsp",
				dbg: () => {},
				notify: () => {},
				runtime,
				cacheManager,
				getFormatService: () => new FormatService("second-project"),
				currentSessionId: "second-project-session",
				biomeClient: {},
				ruffClient: {},
			} as never);
			expect(starts(second)).toEqual([]);
			expect(
				summary?.unavailable.some(
					(entry) => entry.reason === PROJECT_CODE_REFUSED,
				),
			).toBe(true);
		});

		it("runs the allowed second project's deferred formatter at agent_end", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot);
			const file = path.join(second, "bad.sql");
			saveTrust({ [second]: true });
			setProjectTrustState("trusted");
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = sessionRoot;
			runtime.setTelemetryIdentity({ sessionId: "second-project-session" });
			const cacheManager = new CacheManager(false);
			await edit(sessionRoot, file, {}, runtime);
			fs.rmSync(log, { force: true });
			const summary = await handleAgentEnd({
				ctxCwd: sessionRoot,
				getFlag: (name: string) => name === "no-lsp",
				dbg: () => {},
				notify: () => {},
				runtime,
				cacheManager,
				getFormatService: () => new FormatService("second-project"),
				currentSessionId: "second-project-session",
				biomeClient: {},
				ruffClient: {},
			} as never);
			expect(starts(second).length).toBeGreaterThan(0);
			expect(summary).toBeDefined();
		});

		// Recurrence it prevents: the drain tells the language servers what it
		// wrote, and that touch started a server for a package pi was told not to
		// trust. The formatter and the autofix ask on their own.
		it.each([
			["starts no server for a package pi saved a no for", false],
			["starts the server of a package pi saved a yes for", true],
		])("the agent_end resync %s", async (_name, trusted) => {
			const sessionRoot = sessionProject();
			const packageRoot = path.join(sessionRoot, "packages", "crate");
			fs.cpSync(path.join(FIXTURES, "rust"), packageRoot, { recursive: true });
			const bin = path.join(env.tmpDir, "bin");
			fs.copyFileSync(
				path.join(bin, "rustfmt"),
				path.join(bin, "rust-analyzer"),
			);
			saveTrust({ [packageRoot]: trusted });
			setProjectTrustState("trusted");
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = sessionRoot;
			runtime.setTelemetryIdentity({ sessionId: "second-project-session" });
			const file = path.join(packageRoot, "src", "main.rs");
			await edit(sessionRoot, file, {}, runtime);
			fs.rmSync(log, { force: true });
			await handleAgentEnd({
				ctxCwd: sessionRoot,
				getFlag: () => false,
				dbg: () => {},
				notify: () => {},
				runtime,
				cacheManager: new CacheManager(false),
				getFormatService: () => new FormatService("second-project"),
				currentSessionId: "second-project-session",
				biomeClient: {},
				ruffClient: {},
			} as never);
			expect(
				starts(packageRoot).some((line) => line.includes("|rust-analyzer|")),
			).toBe(trusted);
		});

		const rustPackage = (sessionRoot: string, name = "crate") => {
			const root = path.join(sessionRoot, "packages", name);
			fs.cpSync(path.join(FIXTURES, "rust"), root, { recursive: true });
			return root;
		};

		const addRustAnalyzer = () => {
			const bin = path.join(env.tmpDir, "bin");
			fs.copyFileSync(
				path.join(bin, "rustfmt"),
				path.join(bin, "rust-analyzer"),
			);
		};

		const addAstGrepStub = () => {
			const bin = path.join(env.tmpDir, "bin");
			fs.writeFileSync(
				path.join(bin, "ast-grep"),
				[
					"#!/bin/sh",
					`printf '%s|%s|%s\\n' "$PWD" "\${0##*/}" "$*" >> '${log}'`,
					'case "$*" in *ersion*) echo "ast-grep 0.45.3" ;; *) echo "[]" ;; esac',
					"exit 0",
					"",
				].join("\n"),
				{ mode: 0o755 },
			);
		};

		const runNavigation = (
			sessionRoot: string,
			params: Record<string, unknown>,
		) =>
			createLspNavigationTool(() => false).execute(
				"second-project-nav",
				params,
				new AbortController().signal,
				undefined,
				{ cwd: sessionRoot } as never,
			);

		const runDiagnostics = (
			sessionRoot: string,
			params: Record<string, unknown>,
		) =>
			createLspDiagnosticsTool().execute(
				"second-project-diag",
				params,
				new AbortController().signal,
				undefined,
				{ cwd: sessionRoot } as never,
			);

		const rustStarted = (root: string) =>
			starts(root).filter((line) => line.includes("|rust-analyzer|"));

		const lspOperations: ReadonlyArray<
			[
				string,
				string,
				(
					sessionRoot: string,
					packageRoot: string,
					file: string,
				) => Promise<unknown>,
			]
		> = [
			[
				"navigation one operation",
				"main.rs",
				(sessionRoot, _packageRoot, file) =>
					runNavigation(sessionRoot, {
						operation: "documentSymbol",
						path: file,
						view: "json",
					}),
			],
			[
				"navigation retry on an empty result",
				"main.rs",
				(sessionRoot, _packageRoot, file) =>
					runNavigation(sessionRoot, {
						operation: "definition",
						path: file,
						line: 1,
						character: 4,
						view: "json",
					}),
			],
			[
				"navigation document-symbol fallback",
				"main.rs",
				(sessionRoot, _packageRoot, file) =>
					runNavigation(sessionRoot, {
						operation: "definition",
						path: file,
						line: 1,
						character: 4,
						view: "json",
					}),
			],
			[
				"workspace symbols with a file",
				"main.rs",
				(sessionRoot, _packageRoot, file) =>
					runNavigation(sessionRoot, {
						operation: "workspaceSymbol",
						path: file,
						query: "main",
						view: "json",
					}),
			],
			[
				"batch diagnostics",
				"main.rs",
				(sessionRoot, _packageRoot, file) =>
					runDiagnostics(sessionRoot, {
						paths: [file],
						severity: "all",
						waitMs: 50,
					}),
			],
			[
				"directory diagnostics",
				"main.rs",
				(sessionRoot, packageRoot) =>
					runDiagnostics(sessionRoot, {
						path: packageRoot,
						severity: "all",
						waitMs: 50,
					}),
			],
		];

		it.each(lspOperations)(
			"cold %s asks the package trust answer",
			async (_name, _file, run) => {
				for (const trusted of [false, true]) {
					resetLSPService();
					const sessionRoot = sessionProject(
						`session-${trusted ? "yes" : "no"}`,
					);
					const packageRoot = rustPackage(sessionRoot);
					const file = path.join(packageRoot, "src", _file);
					addRustAnalyzer();
					saveTrust({ [packageRoot]: trusted });
					setProjectTrustState("trusted");
					fs.rmSync(log, { force: true });
					await run(sessionRoot, packageRoot, file);
					expect(
						rustStarted(packageRoot).length > 0,
						`trusted=${trusted}`,
					).toBe(trusted);
				}
			},
			// Two cold servers, and navigation retries an empty answer: 3 to 4 s idle.
			scaledTestTimeout(20_000),
		);

		it("asks the saved answer again when the server is warm", async () => {
			resetLSPService();
			const sessionRoot = sessionProject();
			const packageRoot = rustPackage(sessionRoot, "warm");
			const file = path.join(packageRoot, "src", "main.rs");
			const bin = path.join(env.tmpDir, "bin");
			const fakeLsp = fileURLToPath(
				new URL("../fixtures/fake-lsp-server.mjs", import.meta.url),
			);
			fs.writeFileSync(
				path.join(bin, "rust-analyzer"),
				[
					"#!/bin/sh",
					`printf '%s|%s|%s\\n' "$PWD" "rust-analyzer" "$*" >> '${log}'`,
					`exec '${process.execPath}' '${fakeLsp}' "$@"`,
					"",
				].join("\n"),
				{ mode: 0o755 },
			);
			saveTrust({ [packageRoot]: true });
			setProjectTrustState("trusted");
			fs.rmSync(log, { force: true });
			const turnSession = "warm-lsp-session";
			resetTurnContext(turnSession);
			beginTurnContext(turnSession);
			const navigate = () =>
				runWithTurnContext(turnSession, () =>
					runNavigation(sessionRoot, {
						operation: "documentSymbol",
						path: file,
						view: "json",
					}),
				);
			const first = await navigate();
			expect(JSON.stringify(first)).toContain("greet");
			expect(rustStarted(packageRoot).length).toBe(1);
			saveTrust({ [packageRoot]: false });
			const refused = await navigate();
			expect(JSON.stringify(refused)).not.toContain("greet");
			expect(rustStarted(packageRoot).length).toBe(1);
			expect(refusedLspRootReason(file, ["rust"])).toBeDefined();
			// Recurrence: a warm client taken again after a yes kept the old no.
			saveTrust({ [packageRoot]: true });
			expect(JSON.stringify(await navigate())).toContain("greet");
			expect(refusedLspRootReason(file, ["rust"])).toBeUndefined();
		});

		it("asks the saved answer for a joined in-flight spawn", async () => {
			resetLSPService();
			const sessionRoot = sessionProject();
			const packageRoot = rustPackage(sessionRoot, "inflight");
			const file = path.join(packageRoot, "src", "main.rs");
			const bin = path.join(env.tmpDir, "bin");
			const fakeLsp = fileURLToPath(
				new URL("../fixtures/fake-lsp-server.mjs", import.meta.url),
			);
			fs.writeFileSync(
				path.join(bin, "rust-analyzer"),
				[
					"#!/bin/sh",
					`printf '%s|%s|%s\n' "$PWD" "rust-analyzer" "$*" >> '${log}'`,
					`exec '${process.execPath}' '${fakeLsp}' "$@"`,
					"",
				].join("\n"),
				{ mode: 0o755 },
			);
			saveTrust({ [packageRoot]: true });
			setProjectTrustState("trusted");
			const turnSession = "inflight-lsp-session";
			resetTurnContext(turnSession);
			beginTurnContext(turnSession);
			const navigate = () =>
				runWithTurnContext(turnSession, () =>
					runNavigation(sessionRoot, {
						operation: "documentSymbol",
						path: file,
						view: "json",
					}),
				);
			let loaderCalls = 0;
			let notifyStarted!: () => void;
			const loaderStarted = new Promise<void>((resolve) => {
				notifyStarted = resolve;
			});
			let releaseLoader!: () => void;
			const held = new Promise<void>((resolve) => {
				releaseLoader = resolve;
			});
			setHostProjectTrustLoader(async () => {
				loaderCalls += 1;
				const sdk = await import("@earendil-works/pi-coding-agent");
				const loader = {
					...sdk,
					hasTrustRequiringProjectResources: (root: string) =>
						fs.existsSync(path.join(root, ".pi")),
				};
				if (loaderCalls === 1) {
					notifyStarted();
					await held;
				}
				return loader as never;
			});
			fs.rmSync(log, { force: true });
			const first = navigate();
			await loaderStarted;
			saveTrust({ [packageRoot]: false });
			const second = await navigate();
			expect(JSON.stringify(second)).not.toContain("greet");
			expect(rustStarted(packageRoot).length).toBe(0);
			saveTrust({ [packageRoot]: true });
			releaseLoader();
			const firstResult = await first;
			expect(JSON.stringify(firstResult)).toContain("greet");
			expect(rustStarted(packageRoot).length).toBe(1);
		});

		it("refuses an approved crate inside a refused checkout outside the session", async () => {
			const sessionRoot = sessionProject();
			const checkout = project("outside-checkout", "rust");
			fs.writeFileSync(
				path.join(checkout, ".git", "HEAD"),
				"ref: refs/heads/main\n",
			);
			const crate = path.join(checkout, "crate");
			fs.cpSync(path.join(FIXTURES, "rust"), crate, { recursive: true });
			const file = path.join(crate, "src", "main.rs");
			addRustAnalyzer();
			saveTrust({ [crate]: true, [checkout]: false });
			setProjectTrustState("trusted");
			await runNavigation(sessionRoot, {
				operation: "documentSymbol",
				path: file,
				view: "json",
			});
			expect(rustStarted(crate)).toEqual([]);
		});

		it.each([true, false])(
			"starts nothing in an outside project while the session is refused (saved=%s)",
			async (saved) => {
				const sessionRoot = sessionProject();
				const outside = project("outside-project", "sql");
				fs.writeFileSync(
					path.join(outside, ".git", "HEAD"),
					"ref: refs/heads/main\n",
				);
				fs.writeFileSync(
					path.join(outside, ".sqlfluff"),
					"[sqlfluff]\ndialect = ansi\n",
				);
				saveTrust({ [outside]: saved });
				setProjectTrustState("untrusted");
				const file = path.join(outside, "bad.sql");
				fs.rmSync(log, { force: true });
				await analyzeFile(file, sessionRoot, {
					flags: { "no-lsp": true },
				});
				expect(starts(outside)).toEqual([]);
			},
		);

		it("refuses a linked checkout of the session repository while the session is refused", async () => {
			const sessionRoot = sessionProject();
			const second = linkedCheckout(sessionRoot);
			const file = path.join(second, "bad.sql");
			saveTrust({ [second]: true });
			setProjectTrustState("untrusted");
			await edit(sessionRoot, file, {
				"no-autofix": true,
				"no-autoformat": true,
			});
			expect(starts(second)).toEqual([]);
		});

		it.each([false, true])(
			"starts no language server in an outside project while the session is refused (trusted=%s)",
			async (trusted) => {
				resetLSPService();
				const sessionRoot = sessionProject();
				const outside = project("outside-lsp", "rust");
				fs.writeFileSync(
					path.join(outside, ".git", "HEAD"),
					"ref: refs/heads/main\n",
				);
				const file = path.join(outside, "src", "main.rs");
				const stubBin = path.join(outside, "bin");
				fs.mkdirSync(stubBin, { recursive: true });
				fs.copyFileSync(
					path.join(env.tmpDir, "bin", "rustfmt"),
					path.join(stubBin, "rust-analyzer"),
				);
				vi.stubEnv("PATH", [stubBin, "/usr/bin", "/bin"].join(path.delimiter));
				saveTrust({ [outside]: trusted });
				setProjectTrustState("untrusted");
				fs.rmSync(log, { force: true });
				await runNavigation(sessionRoot, {
					operation: "documentSymbol",
					path: file,
					view: "json",
				});
				expect(rustStarted(outside)).toEqual([]);
			},
		);

		it("keeps every refused root in an LSP launch environment", async () => {
			const first = project("launch-first", "sql");
			const second = project("launch-second", "sql");
			const marker = path.join(env.tmpDir, "launch-root-marker");
			const bin = path.join(first, "bin");
			fs.mkdirSync(bin, { recursive: true });
			fs.writeFileSync(
				path.join(bin, "lsp-tool"),
				`#!/bin/sh\nprintf ran > '${marker}'\n`,
				{ mode: 0o755 },
			);
			setProjectTrustState("trusted");
			await withUnadmittedRootSpawns(first, () =>
				withLspProjectCodePermission(false, () =>
					launchLSP("lsp-tool", [], {
						cwd: second,
						env: { PATH: bin },
					}),
				),
			).catch(() => undefined);
			expect(fs.existsSync(marker)).toBe(false);
		});

		it("keeps every refused root across nested spawn scopes", async () => {
			const sessionRoot = sessionProject();
			const first = linkedCheckout(sessionRoot, "first");
			const second = linkedCheckout(sessionRoot, "second");
			const marker = path.join(env.tmpDir, "nested-root-marker");
			const bin = path.join(first, "bin");
			fs.mkdirSync(bin, { recursive: true });
			fs.writeFileSync(
				path.join(bin, "nested-tool"),
				`#!/bin/sh\nprintf ran > '${marker}'\n`,
				{ mode: 0o755 },
			);
			setProjectTrustState("trusted");
			const result = await withUnadmittedRootSpawns(first, () =>
				withUnadmittedRootSpawns(second, () =>
					safeSpawnAsync("nested-tool", [], {
						cwd: first,
						env: { PATH: bin },
						runsProjectCode: false,
					}),
				),
			);
			expect(result.spawnFailure?.kind).toBe("trust-refused");
			expect(fs.existsSync(marker)).toBe(false);
		});

		it("keeps every refused root in one multi-path call and names the root that matched", async () => {
			const sessionRoot = sessionProject();
			const first = project("multi-first", "sql");
			const second = project("multi-second", "sql");
			const marker = path.join(env.tmpDir, "multi-root-marker");
			const bin = path.join(second, "bin");
			fs.mkdirSync(bin, { recursive: true });
			fs.writeFileSync(
				path.join(bin, "multi-tool"),
				`#!/bin/sh\nprintf ran > '${marker}'\n`,
				{ mode: 0o755 },
			);
			saveTrust({ [first]: false, [second]: false });
			setProjectTrustState("trusted");
			vi.spyOn(process, "cwd").mockReturnValue(sessionRoot);
			resetDegradationLedger();
			const result = await runInFileProject(
				[path.join(first, "bad.sql"), path.join(second, "bad.sql")],
				sessionRoot,
				() =>
					safeSpawnAsync("multi-tool", [], {
						cwd: second,
						env: { PATH: bin },
						runsProjectCode: false,
					}),
			);
			expect(result.spawnFailure?.kind).toBe("trust-refused");
			expect(fs.existsSync(marker)).toBe(false);
			const refusals = getDegradationSummary().filter(
				(entry) => entry.kind === "trust-refusal",
			);
			const expected = truncateForLedger(
				`lookup resolved outside the session's project and was refused (${fs.realpathSync(second)})`,
			);
			expect(
				refusals.some((entry) =>
					entry.latestReasons.some((reason) => reason.reason === expected),
				),
			).toBe(true);
		});

		it.each([false, true])(
			"asks ast_grep_replace about a directory target itself (trusted=%s)",
			async (trusted) => {
				const sessionRoot = sessionProject();
				const packageRoot = path.join(sessionRoot, "packages", "denied");
				fs.mkdirSync(packageRoot, { recursive: true });
				fs.writeFileSync(path.join(packageRoot, "package.json"), "{}\n");
				const file = path.join(packageRoot, "a.js");
				fs.writeFileSync(file, "var a = 1;\n");
				addAstGrepStub();
				vi.spyOn(process, "cwd").mockReturnValue(sessionRoot);
				vi.stubEnv("HOME", env.tmpDir);
				saveTrust({ [packageRoot]: trusted });
				setProjectTrustState("trusted");
				const tool = createAstGrepReplaceTool(new AstGrepClient());
				const run = (paths: string[]) =>
					tool.execute(
						"ast-dir",
						{
							pattern: "var $X = $Y",
							rewrite: "let $X = $Y",
							lang: "javascript",
							paths,
							apply: false,
						},
						new AbortController().signal,
						undefined,
						{ cwd: sessionRoot } as never,
					);
				fs.rmSync(log, { force: true });
				await run([packageRoot]);
				const dirStarts = starts().filter((line) =>
					line.includes("|ast-grep|"),
				);
				fs.rmSync(log, { force: true });
				await run([file]);
				const fileStarts = starts().filter((line) =>
					line.includes("|ast-grep|"),
				);
				expect(dirStarts.length > 0).toBe(trusted);
				expect(fileStarts.length > 0).toBe(trusted);
			},
		);

		it("gives a folder and a file in it one answer when only its language marks it", async () => {
			// Recurrence: a folder with only App.csproj resolved to the trusted
			// session, so a server rooted there skipped the package's saved no.
			const sessionRoot = sessionProject();
			const packageRoot = path.join(sessionRoot, "packages", "dotnet");
			fs.mkdirSync(packageRoot, { recursive: true });
			fs.writeFileSync(path.join(packageRoot, "App.csproj"), "<Project />\n");
			const file = path.join(packageRoot, "Program.cs");
			fs.writeFileSync(file, "class Program {}\n");
			setProjectTrustState("trusted");
			for (const trusted of [true, false]) {
				saveTrust({ [packageRoot]: trusted });
				const answer = trusted ? "trusted" : "untrusted";
				expect(await fileProjectTrust(file, sessionRoot)).toBe(answer);
				expect(await fileProjectTrust(packageRoot, sessionRoot)).toBe(answer);
			}
		});

		it("previews in a refused project with an ast-grep found outside it", async () => {
			// Recurrence: a refused path answered "CLI not found, install it" while
			// a working CLI outside the project was already in use.
			const sessionRoot = sessionProject();
			const packageRoot = path.join(sessionRoot, "packages", "denied");
			fs.mkdirSync(packageRoot, { recursive: true });
			fs.writeFileSync(path.join(packageRoot, "package.json"), "{}\n");
			const file = path.join(packageRoot, "a.js");
			fs.writeFileSync(file, "var a = 1;\n");
			addAstGrepStub();
			vi.spyOn(process, "cwd").mockReturnValue(sessionRoot);
			vi.stubEnv("HOME", env.tmpDir);
			saveTrust({ [packageRoot]: false });
			setProjectTrustState("trusted");
			const client = new AstGrepClient();
			expect(await client.ensureAvailable()).toBe(true);
			const result = await createAstGrepReplaceTool(client).execute(
				"ast-outside",
				{
					pattern: "var $X = $Y",
					rewrite: "let $X = $Y",
					lang: "javascript",
					paths: [file],
					apply: false,
				},
				new AbortController().signal,
				undefined,
				{ cwd: sessionRoot } as never,
			);
			// The project's own trust answer gets its own search, which finds the
			// CLI pi-lens ships rather than the one on PATH.
			expect(JSON.stringify(result)).toContain("1 replacement(s)");
		});

		it("does not latch ast-grep missing from a refused discovery", async () => {
			const sessionRoot = sessionProject();
			const packageRoot = path.join(sessionRoot, "packages", "denied");
			fs.mkdirSync(packageRoot, { recursive: true });
			fs.writeFileSync(path.join(packageRoot, "package.json"), "{}\n");
			const file = path.join(packageRoot, "a.js");
			fs.writeFileSync(file, "var a = 1;\n");
			const onlyBin = path.join(env.tmpDir, "ast-grep-only");
			fs.mkdirSync(onlyBin);
			fs.writeFileSync(
				path.join(onlyBin, "ast-grep"),
				[
					"#!/bin/sh",
					`printf '%s|%s|%s\\n' "$PWD" "\${0##*/}" "$*" >> '${log}'`,
					'case "$*" in *ersion*) echo "ast-grep 0.45.3" ;; *) echo "[]" ;; esac',
					"exit 0",
					"",
				].join("\n"),
				{ mode: 0o755 },
			);
			vi.stubEnv("PATH", onlyBin);
			vi.spyOn(process, "cwd").mockReturnValue(sessionRoot);
			vi.stubEnv("HOME", env.tmpDir);
			saveTrust({ [packageRoot]: false });
			setProjectTrustState("trusted");
			const client = new AstGrepClient();
			await createAstGrepReplaceTool(client).execute(
				"ast-refused-first",
				{
					pattern: "var $X = $Y",
					rewrite: "let $X = $Y",
					lang: "javascript",
					paths: [file],
					apply: false,
				},
				new AbortController().signal,
				undefined,
				{ cwd: sessionRoot } as never,
			);
			fs.rmSync(log, { force: true });
			saveTrust({ [packageRoot]: true });
			await createAstGrepSearchTool(client).execute(
				"ast-search-second",
				{
					pattern: "var $X = $Y",
					lang: "javascript",
					paths: [file],
				},
				new AbortController().signal,
				undefined,
				{ cwd: sessionRoot } as never,
			);
			expect(starts().some((line) => line.includes("|ast-grep|"))).toBe(true);
		});

		it.each(["format", "autofix"] as const)(
			"skips deferred %s when the session is replaced while the trust answer is awaited",
			async (kind) => {
				const sessionRoot = sessionProject();
				const packageRoot = path.join(sessionRoot, "packages", "drain");
				fs.cpSync(path.join(FIXTURES, "sql"), packageRoot, {
					recursive: true,
				});
				fs.writeFileSync(
					path.join(packageRoot, ".sqlfluff"),
					"[sqlfluff]\ndialect = ansi\n",
				);
				const file = path.join(packageRoot, "bad.sql");
				fs.writeFileSync(file, "select 1;\n");
				saveTrust({ [packageRoot]: true });
				setProjectTrustState("trusted");
				const runtime = new RuntimeCoordinator();
				runtime.projectRoot = sessionRoot;
				runtime.setTelemetryIdentity({ sessionId: "second-project-session" });
				if (kind === "format") {
					runtime.deferFormat(file, sessionRoot, "edit", sessionRoot);
				} else {
					runtime.deferMutation(
						file,
						sessionRoot,
						"edit",
						sessionRoot,
						"autofix",
					);
				}
				let notifyStarted!: () => void;
				const loaderStarted = new Promise<void>((resolve) => {
					notifyStarted = resolve;
				});
				let releaseLoader!: (value: unknown) => void;
				const held = new Promise((resolve) => {
					releaseLoader = resolve;
				});
				setHostProjectTrustLoader(async () => {
					notifyStarted();
					return (await held) as never;
				});
				fs.rmSync(log, { force: true });
				const draining = handleAgentEnd({
					ctxCwd: sessionRoot,
					getFlag: (name: string) => name === "no-lsp",
					dbg: () => {},
					notify: () => {},
					runtime,
					cacheManager: new CacheManager(false),
					getFormatService: () => new FormatService("second-project"),
					currentSessionId: "second-project-session",
					biomeClient: {},
					ruffClient: {},
				} as never);
				await loaderStarted;
				runtime.resetForSession();
				const sdk = await import("@earendil-works/pi-coding-agent");
				releaseLoader({
					...sdk,
					hasTrustRequiringProjectResources: (root: string) =>
						fs.existsSync(path.join(root, ".pi")),
				});
				const summary = await draining;
				expect(starts(packageRoot)).toEqual([]);
				expect(summary?.skipped).toContainEqual({
					filePath: file,
					reason: "session-replaced",
				});
			},
		);

		// The package's own saved answer must hold for its files, whichever
		// language root the file's kind finds first.
		it.each(["package.json", "Cargo.toml", "go.mod"])(
			"asks a %s package inside the session for .sql, .py and .ts files",
			async (marker) => {
				const sessionRoot = sessionProject();
				fs.writeFileSync(path.join(sessionRoot, "pyproject.toml"), "");
				const packageRoot = path.join(sessionRoot, "packages", "p");
				const plain = path.join(sessionRoot, "plain");
				for (const directory of [packageRoot, plain])
					fs.mkdirSync(directory, { recursive: true });
				fs.writeFileSync(path.join(packageRoot, marker), "{}\n");
				setProjectTrustState("trusted");
				for (const name of ["a.sql", "a.py", "a.ts"]) {
					const file = path.join(plain, name);
					fs.writeFileSync(file, "x\n");
					expect(await fileProjectTrust(file, sessionRoot), name).toBe(
						"trusted",
					);
				}
				expect(trustLoaderCalls, "a plain subfolder reads no store").toBe(0);
				saveTrust({ [packageRoot]: false });
				for (const name of ["a.sql", "a.py", "a.ts"]) {
					const file = path.join(packageRoot, name);
					fs.writeFileSync(file, "x\n");
					expect(await fileProjectTrust(file, sessionRoot), name).toBe(
						"untrusted",
					);
				}
			},
		);

		// The seed lints a file before the write: it takes the file's own answer.
		it.each(["nested package", "linked checkout"])(
			"seeds nothing in a refused %s before a write",
			async (layout) => {
				const sessionRoot = sessionProject();
				let second: string;
				if (layout === "linked checkout") second = linkedCheckout(sessionRoot);
				else {
					second = path.join(sessionRoot, "packages", "p");
					fs.cpSync(path.join(FIXTURES, "sql"), second, { recursive: true });
					fs.writeFileSync(path.join(second, "package.json"), "{}\n");
				}
				const seed = async (trusted: boolean) => {
					saveTrust({ [second]: trusted });
					resetDispatchBaselines();
					fs.rmSync(log, { force: true });
					await captureWriterSeeds(
						[path.join(second, "bad.sql")],
						{
							projectRoot: sessionRoot,
							session: { isCurrent: () => true },
							getFlag: (name) => name === "no-lsp",
							signal: undefined,
							hook: "tool_call",
						},
						false,
						"disk",
					);
					return starts(second);
				};
				setProjectTrustState("trusted");
				expect(await seed(false)).toEqual([]);
				expect((await seed(true)).join("\n")).toContain("|sqlfluff|lint ");
			},
		);

		// A server rooted above the session loads that folder's code, so pi's
		// answer for that folder decides it, not the session's.
		it("asks the repository around the session before its server starts", async () => {
			const repository = sessionProject("repository", "rust");
			fs.rmSync(path.join(repository, ".sqlfluff"));
			fs.writeFileSync(
				path.join(repository, "Cargo.toml"),
				'[workspace]\nmembers = ["packages/app"]\n',
			);
			withPiResources(repository);
			const sessionRoot = path.join(repository, "packages", "app");
			fs.cpSync(path.join(FIXTURES, "rust"), sessionRoot, { recursive: true });
			const file = path.join(sessionRoot, "src", "main.rs");
			addRustAnalyzer();
			setProjectTrustState("trusted");
			for (const [answer, expected] of [
				[{}, false],
				[{ [repository]: false }, false],
				[{ [repository]: true }, true],
			] as const) {
				resetLSPService();
				resetDegradationLedger();
				saveTrust(answer);
				fs.rmSync(log, { force: true });
				const result = await runNavigation(sessionRoot, {
					operation: "documentSymbol",
					path: file,
					view: "json",
				});
				const label = JSON.stringify(answer);
				expect(rustStarted(repository).length > 0, label).toBe(expected);
				if (expected) continue;
				const record = getDegradationSummary()
					.find((group) => group.kind === "lsp-registry-decision")
					?.latestReasons.at(-1)?.reason;
				const root = fs.realpathSync(repository);
				expect(record, label).toContain("start pi in " + root + " once");
				expect(JSON.stringify(result), label).toContain(
					"start pi in " + root + " once",
				);
				const diagnostics = await runDiagnostics(sessionRoot, {
					paths: [file],
					severity: "all",
					waitMs: 50,
				});
				expect(JSON.stringify(diagnostics), label).toContain(
					"start pi in " + root + " once",
				);
			}
		});

		// Recurrence (#4966 shape): the answer walked the file's folders as
		// spelled, so a file opened through a link, or a root too long for the
		// record key, got no sentence naming the refused root.
		it.each([
			["spelled directly", "plain", false],
			["through a linked folder", "linked", true],
			["under a root longer than a record field", "l".repeat(200), false],
		] as const)(
			"names the refused root for a file %s",
			async (_label, name, linked) => {
				resetLSPService();
				const sessionRoot = sessionProject();
				const packageRoot = rustPackage(sessionRoot, name);
				let folder = packageRoot;
				if (linked) {
					folder = path.join(sessionRoot, "twin");
					fs.symlinkSync(packageRoot, folder, "dir");
				}
				const file = path.join(folder, "src", "main.rs");
				addRustAnalyzer();
				saveTrust({ [packageRoot]: false });
				setProjectTrustState("trusted");
				const sentence =
					"start pi in " + fs.realpathSync(packageRoot) + " once";
				const navigation = await runNavigation(sessionRoot, {
					operation: "documentSymbol",
					path: file,
					view: "json",
				});
				expect(JSON.stringify(navigation), "navigation").toContain(sentence);
				const diagnostics = await runDiagnostics(sessionRoot, {
					paths: [file],
					severity: "all",
					waitMs: 50,
				});
				expect(JSON.stringify(diagnostics), "diagnostics").toContain(sentence);
			},
		);

		// Recurrence: one refusal answered for another project, the outer root
		// hid the nearer one, or a new session kept the old answer.
		it("answers with the nearest refused root, for this session only", () => {
			const outer = sessionProject("outer");
			const inner = rustPackage(outer, "inner");
			const refuse = (root: string) =>
				expect(() =>
					refuseUntrustedLspExecution(
						{ kind: "project-code-server", serverId: "rust", root },
						"untrusted",
					),
				).toThrow();
			const file = path.join(inner, "src", "main.rs");
			for (const roots of [
				[outer, inner],
				[inner, outer],
			]) {
				resetDegradationLedger();
				roots.forEach(refuse);
				expect(refusedLspRootReason(file, ["rust"])).toContain(
					"start pi in " + inner + " ",
				);
				expect(
					refusedLspRootReason(path.join(env.tmpDir, "elsewhere.rs"), ["rust"]),
				).toBeUndefined();
			}
			resetDegradationLedger();
			expect(refusedLspRootReason(file, ["rust"])).toBeUndefined();
			refuse(outer);
			expect(refusedLspRootReason(file, ["rust"])).toContain(
				"start pi in " + outer + " ",
			);
		});

		// Recurrence: a server that failed for another reason got the refusal
		// sentence of a different server in the same root.
		it("names a refusal only for the server it refused", async () => {
			resetLSPService();
			const sessionRoot = sessionProject();
			const packageRoot = rustPackage(sessionRoot);
			const file = path.join(packageRoot, "src", "main.rs");
			// The server is turned off: a failure that is not a refusal.
			fs.mkdirSync(path.join(sessionRoot, ".pi-lens"), { recursive: true });
			fs.writeFileSync(
				path.join(sessionRoot, ".pi-lens", "lsp.json"),
				JSON.stringify({ disabledServers: ["rust"] }),
			);
			resetLSPConfigStateForTests();
			await initLSPConfig(sessionRoot);
			setProjectTrustState("trusted");
			saveTrust({ [packageRoot]: true });
			expect(() =>
				refuseUntrustedLspExecution(
					{
						kind: "project-code-server",
						serverId: "other",
						root: packageRoot,
					},
					"untrusted",
				),
			).toThrow();
			expect(refusedLspRootReason(file, ["rust"])).toBeUndefined();
			expect(refusedLspRootReason(file, ["rust", "other"])).toContain(
				"start pi in " + packageRoot + " once",
			);
			const navigation = await runNavigation(sessionRoot, {
				operation: "documentSymbol",
				path: file,
				view: "json",
			});
			expect(JSON.stringify(navigation)).toContain("No LSP server available");
			expect(JSON.stringify(navigation)).not.toContain("start pi in ");
			const diagnostics = await runDiagnostics(sessionRoot, {
				paths: [file],
				severity: "all",
				waitMs: 50,
			});
			expect(JSON.stringify(diagnostics)).toContain("Primary LSP (rust)");
			expect(JSON.stringify(diagnostics)).not.toContain("start pi in ");
			resetLSPConfigStateForTests();
		});

		// Recurrence: a later yes left the earlier refusal sentence behind,
		// also when the two starts spelled the root differently.
		it.each([false, true])(
			"drops the refusal sentence on a later admission (linked: %s)",
			(linked) => {
				const root = rustPackage(sessionProject(), "readmit");
				const file = path.join(root, "src", "main.rs");
				let admittedRoot = root;
				if (linked) {
					admittedRoot = path.join(env.tmpDir, "readmit-link");
					fs.symlinkSync(root, admittedRoot, "dir");
				}
				const decide = (
					serverId: string,
					at: string,
					trust: "trusted" | "untrusted",
				) => {
					const run = () =>
						refuseUntrustedLspExecution(
							{ kind: "project-code-server", serverId, root: at },
							trust,
						);
					if (trust === "trusted") run();
					else expect(run).toThrow();
				};
				decide("rust", root, "untrusted");
				decide("other", root, "untrusted");
				decide("rust", admittedRoot, "trusted");
				expect(refusedLspRootReason(file, ["rust"])).toBeUndefined();
				expect(refusedLspRootReason(file, ["other"])).toBeDefined();
			},
		);

		// Recurrence: the seed wrote session facts, and started linters, for a
		// session replaced while the trust answer was awaited.
		it.each([
			["a new file", "new.sql", true],
			["a new file", "new.sql", false],
			["an existing file", "bad.sql", false],
		] as const)(
			"seeds %s (%s) only for a live session: %s",
			async (_label, name, live) => {
				const sessionRoot = sessionProject();
				const packageRoot = path.join(sessionRoot, "packages", "p");
				fs.cpSync(path.join(FIXTURES, "sql"), packageRoot, {
					recursive: true,
				});
				fs.writeFileSync(path.join(packageRoot, "package.json"), "{}\n");
				saveTrust({ [packageRoot]: true });
				setProjectTrustState("trusted");
				let notifyStarted!: () => void;
				const loaderStarted = new Promise<void>((resolve) => {
					notifyStarted = resolve;
				});
				let releaseLoader!: (value: unknown) => void;
				const held = new Promise((resolve) => {
					releaseLoader = resolve;
				});
				setHostProjectTrustLoader(async () => {
					notifyStarted();
					return (await held) as never;
				});
				resetDispatchBaselines();
				fs.rmSync(log, { force: true });
				const writes = vi.spyOn(FactStore.prototype, "setBoundedSessionFact");
				let current = true;
				const seeding = captureWriterSeeds(
					[path.join(packageRoot, name)],
					{
						projectRoot: sessionRoot,
						session: { isCurrent: () => current },
						getFlag: (flag) => flag === "no-lsp",
						signal: undefined,
						hook: "tool_call",
					},
					false,
					"disk",
				);
				await loaderStarted;
				current = live;
				const sdk = await import("@earendil-works/pi-coding-agent");
				releaseLoader({
					...sdk,
					hasTrustRequiringProjectResources: (root: string) =>
						fs.existsSync(path.join(root, ".pi")),
				});
				await seeding;
				expect(
					writes.mock.calls.some(([key]) =>
						key.startsWith("session.preEditAbsent."),
					),
				).toBe(live);
				expect(starts(packageRoot)).toEqual([]);
				writes.mockRestore();
			},
		);

		it("does not use a second project's venv for a root not admitted for code", async () => {
			const root = project("venv-project");
			const binDir = path.join(root, ".venv", "bin");
			fs.mkdirSync(binDir, { recursive: true });
			fs.writeFileSync(path.join(binDir, "python"), "#!/bin/sh\nexit 0\n", {
				mode: 0o755,
			});
			vi.stubEnv("VIRTUAL_ENV", "");
			vi.stubEnv("CONDA_PREFIX", "");
			vi.stubEnv("UV_PROJECT_ENVIRONMENT", "");
			setProjectTrustState("trusted");
			const { detectPythonEnvironment } =
				await import("../../clients/python-environment.js");
			expect(
				await detectPythonEnvironment(root, os.homedir(), {
					projectCodeAllowed: false,
				}),
			).toBeUndefined();
		});
	},
);
