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
	/** The `-v` lines a run writes while it loads packages. */
	const loading =
		'level=info msg="[loader] Go packages loading at mode 8767"\n';
	const tagsLine = (tags: string) =>
		`level=info msg="[loader] Using build tags: [${tags}]"\n`;
	const every = ["lib.go", "other.go"];

	/**
	 * The package run answers `pkg`, a run of one file answers `alone`, and
	 * `go list` names `loaded` as the package's files.
	 */
	function golangci(
		pkg: Answer,
		alone: Answer = pkg,
		loaded: string[] = every,
		{ said = loading, listFails = false, listError = "" } = {},
	) {
		safeSpawnAsync.mockImplementation(
			async (_cmd: string, args: string[] = []) => {
				if (args[0] === "list" && listFails)
					return answer({ status: 1, stderr: "go: cannot load" });
				if (args[0] === "list")
					return answer({
						status: 0,
						stdout: JSON.stringify({
							GoFiles: loaded,
							...(listError && { Error: { Err: listError } }),
						}),
					});
				if (args[0] !== "run") return answer({ status: 0 });
				const given = args.at(-1)?.endsWith(".go") ? alone : pkg;
				return answer({ ...given, stderr: said + (given.stderr ?? "") });
			},
		);
	}
	const linted = () =>
		workArgs()
			.filter((args) => args[0] === "run")
			.map((args) => args.at(-1));
	const listed = () => workArgs().filter((args) => args[0] === "list");
	const itself = (name: string) =>
		expect.stringMatching(new RegExp(`${name.replace(".", "\\.")}$`));
	const lint = (file = "pkg/lib.go", files: Record<string, string> = {}) =>
		run("golangci-lint", file, "go", { ...project, ...files });
	const typecheck = issue("pkg/lib.go", 6, 12, "undefined: h", "typecheck");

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
		expect(linted()).toEqual(["./pkg", itself("lib.go")]);
	});

	it("reads an excluded file beside clean siblings as not checked", async () => {
		golangci(report([], dropped("2/0")), report([], dropped("1/0")));
		expect(await lint()).toMatchObject(excluded);
	});

	it("does not say clean when the file alone cannot say", async () => {
		golangci(report([], dropped("2/0")), report([typecheck]));
		expect(await lint()).toMatchObject(unconfirmed);
	});

	it("does not say clean when the run of the file alone has no report", async () => {
		golangci(report([], dropped("2/0")), { status: 3, stderr: "boom" });
		expect(await lint()).toMatchObject(unconfirmed);
	});

	it("asks no second time when the run of the file alone dropped its findings", async () => {
		golangci(report([]), report([], dropped("1/0")), []);
		expect(await lint()).toMatchObject(excluded);
		expect(linted()).toEqual(["./pkg", itself("lib.go")]);
		expect(listed()).toHaveLength(1);
	});

	// Recurrence (#6781 F1, F5, F6): a file Go did not name as left out was
	// read as covered, and the package run said nothing about it.
	it("hands over the file itself unless go list names it", async () => {
		golangci(report([]), report([issue("pkg/lib.go", 6, 11, unchecked)]), [
			"other.go",
		]);
		const verdict = await lint();
		expect(linted()).toEqual(["./pkg", itself("lib.go")]);
		expect(verdict.diagnostics).toEqual([
			expect.objectContaining({ line: 6, rule: "errcheck" }),
		]);
	});

	it("asks go with the build tags the run says it uses", async () => {
		golangci(report([]), report([]), every, {
			said: loading + tagsLine("integration e2e"),
		});
		await lint();
		expect(listed()[0]).toContain("-tags");
		expect(listed()[0]?.[listed()[0]!.indexOf("-tags") + 1]).toBe(
			"integration,e2e",
		);
	});

	it.each([
		["the run does not say it loaded packages", ""],
		["the tags line has another form", `${loading}Using build tags: a b\n`],
	])("hands over the file when %s", async (_why, said) => {
		golangci(report([]), report([]), every, { said });
		await lint();
		expect(linted()).toEqual(["./pkg", itself("lib.go")]);
		expect(listed()).toEqual([]);
	});

	it("hands over the file when go list fails", async () => {
		golangci(report([]), report([]), every, { listFails: true });
		await lint();
		expect(linted()).toEqual(["./pkg", itself("lib.go")]);
	});

	// Recurrence (#6781 F6): go names the files of a directory it cannot
	// import, and golangci-lint answers its package with that error alone.
	it("hands over the file when go cannot name its directory", async () => {
		golangci(report([]), report([]), every, {
			listError: 'invalid input directory name "-x"',
		});
		await lint();
		expect(linted()).toEqual(["./pkg", itself("lib.go")]);
	});

	// Recurrence (#6781 F2): one broken test package hid every finding.
	it("judges the file alone when a sibling breaks the package", async () => {
		golangci(brokenSibling, report([issue("pkg/lib.go", 6, 11, unchecked)]));
		const verdict = await lint();
		expect(linted()).toEqual(["./pkg", itself("lib.go")]);
		expect(verdict.diagnostics).toEqual([
			expect.objectContaining({ line: 6, rule: "errcheck" }),
		]);
	});

	const sibling = { "pkg/other.go": "package pkg\n" };
	const alone = (text: string, more: object[] = []) =>
		golangci(
			report([]),
			report([issue("pkg/lib.go", 6, 12, text, "typecheck"), ...more]),
			[],
		);

	// Recurrence (#6781 F9): a file linted alone lost its own compile errors,
	// because every typecheck message of such a run was dropped. The messages
	// are go 1.27's, as golangci-lint 2.16.0 printed them.
	it.each([
		'cannot use "s" (untyped string constant) as int value in return statement',
		"expected ')', found '{'",
		"declared and not used: x",
		"undefined: os.Nope",
		"x.foo undefined (type int has no field or method foo)",
		"f.Nope undefined (type *os.File has no field or method Nope)",
		"cannot use f (variable of type *os.File) as I value in variable declaration: *os.File does not implement I (missing method M)",
		"cannot use t (variable of struct type T) as I value in variable declaration: T does not implement I (wrong type for method M)",
		"a wording no go version has used yet",
	])("delivers a lone file's own compile error: %s", async (text) => {
		alone(text);
		const verdict = await lint("pkg/lib.go", sibling);
		expect(verdict).toMatchObject({ status: "succeeded" });
		expect(verdict.diagnostics).toEqual([
			expect.objectContaining({ line: 6, message: `typecheck: ${text}` }),
		]);
	});

	it.each([
		"undefined: h",
		"t.elsewhere undefined (type T has no field or method elsewhere)",
		"t.f undefined (type *T has no field or method f, but does have method F)",
		"k.f undefined (type K[int] has no field or method f)",
		"cannot use t (variable of struct type T) as I value in variable declaration: T does not implement I (missing method M)",
		"T does not satisfy I (missing method M)",
		"impossible type assertion: r.(S)\n\tS does not implement io.Reader (missing method Read)",
		"impossible type switch case: r (variable of interface type io.Reader) cannot have dynamic type S (missing method Read)",
	])(
		"does not judge what a sibling may declare, nor say clean: %s",
		async (text) => {
			alone(text);
			expect(await lint("pkg/lib.go", sibling)).toMatchObject({
				status: "skipped",
				skipReason: "build-failed",
				diagnostics: [],
			});
		},
	);

	it("delivers a finding beside a complaint it cannot judge, as not checked", async () => {
		alone("undefined: h", [issue("pkg/lib.go", 6, 11, unchecked)]);
		expect(await lint("pkg/lib.go", sibling)).toMatchObject({
			status: "skipped",
			skipReason: "build-failed",
			semantic: "warning",
			diagnostics: [expect.objectContaining({ rule: "errcheck" })],
		});
	});

	it("delivers a missing name when no other Go file could declare it", async () => {
		alone("undefined: h");
		expect((await lint()).diagnostics).toEqual([
			expect.objectContaining({ message: "typecheck: undefined: h" }),
		]);
	});

	it("does not judge a lone test file on a name of the tested package", async () => {
		golangci(
			report([]),
			report([
				issue("pkg/lib_test.go", 6, 12, "undefined: lib.Exp", "typecheck"),
			]),
			[],
		);
		expect(await lint("pkg/lib_test.go", sibling)).toMatchObject({
			status: "skipped",
			skipReason: "build-failed",
		});
	});

	// Recurrence (#6781): the assembler names no column (text of 2.16.0), so its
	// error stayed on this file, which was then not linted by itself.
	it("lints the file alone when an assembly sibling breaks the package", async () => {
		const broken =
			': # ex/pkg\npkg/bad.s:1: unrecognized instruction "invalid"\nasm: assembly of pkg/bad.s failed';
		golangci(
			report([issue("pkg/lib.go", 1, 0, broken, "typecheck")]),
			report([issue("pkg/lib.go", 6, 11, unchecked)]),
		);
		expect((await lint()).diagnostics).toEqual([
			expect.objectContaining({ line: 6, rule: "errcheck" }),
		]);
	});

	// Recurrence (#6781): any folder with a leading dot was read as a copy's.
	it("keeps a real embed error of a project folder with a leading dot", async () => {
		const { goErrorUnjudged } =
			await import("../../../../clients/go-client.js");
		const text = "pattern x.txt: no matching files found";
		const file = (dir: string) => path.join(env.tmpDir, dir, "main.go");
		expect(goErrorUnjudged(text, file(".tools"), false)).toBe(false);
		expect(goErrorUnjudged(text, file(".pi-lens-seed-0a1b2c3d"), false)).toBe(
			true,
		);
	});

	// Recurrence (#6781 F4): these guards had no test.
	it.each([
		[
			"a typecheck issue with a column",
			"typecheck",
			4,
			"pkg/lib.go:3:2: in it",
		],
		["another linter's issue at column 0", "lll", 0, "pkg/lib.go:3:2: in it"],
		["a typecheck issue with no compiler line", "typecheck", 0, "broken"],
	])(
		"keeps %s as one finding where it is",
		async (_what, linter, column, text) => {
			golangci(report([issue("pkg/lib.go", 1, column, text, linter)]));
			expect((await lint()).diagnostics).toEqual([
				expect.objectContaining({
					line: 1,
					column,
					message: `${linter}: ${text}`,
				}),
			]);
		},
	);

	it("bounds every spawn by one deadline inside the runner's limit", async () => {
		golangci(report([]));
		const before = Date.now();
		await lint();
		const after = Date.now();
		const deadlines = safeSpawnAsync.mock.calls
			.filter(([, args]) => ["run", "list"].includes((args as string[])[0]!))
			.map(([, , options]) => (options as { deadlineAt: number }).deadlineAt);
		expect(deadlines).toHaveLength(2);
		expect(new Set(deadlines).size).toBe(1);
		expect(deadlines[0]).toBeGreaterThanOrEqual(before + 80_000);
		expect(deadlines[0]).toBeLessThan(after + 90_000);
	});

	it("names no package for a file outside the module", async () => {
		const { goPackageArg } = await import("../../../../clients/go-client.js");
		const root = path.join(env.tmpDir, "mod");
		expect(goPackageArg(root, path.join(env.tmpDir, "out.go"))).toBeUndefined();
		expect(goPackageArg(root, path.join(root, "main.go"))).toBe(".");
		expect(goPackageArg(root, path.join(root, "a", "b", "c.go"))).toBe("./a/b");
	});

	describe("given bytes", () => {
		const at = (...parts: string[]) => path.join(env.tmpDir, "pkg", ...parts);
		const seeds = () =>
			fs.readdirSync(at()).filter((name) => name.includes("pi-lens-seed-"));
		/** What the folder of the copy holds while it is linted. */
		let held: Record<string, string>;
		let beside: string[];

		/** Judge `content` as `name`'s; its run says `texts`. */
		async function staged(
			{ name = "lib.go", texts = [[unchecked]] as string[][], listing = {} },
			files: Record<string, string> = {},
			movedFrom?: string,
		) {
			held = {};
			beside = [];
			const hold = (root: string, under = "") => {
				for (const one of fs.readdirSync(path.join(root, under), {
					withFileTypes: true,
				})) {
					const rel = path.posix.join(under, one.name);
					if (one.isDirectory()) hold(root, rel);
					else held[rel] = fs.readFileSync(path.join(root, rel), "utf8");
				}
			};
			safeSpawnAsync.mockImplementation(
				async (_cmd: string, args: string[] = [], opts?: { cwd: string }) => {
					if (args[0] === "list") {
						if (listing === "cut")
							return { ...answer({ status: 0 }), status: null };
						const inCopy = args.at(-1) !== ".";
						const loaded = inCopy ? { GoFiles: [name] } : listing;
						return answer({ status: 0, stdout: JSON.stringify(loaded) });
					}
					// No repository to exclude the copy from.
					if (args[0] === "rev-parse") return answer({ status: 128 });
					if (args[0] !== "run") return answer({ status: 0 });
					const given = path.resolve(opts!.cwd, args.at(-1)!);
					const folder = given.endsWith(".go") ? path.dirname(given) : given;
					hold(folder);
					beside = fs.readdirSync(at());
					const issues = texts.map(([text, linter]) => ({
						...issue(path.join(folder, name), 3, 6, text!, linter),
						Severity: "error",
					}));
					return answer(report(issues, loading));
				},
			);
			for (const [one, content] of Object.entries({
				".golangci.yml": 'version: "2"\nseverity:\n  default: error\n',
				"pkg/other.go": "package pkg\n",
				...files,
			})) {
				const target = path.join(env.tmpDir, one);
				fs.mkdirSync(path.dirname(target), { recursive: true });
				if (!fs.existsSync(target)) fs.writeFileSync(target, content);
			}
			const { collectStagedLaneBlockers } =
				await import("../../../../clients/dispatch/integration.js");
			return collectStagedLaneBlockers(
				at(name),
				env.tmpDir,
				{ getFlag: () => undefined } as never,
				"package pkg // staged\n",
				movedFrom && at(movedFrom),
			);
		}
		const cannotCopy = { outcome: "skipped", reason: "copy-unwritable" };

		// Recurrence (#6781 F8): the copy lay in the package, so a run of another
		// staged file saw every name twice and lost that file's findings; the
		// copy itself was linted without its siblings and passed unjudged.
		it("judges a copy among its siblings in a folder go does not list", async () => {
			const result = await staged(
				{ listing: { GoFiles: ["lib.go", "other.go"] } },
				{ "pkg/lib.go": "package pkg // disk\n" },
			);
			expect(held).toEqual({
				"lib.go": "package pkg // staged\n",
				"other.go": "package pkg\n",
			});
			// A name with a leading dot is what the go tools pass over.
			expect(linted()).toEqual([
				expect.stringMatching(/^\.\/pkg\/\.pi-lens-seed-[0-9a-f]{8}$/),
			]);
			expect(beside.filter((name) => !name.startsWith("."))).toEqual([
				"lib.go",
				"other.go",
			]);
			expect(result).toMatchObject({
				outcome: "ran",
				unanswered: [],
				blockers: [{ line: 3, rule: "errcheck", filePath: at("lib.go") }],
			});
			expect(seeds()).toEqual([]);
		});

		// Recurrence (#6781): the package of a linter turned off was still listed,
		// and a list cut short refused the commit's copy.
		it.each([
			["disabled", { dispatch: { disabledRunners: ["golangci-lint"] } }],
			[
				"not the chosen linter",
				{ languages: { go: { lint: { tools: ["go-vet"] } } } },
			],
		])(
			"asks for no siblings when golangci-lint is %s",
			async (_what, config) => {
				const result = await staged(
					{ listing: "cut" },
					{ ".pi-lens.json": JSON.stringify(config) },
				);
				expect(result).not.toMatchObject(cannotCopy);
				expect(linted()).toEqual([]);
			},
		);

		it("takes along what go says the package includes and embeds", async () => {
			await staged(
				{ listing: { HFiles: ["c.h"], EmbedFiles: ["d/x.txt"] } },
				{ "pkg/c.h": "h", "pkg/d/x.txt": "x", "pkg/notes.md": "n" },
			);
			expect(Object.keys(held).sort()).toEqual([
				"c.h",
				"d/x.txt",
				"lib.go",
				"other.go",
			]);
		});

		// An external test in the copy imports the package on disk, whose
		// test-only names are missing there, and would break the whole copy.
		it("takes external tests along only for one of them", async () => {
			const listing = { XTestGoFiles: ["a_test.go", "lib_test.go"] };
			const files = {
				"pkg/a_test.go": "package pkg_test\n",
				"pkg/lib_test.go": "package pkg_test\n",
			};
			await staged({ listing }, files);
			expect(Object.keys(held).sort()).toEqual(["lib.go", "other.go"]);
			await staged({ listing, name: "lib_test.go" }, files);
			expect(Object.keys(held).sort()).toEqual([
				"a_test.go",
				"lib_test.go",
				"other.go",
			]);
		});

		it.each([
			["a name of the tested package", "lib_test.go", "undefined: pkg.Exp"],
			[
				"a file only the staged bytes embed",
				"lib.go",
				"pattern x.txt: no matching files found",
			],
		])("does not judge a copy on %s", async (_what, name, text) => {
			expect(
				await staged({ name, texts: [[text, "typecheck"]] }),
			).toMatchObject({
				outcome: "ran",
				blockers: [],
				unanswered: [{ runnerId: "golangci-lint", accepts: "build-failed" }],
			});
		});

		it("takes the source's siblings when a git mv makes the directory", async () => {
			await staged(
				{ name: "sub/new.go", texts: [] },
				{ "pkg/lib.go": "package pkg\n" },
				"lib.go",
			);
			expect(Object.keys(held).sort()).toEqual(["new.go", "other.go"]);
		});

		it("judges no copy when go list was cut", async () => {
			expect(await staged({ listing: "cut" })).toEqual(cannotCopy);
			expect(linted()).toEqual([]);
		});

		it("judges no copy without a sibling it cannot take along", async () => {
			expect(await staged({ listing: { EmbedFiles: ["gone"] } })).toEqual(
				cannotCopy,
			);
			expect(seeds()).toEqual([]);
		});

		it("follows no link out of the package", async () => {
			fs.mkdirSync(at(), { recursive: true });
			fs.writeFileSync(path.join(env.tmpDir, "out.go"), "package pkg\n");
			fs.symlinkSync(path.join(env.tmpDir, "out.go"), at("link.go"));
			expect(await staged({ listing: { GoFiles: ["link.go"] } })).toEqual(
				cannotCopy,
			);
			expect(seeds()).toEqual([]);
		});

		it("copies no package over 64 MiB", async () => {
			fs.mkdirSync(at(), { recursive: true });
			fs.writeFileSync(at("big.go"), "");
			fs.truncateSync(at("big.go"), 64 * 1024 * 1024 + 1);
			expect(await staged({})).toEqual(cannotCopy);
			expect(seeds()).toEqual([]);
		});

		it("asks go nothing in a project without a golangci-lint config", async () => {
			await staged({}, { ".golangci.yml": "" });
			expect(listed()).not.toEqual([]);
			safeSpawnAsync.mockClear();
			fs.unlinkSync(path.join(env.tmpDir, ".golangci.yml"));
			const { collectStagedLaneBlockers } =
				await import("../../../../clients/dispatch/integration.js");
			const result = await collectStagedLaneBlockers(
				at("lib.go"),
				env.tmpDir,
				{ getFlag: () => undefined } as never,
				"package pkg // staged\n",
			);
			expect(result).toMatchObject({ outcome: "ran", unanswered: [] });
			expect(listed()).toEqual([]);
		});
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
