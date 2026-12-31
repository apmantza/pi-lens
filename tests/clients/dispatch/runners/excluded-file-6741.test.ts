/**
 * #6741, #6744: a tool that did not read the file must not read as checked and
 * clean. Recurrence: pyright, golangci-lint, credo, trivy, typos and swiftlint
 * answered a file the project's config excludes with an empty report that
 * pi-lens delivered as clean, and a `.prisma` edit with no prisma fell to
 * `npx --no prisma`. The outputs below were captured from the real tools
 * (pyright 1.1.414, golangci-lint 2.16.0, trivy 0.77.0, typos 1.53.0,
 * swiftlint 0.65.1, credo 1.7.12); only the spawn and the binary lookup are
 * doubled.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";

const { safeSpawnAsync } = vi.hoisted(() => ({ safeSpawnAsync: vi.fn() }));

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));

type Answer = { status: number; stdout?: string; stderr?: string };
const answer = ({ status, stdout = "", stderr = "" }: Answer) => ({
	error: null,
	status,
	stdout,
	stderr,
});

let env: ReturnType<typeof setupTestEnvironment>;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-6741-");
	safeSpawnAsync.mockReset();
});

afterEach(() => {
	vi.unstubAllEnvs();
	env.cleanup();
});

/** Answer the run with `first`, and a second question with `second`. */
function tool(first: Answer, second?: Answer) {
	safeSpawnAsync.mockImplementation(
		async (_cmd: string, args: string[] = []) => {
			if (args.includes("--version")) return answer({ status: 0 });
			const asked = args.includes("--files") || args[1] === "info";
			return answer(asked && second ? second : first);
		},
	);
}

async function run(
	runner: string,
	file: string,
	kind: string,
	files: Record<string, string> = {},
) {
	for (const [name, content] of Object.entries({ [file]: "x\n", ...files })) {
		const target = path.join(env.tmpDir, name);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content);
	}
	const mod = await import(`../../../../clients/dispatch/runners/${runner}.js`);
	return mod.default.run(
		makeRunnerCtx(path.join(env.tmpDir, file), env.tmpDir, {
			kind: kind as never,
			pi: { getFlag: (flag: string) => flag === "no-lsp" } as never,
		}),
	);
}

const workArgs = () =>
	safeSpawnAsync.mock.calls
		.map(([, args]) => args as string[])
		.filter((args) => !args.includes("--version"));

const excluded = { status: "skipped", skipReason: "no-files-matched" };
const unconfirmed = { status: "skipped", skipReason: "read-unconfirmed" };
const clean = { status: "succeeded", diagnostics: [] };

describe("pyright (#6741)", () => {
	const report = (filesAnalyzed: number) => ({
		status: 0,
		stdout: JSON.stringify({
			version: "1.1.414",
			generalDiagnostics: [],
			summary: { filesAnalyzed, errorCount: 0 },
		}),
	});

	it("reads filesAnalyzed: 0 as not checked", async () => {
		tool(report(0));
		expect(await run("pyright", "a.py", "python")).toMatchObject(excluded);
	});

	it("reads an analysed file with no finding as clean", async () => {
		tool(report(1));
		expect(await run("pyright", "a.py", "python")).toMatchObject(clean);
	});

	// Recurrence: a report that names no file count read as an analysed one.
	it("does not say clean when the report names no file count", async () => {
		tool({ status: 0, stdout: '{"generalDiagnostics":[]}' });
		expect(await run("pyright", "a.py", "python")).toMatchObject(unconfirmed);
	});

	it("keeps the findings of a report with no file count", async () => {
		tool({
			status: 1,
			stdout: JSON.stringify({
				generalDiagnostics: [
					{ file: "a.py", severity: "error", message: "boom" },
				],
			}),
		});
		expect(await run("pyright", "a.py", "python")).toMatchObject({
			status: "failed",
			diagnostics: [expect.objectContaining({ severity: "error" })],
		});
	});
});

describe("trivy config (#6741)", () => {
	// A file `skip-files` covers: no `Results` key at all.
	const skippedFile = {
		status: 0,
		stdout: '{"SchemaVersion":2,"ArtifactType":"filesystem"}',
	};
	const passed = {
		status: 0,
		stdout: JSON.stringify({
			SchemaVersion: 2,
			Results: [{ Target: "a.tf", MisconfSummary: { Successes: 1 } }],
		}),
	};

	const consent = {
		".pi-lens.json": JSON.stringify({ trivy: { enabled: true } }),
	};

	it("reads a report with no Results as not checked", async () => {
		tool(skippedFile);
		expect(
			await run("trivy-config", "a.tf", "terraform", consent),
		).toMatchObject(excluded);
	});

	it("reads a result with no misconfiguration as clean", async () => {
		tool(passed);
		expect(
			await run("trivy-config", "a.tf", "terraform", consent),
		).toMatchObject(clean);
	});
});

describe("typos (#6741)", () => {
	const silent = { status: 0 };

	it("passes --force-exclude and reads an unlisted file as not checked", async () => {
		tool(silent, silent);
		expect(await run("spellcheck", "a.md", "markdown")).toMatchObject(excluded);
		expect(workArgs().map((args) => args.slice(0, -1))).toEqual([
			["--format", "json", "--force-exclude", "--"],
			["--files", "--force-exclude", "--"],
		]);
	});

	// Recurrence: typos matches an anchored `extend-exclude` (`docs/**`) only
	// against a relative path, so an absolute one read the excluded file.
	it("names the file relative to the run directory and maps findings back", async () => {
		const relative = path.join("docs", "skip.md");
		tool({
			status: 2,
			stdout: `${JSON.stringify({ type: "typo", path: relative, line_num: 1, typo: "teh", corrections: ["the"] })}\n`,
		});
		const verdict = await run("spellcheck", relative, "markdown", {
			"typos.toml": "",
		});
		expect(workArgs()[0]?.at(-1)).toBe(relative);
		expect(verdict.diagnostics).toEqual([
			expect.objectContaining({ filePath: path.join(env.tmpDir, relative) }),
		]);
	});

	// typos before 1.16.18 has no --force-exclude and exits 64.
	it("does not say clean when typos refuses the flag", async () => {
		tool({
			status: 64,
			stderr: "error: unexpected argument '--force-exclude' found\n",
		});
		const verdict = await run("spellcheck", "a.md", "markdown");
		expect(verdict.status).toBe("skipped");
		expect(verdict.diagnostics).toEqual([]);
	});

	it("reads a listed file as clean", async () => {
		tool(silent, { status: 0, stdout: "a.md\n" });
		expect(await run("spellcheck", "a.md", "markdown")).toMatchObject(clean);
	});

	it("does not say clean when the file list cannot be read", async () => {
		tool(silent, { status: 1, stderr: "boom" });
		expect(await run("spellcheck", "a.md", "markdown")).toMatchObject(
			unconfirmed,
		);
	});
});

describe("swiftlint (#6741)", () => {
	const nothing = {
		status: 1,
		stderr:
			"Linting Swift files at paths a.swift\nError: No lintable files found at paths: 'a.swift'\n",
	};

	it("passes --force-exclude and reads nothing lintable as not checked", async () => {
		tool(nothing);
		expect(await run("swiftlint", "a.swift", "swift")).toMatchObject(excluded);
		expect(workArgs()[0]).toContain("--force-exclude");
	});

	// SwiftLint before 0.25.1 has no --force-exclude.
	it("does not say clean when swiftlint refuses the flag", async () => {
		tool({ status: 64, stderr: "Error: Unknown option '--force-exclude'\n" });
		const verdict = await run("swiftlint", "a.swift", "swift");
		expect(verdict.status).not.toBe("succeeded");
		expect(
			verdict.diagnostics.filter((d: { rule?: string }) => d.rule),
		).toEqual([]);
	});

	it("keeps another exit-1 failure with no report a failure", async () => {
		tool({ status: 1, stderr: "Error: could not read configuration\n" });
		expect((await run("swiftlint", "a.swift", "swift")).skipReason).not.toBe(
			"no-files-matched",
		);
	});
});

describe("credo (#6741)", () => {
	const project = {
		"mix.exs": "defmodule P.MixProject do\nend\n",
	};
	const noIssues = { status: 0, stdout: '{"issues":[]}' };
	const listed = (files: string[]) => ({
		status: 0,
		stdout: JSON.stringify({ config: { files } }),
	});

	it("reads a file credo info does not list as not checked", async () => {
		tool(noIssues, listed([]));
		expect(await run("credo", "lib/a.ex", "elixir", project)).toMatchObject(
			excluded,
		);
		const question = workArgs()[1];
		expect(question.slice(0, 5)).toEqual([
			"credo",
			"info",
			"--verbose",
			"--format",
			"json",
		]);
		expect(question).toContain("--config-file");
		expect(safeSpawnAsync.mock.calls.at(-1)?.[2]).toMatchObject({
			cooldown: false,
		});
	});

	it("reads a listed file as clean", async () => {
		tool(noIssues, listed(["lib/a.ex"]));
		expect(await run("credo", "lib/a.ex", "elixir", project)).toMatchObject(
			clean,
		);
	});

	it("does not say clean when credo info answers no file list", async () => {
		tool(noIssues, { status: 0, stdout: "{}" });
		expect(await run("credo", "lib/a.ex", "elixir", project)).toMatchObject(
			unconfirmed,
		);
	});
});

describe("golangci-lint (#6741)", () => {
	const project = { ".golangci.yml": 'version: "2"\n' };
	const stat = (io: string) =>
		`level=info msg="[runner] Processors filtering stat (in/out): cgo: 1/1, exclusion_paths: ${io}, sort_results: 0/0"\n`;
	const none = (stderr: string) => ({
		status: 0,
		stdout: '{"Issues":[]}',
		stderr,
	});

	it("reads findings the path exclusions dropped as not checked", async () => {
		tool(none(stat("1/0")));
		expect(await run("golangci-lint", "a.go", "go", project)).toMatchObject(
			excluded,
		);
		expect(workArgs().find((args) => args[0] === "run")).toContain("-v");
	});

	it("reads a run that dropped nothing as clean", async () => {
		tool(none(stat("1/1")));
		expect(await run("golangci-lint", "a.go", "go", project)).toMatchObject(
			clean,
		);
	});

	it("keeps the -v log out of the parsed output", async () => {
		// A run that printed only the log wrote no report: not a parse error.
		tool({
			status: 3,
			stderr: 'level=info msg="golangci-lint has version 2.16.0"\n',
		});
		const verdict = await run("golangci-lint", "a.go", "go", project);
		expect(verdict.status).toBe("skipped");
	});
});

// Recurrence (#6775): given one file of a package, golangci-lint 2.16.0 said
// only `undefined: <sibling symbol>` and hid the file's real findings. The
// reports below were captured from that version; only the spawn is doubled.
describe("golangci-lint judges the package (#6775)", () => {
	const project = { ".golangci.yml": 'version: "2"\n' };
	const issue = (
		filename: string,
		line: number,
		column: number,
		text: string,
		linter = "errcheck",
	) => ({
		FromLinter: linter,
		Text: text,
		Pos: { Filename: filename, Line: line, Column: column },
	});
	const report = (issues: object[], stderr = "") => ({
		status: issues.length > 0 ? 1 : 0,
		stdout: JSON.stringify({ Issues: issues }),
		stderr,
	});
	const unchecked = "Error return value of `os.Remove` is not checked";
	const brokenSibling = report([
		issue(
			"pkg/lib.go",
			1,
			0,
			": # example.com/m/pkg\npkg/other.go:3:23: undefined: nope",
			"typecheck",
		),
	]);
	const dropped = (io: string) =>
		`level=info msg="[runner] Processors filtering stat (in/out): exclusion_paths: ${io}"\n`;

	/** The package run answers `pkg`, a run of one file answers `alone`. */
	function golangci(pkg: Answer, alone: Answer = pkg, ignored = "") {
		safeSpawnAsync.mockImplementation(
			async (_cmd: string, args: string[] = []) => {
				if (args[0] === "list") return answer({ status: 0, stdout: ignored });
				if (args[0] !== "run") return answer({ status: 0 });
				return answer(args.at(-1)?.endsWith(".go") ? alone : pkg);
			},
		);
	}
	const linted = () =>
		workArgs()
			.filter((args) => args[0] === "run")
			.map((args) => args.at(-1));
	const lint = (file = "pkg/lib.go", files: Record<string, string> = {}) =>
		run("golangci-lint", file, "go", { ...project, ...files });

	it("hands the file's package over and keeps only this file's findings", async () => {
		golangci(
			report([
				issue("pkg/lib.go", 6, 11, unchecked),
				issue("pkg/other.go", 6, 11, unchecked),
			]),
		);
		const verdict = await lint();
		expect(linted()).toEqual(["./pkg"]);
		expect(verdict.diagnostics).toEqual([
			expect.objectContaining({ line: 6, rule: "errcheck" }),
		]);
	});

	it("reads a file whose only findings are a sibling's as clean", async () => {
		golangci(report([issue("pkg/other.go", 6, 11, unchecked)]));
		expect(
			await lint("pkg/lib.go", { "pkg/other.go": "package pkg\n" }),
		).toMatchObject(clean);
	});

	it("never reads a file of a package that does not build as clean", async () => {
		golangci(brokenSibling);
		expect(await lint()).toMatchObject({
			status: "skipped",
			skipReason: "build-failed",
		});
	});

	it("puts a compile error on the file and line the compiler names", async () => {
		golangci(brokenSibling);
		const verdict = await lint("pkg/other.go", {
			"pkg/lib.go": "package pkg\n",
		});
		expect(verdict.diagnostics).toEqual([
			expect.objectContaining({
				line: 3,
				column: 23,
				message: "typecheck: undefined: nope",
			}),
		]);
	});

	it("reads a clean file beside an excluded sibling as checked", async () => {
		golangci(report([], dropped("2/0")), report([]));
		expect(await lint()).toMatchObject(clean);
		expect(linted()).toEqual(["./pkg", expect.stringMatching(/lib\.go$/)]);
	});

	it("reads an excluded file beside clean siblings as not checked", async () => {
		golangci(report([], dropped("2/0")), report([], dropped("1/0")));
		expect(await lint()).toMatchObject(excluded);
	});

	it("does not say clean when the file alone cannot say", async () => {
		golangci(
			report([], dropped("2/0")),
			report([issue("pkg/lib.go", 6, 12, "undefined: h", "typecheck")]),
		);
		expect(await lint()).toMatchObject(unconfirmed);
	});

	it("does not say clean when the run of the file alone has no report", async () => {
		golangci(report([], dropped("2/0")), { status: 3, stderr: "boom" });
		expect(await lint()).toMatchObject(unconfirmed);
	});

	it("hands over the file itself when the build leaves it out", async () => {
		golangci(report([]), report([]), "x_windows.go\n");
		await lint("pkg/x_windows.go");
		expect(linted()).toEqual([expect.stringMatching(/x_windows\.go$/)]);
	});

	it("does not ask go about a file that no build rule can leave out", async () => {
		golangci(report([]));
		await lint();
		expect(workArgs().filter((args) => args[0] === "list")).toEqual([]);
	});

	it("names no package for a file outside the module", async () => {
		const { goPackageArg } = await import("../../../../clients/go-client.js");
		const root = path.join(env.tmpDir, "mod");
		expect(goPackageArg(root, path.join(env.tmpDir, "out.go"))).toBeUndefined();
		expect(goPackageArg(root, path.join(root, "main.go"))).toBe(".");
		expect(goPackageArg(root, path.join(root, "a", "b", "c.go"))).toBe("./a/b");
	});

	// A copy beside the file is a second declaration to a package run
	// ("F redeclared"), and the disk does not hold the staged bytes.
	it("says it did not judge staged bytes, and lints no copy", async () => {
		golangci(report([]));
		const file = path.join(env.tmpDir, "lib.go");
		fs.writeFileSync(file, "package main\n");
		fs.writeFileSync(path.join(env.tmpDir, ".golangci.yml"), 'version: "2"\n');
		const { collectStagedLaneBlockers } =
			await import("../../../../clients/dispatch/integration.js");
		const result = await collectStagedLaneBlockers(
			file,
			env.tmpDir,
			{ getFlag: () => undefined } as never,
			"package main\n\nfunc main() {}\n",
		);
		expect(result).toMatchObject({
			outcome: "ran",
			unanswered: [
				{
					runnerId: "golangci-lint",
					accepts: "not-on-disk",
					text: "golangci-lint (it checks the whole package on disk, which does not hold these bytes)",
				},
			],
		});
		expect(linted()).toEqual([]);
	});
});

describe("prisma-validate (#6744)", () => {
	it("skips as not-installed and spawns nothing when no prisma is found", async () => {
		// Nothing answers: no copy on PATH, none managed, installs off.
		vi.stubEnv("PATH", env.tmpDir);
		safeSpawnAsync.mockResolvedValue({
			error: new Error("spawn prisma ENOENT"),
			status: null,
			stdout: "",
			stderr: "",
			spawnFailure: { kind: "tool-not-found" },
		});
		expect(
			await run("prisma-validate", "schema.prisma", "prisma"),
		).toMatchObject({ status: "skipped", skipReason: "not-installed" });
		expect(
			safeSpawnAsync.mock.calls.filter(([command]) =>
				String(command).includes("npx"),
			),
		).toEqual([]);
	});

	it("still fails a prisma that starts and prints nothing readable", async () => {
		tool({ status: 1, stderr: "segfault\n" });
		const verdict = await run("prisma-validate", "schema.prisma", "prisma");
		expect(verdict.status).toBe("failed");
	});
});

// The write side of #6741: a file named on the command line is rewritten past
// the tool's own exclusions unless the command says otherwise. Each flag was
// measured on the real tool (the file changed without it, not with it).
describe("a named excluded file is not rewritten (#6741)", () => {
	it.each([
		["ruffFormatter", "--force-exclude"],
		["rubocopFormatter", "--force-exclusion"],
		["standardrbFormatter", "--force-exclusion"],
		["phpCsFixerFormatter", "--path-mode=intersection"],
		["styluaFormatter", "--respect-ignores"],
	])("%s passes %s", async (name, flag) => {
		const formatters = await import("../../../../clients/formatters.js");
		expect(
			formatters[name as keyof typeof formatters] as { command: string[] },
		).toMatchObject({ command: expect.arrayContaining([flag]) });
	});

	// Recurrence: the pre-check counted fixable findings of a file `check --fix`
	// then left alone, and the pipeline reported it autofixed.
	it("ruff reports nothing fixed when the bytes did not change", async () => {
		tool({
			status: 1,
			stdout: JSON.stringify([
				{
					code: "F401",
					message: "unused import",
					filename: path.join(env.tmpDir, "m.py"),
					location: { row: 1, column: 1 },
					end_location: { row: 1, column: 10 },
					fix: { applicability: "safe", edits: [] },
				},
			]),
		});
		const file = path.join(env.tmpDir, "m.py");
		fs.writeFileSync(file, "import os\n");
		const { RuffClient } = await import("../../../../clients/ruff-client.js");
		expect(
			await new RuffClient().fixFileAsync(file, env.tmpDir, "/fake/ruff"),
		).toMatchObject({ changed: false, fixed: 0 });
	});

	it("ruff check --fix passes --force-exclude", async () => {
		tool({ status: 0, stdout: "[]" });
		const file = path.join(env.tmpDir, "a.py");
		fs.writeFileSync(file, "x = 1\n");
		const { RuffClient } = await import("../../../../clients/ruff-client.js");
		await new RuffClient().fixFileAsync(file, env.tmpDir, "/fake/ruff");
		expect(workArgs().find((args) => args.includes("--fix"))).toContain(
			"--force-exclude",
		);
	});
});

// Recurrence: the exclude flag cost the user the formatting they had. StyLua
// before 0.19 rejects --respect-ignores, and php-cs-fixer 3.95.33 refuses
// --path-mode=intersection for a config with no finder. The stderr texts are
// the real tools'.
describe("a refused exclude flag never costs the format (#6741)", () => {
	type Case = readonly [
		"styluaFormatter" | "phpCsFixerFormatter" | "ruffFormatter",
		flag: string,
		file: string,
		config: string,
		stderr: string,
	];
	const cases: readonly Case[] = [
		[
			"styluaFormatter",
			"--respect-ignores",
			"a.lua",
			"stylua.toml",
			"error: Found argument '--respect-ignores' which wasn't expected\n",
		],
		[
			"phpCsFixerFormatter",
			"--path-mode=intersection",
			"a.php",
			".php-cs-fixer.dist.php",
			"Cannot create intersection with not-fully defined Finder in configuration file.\n",
		],
		[
			"ruffFormatter",
			"--force-exclude",
			"a.py",
			"ruff.toml",
			"error: unexpected argument '--force-exclude' found\n",
		],
	];

	/** `flagged` answers a run that carries `flag`; the bare run rewrites. */
	async function format(
		[name, flag, file, config]: Case,
		flagged: () => object,
	) {
		const target = path.join(env.tmpDir, file);
		fs.writeFileSync(target, "x=1\n");
		fs.writeFileSync(path.join(env.tmpDir, config), "\n");
		safeSpawnAsync.mockImplementation(async (_cmd, args: string[] = []) => {
			if (args.includes(flag)) return flagged();
			fs.writeFileSync(target, "x = 1\n");
			return answer({ status: 0 });
		});
		const formatters = await import("../../../../clients/formatters.js");
		const result = await formatters.formatFile(target, {
			...(formatters[
				name
			] as import("../../../../clients/formatters.js").FormatterInfo),
			resolveCommand: undefined,
		});
		return {
			result,
			bytes: fs.readFileSync(target, "utf-8"),
			runs: safeSpawnAsync.mock.calls.length,
		};
	}

	it.each(cases)("%s: formats without %s", async (...row) => {
		const { resetDegradationLedger, getDegradationSummary } =
			await import("../../../../clients/degradation-ledger.js");
		resetDegradationLedger();
		const ran = await format(row, () => answer({ status: 2, stderr: row[4] }));
		expect(ran.result).toMatchObject({ outcome: "formatted" });
		expect(ran.bytes).toBe("x = 1\n");
		expect(ran.runs).toBe(2);
		expect(JSON.stringify(getDegradationSummary())).toContain("formatter-skip");
		expect(JSON.stringify(getDegradationSummary())).toContain(
			`the run with ${row[1]} failed; formatted without it`,
		);
	});

	it.each([
		["an excluded file the flag skips", () => answer({ status: 0 })],
		[
			"a timeout",
			() => ({
				...answer({ status: 0 }),
				status: null,
				error: new Error("timed out"),
				spawnFailure: { kind: "timeout" },
			}),
		],
		[
			"a missing tool",
			() => ({
				...answer({ status: 0 }),
				status: null,
				error: new Error("spawn ENOENT"),
				spawnFailure: { kind: "tool-not-found" },
			}),
		],
	] as const)("does not run again after %s", async (_label, flagged) => {
		const ran = await format(cases[0], flagged);
		expect(ran.runs).toBe(1);
		expect(ran.bytes).toBe("x=1\n");
	});
});
