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

const { safeSpawnAsync, resolveTool, findGlobalBinary } = vi.hoisted(() => ({
	safeSpawnAsync: vi.fn(),
	resolveTool: vi.fn(),
	findGlobalBinary: vi.fn(),
}));

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));
vi.mock("../../../../clients/package-manager.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/package-manager.js")
	>()),
	findGlobalBinary,
}));
vi.mock(
	"../../../../clients/dispatch/runners/utils/runner-helpers.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../../clients/dispatch/runners/utils/runner-helpers.js")
		>()),
		resolveToolCommandWithInstallFallback: resolveTool,
	}),
);
vi.mock("../../../../clients/trivy-client.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/trivy-client.js")
	>()),
	peekTrivyEnabled: () => true,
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
	resolveTool.mockReset().mockResolvedValue("/fake/tool");
	findGlobalBinary.mockReset().mockResolvedValue(undefined);
});

afterEach(() => env.cleanup());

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

	it("reads a report with no Results as not checked", async () => {
		tool(skippedFile);
		expect(await run("trivy-config", "a.tf", "terraform")).toMatchObject(
			excluded,
		);
	});

	it("reads a result with no misconfiguration as clean", async () => {
		tool(passed);
		expect(await run("trivy-config", "a.tf", "terraform")).toMatchObject(clean);
	});
});

describe("typos (#6741)", () => {
	const silent = { status: 0 };

	it("passes --force-exclude and reads an unlisted file as not checked", async () => {
		tool(silent, silent);
		expect(await run("spellcheck", "a.md", "markdown")).toMatchObject(excluded);
		expect(workArgs().map((args) => args.slice(0, -1))).toEqual([
			["--format", "json", "--force-exclude"],
			["--files", "--force-exclude"],
		]);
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
		expect(workArgs()[0]).toContain("-v");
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

describe("prisma-validate (#6744)", () => {
	it("skips as not-installed and spawns nothing when no prisma is found", async () => {
		resolveTool.mockResolvedValue(null);
		tool({ status: 0 });
		expect(
			await run("prisma-validate", "schema.prisma", "prisma"),
		).toMatchObject({ status: "skipped", skipReason: "not-installed" });
		expect(safeSpawnAsync).not.toHaveBeenCalled();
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
