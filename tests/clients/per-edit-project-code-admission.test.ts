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
import { runInFileProject } from "../../clients/project-code-admission.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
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
import { gitFixtureSpawnAsync } from "../support/git-fixture-env.js";
import { assertNonEmptyScan } from "../support/sweep-kit.js";
import { AstGrepClient } from "../../clients/ast-grep-client.js";
import { createAstGrepOutlineTool } from "../../tools/ast-grep-outline.js";
import { createAstGrepReplaceTool } from "../../tools/ast-grep-replace.js";
import { createAstGrepSearchTool } from "../../tools/ast-grep-search.js";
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
		fs.writeFileSync(
			path.join(env.tmpDir, "bin", "npx"),
			'#!/bin/sh\necho "$*" >> \'' + log + "'\necho 'ast-grep 0.45.3'\n",
		);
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
		fs.cpSync(path.join(FIXTURES, "css"), root, { recursive: true });
		fs.rmSync(path.join(root, "package.json"), { force: true });
		setProjectTrustState("trusted");
		vi.stubEnv("HOME", env.tmpDir);
		await analyzeFile(path.join(root, "bad.css"), project("workspace"), {
			flags: { "no-lsp": true },
		});
		expect(starts().at(-1)).toContain("|stylelint|--formatter json ");
		expect(refusedRunners().flat()).toEqual([]);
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
