/**
 * #5258: an exit-0 run a runner could not read is not a clean file.
 *
 * Recurrence prevented: 37 CLI runners (eslint, shellcheck, yamllint, ...)
 * turned "the tool exited 0 and printed something that is no report" into
 * `status: "succeeded"` with no diagnostics, so a crash banner, a proxy error
 * page or a truncated document rendered as a clean file. The tool-state matrix
 * replays recorded bytes through a mocked spawn; this file drives the
 * PRODUCTION path with no mock at all: the real `dispatchForFile`, the real
 * runner and availability checker, the real `safeSpawnAsync`, and a real
 * executable shim on PATH that exits 0 and prints garbage.
 *
 * Each family has a clean control (the same shim printing what the real tool
 * prints for a clean file), so the red rows cannot be a runner that fails
 * everything. `taplo` is the known-good form: its exit status is its verdict,
 * so its exit-0 run with a free-form banner stays clean.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	clearCoverageNoticeState,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import { registerDefaultRunners } from "../../../clients/dispatch/runners/index.js";
import {
	reachedNoVerdict,
	type RunnerResult,
} from "../../../clients/dispatch/types.js";
import { resetProbeCacheStateForTesting } from "../../../clients/installer/index.js";
import { setupTestEnvironment } from "../test-utils.js";

interface Family {
	/** The runner id and the executable the shim stands in for. */
	runner: string;
	file: string;
	content: string;
	garbage: string;
	/** What the real tool prints for a clean file (empty means silent). */
	clean: string;
	/** Project files the runner needs before it will run at all. */
	project?: Record<string, string>;
}

const FAMILIES: Family[] = [
	{
		// A JSON reporter: `[]` is what eslint prints for a clean file.
		runner: "eslint",
		file: "a.js",
		content: "export const a = 1;\n",
		garbage: "Oops! Something went wrong! :(\n",
		clean: "[]\n",
		// eslint is skipped without a config the project owns.
		project: { "eslint.config.js": "export default [];\n" },
	},
	{
		runner: "shellcheck",
		file: "a.sh",
		content: "#!/bin/sh\necho ok\n",
		garbage: "<html><body>502 Bad Gateway</body></html>\n",
		clean: "[]\n",
	},
	{
		// A grammar reporter: yamllint is silent on a clean file.
		runner: "yamllint",
		file: "a.yaml",
		content: "key: value\n",
		garbage:
			'Traceback (most recent call last):\n  File "yamllint", line 1\nImportError: no module named yaml\n',
		clean: "",
	},
];

let env: ReturnType<typeof setupTestEnvironment>;
let shimDir: string;
const saved: Record<string, string | undefined> = {};

/**
 * #6205 F26: the shims are extensionless POSIX shell scripts, and a win32
 * spawn resolves an executable through PATHEXT, so they cannot run there. The
 * verdict logic under test is platform-neutral; the tool-state matrix and
 * parsed-nothing tests cover it on every platform.
 */
const POSIX_ONLY = process.platform === "win32";

/**
 * An executable named `name` that answers `--version`, then prints `body` on
 * stdout (and `stderr` on stderr when given) and exits `exit` (0 by default).
 * An empty `body` prints nothing at all. With `onlyFor`, only an argv that
 * names that file gets the answer; any other call (an availability probe such
 * as cli2's `--no-globs -`) exits 0 with nothing.
 */
function plantShim(
	name: string,
	body: string,
	options: { exit?: number; stderr?: string; onlyFor?: string } = {},
): void {
	const probeGuard = options.onlyFor
		? [`case "$*" in *${options.onlyFor}*) ;; *) exit 0;; esac`]
		: [];
	const heredoc = (text: string, redirect: string) =>
		text
			? [
					`cat ${redirect}<<'__SHIM_BODY__'`,
					text.replace(/\n$/, ""),
					"__SHIM_BODY__",
				]
			: [];
	const script = [
		"#!/bin/sh",
		'case "$1" in --version|-v|version) echo "shim 1.0.0"; exit 0;; esac',
		...probeGuard,
		// #6741: the second question the credo runner asks before it says clean.
		`case "$1 $2" in "credo info") echo '{"config":{"files":["lib/a.ex"]}}'; exit 0;; esac`,
		...heredoc(body, ""),
		...heredoc(options.stderr ?? "", ">&2 "),
		`exit ${options.exit ?? 0}`,
		"",
	].join("\n");
	const file = path.join(shimDir, name);
	fs.writeFileSync(file, script, { mode: 0o755 });
	// `markdownlint-cli2` and `stylelint` are `child` rows of the shared
	// read-only check (#5310): the runner requires a package beside the command
	// and spawns that package's API through the child, never the plain shim.
	// Give the stand-in package the matching API and bytes.
	const packageName =
		name === "markdownlint-cli2"
			? "markdownlint-cli2"
			: name === "stylelint"
				? "stylelint"
				: null;
	if (!packageName) return;
	const pkg = path.join(shimDir, "node_modules", packageName);
	fs.mkdirSync(pkg, { recursive: true });
	fs.writeFileSync(
		path.join(pkg, "package.json"),
		JSON.stringify({ name: packageName, exports: { ".": "./entry.mjs" } }),
	);
	const entry =
		packageName === "markdownlint-cli2"
			? `const BODY = ${JSON.stringify(body)};
const STDERR = ${JSON.stringify(options.stderr ?? "")};
const ONLY_FOR = ${JSON.stringify(options.onlyFor ?? null)};
const EXIT = ${JSON.stringify(options.exit ?? 0)};
export async function main({ argv }) {
	if (ONLY_FOR && !argv.join(" ").includes(ONLY_FOR)) return 0;
	process.stdout.write(BODY);
	process.stderr.write(STDERR);
	return EXIT;
}
`
			: `const BODY = ${JSON.stringify(body)};
const EXIT = ${JSON.stringify(options.exit ?? 0)};
export default {
	async resolveConfig() { return {}; },
	async lint() { return { errored: EXIT !== 0, report: BODY }; },
};
`;
	fs.writeFileSync(path.join(pkg, "entry.mjs"), entry);
}

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-clean-exit-");
	// Shims live in the fixture root and are reached through PATH only.
	shimDir = path.join(env.tmpDir, ".shims");
	fs.mkdirSync(shimDir);
	for (const key of [
		"PATH",
		"HOME",
		"PI_LENS_HOME",
		"PILENS_DATA_DIR",
		"PI_LENS_DISABLE_TOOL_INSTALL",
	])
		saved[key] = process.env[key];
	process.env.PATH = `${shimDir}${path.delimiter}${saved.PATH ?? ""}`;
	process.env.HOME = path.join(env.tmpDir, "home");
	process.env.PI_LENS_HOME = path.join(env.tmpDir, "pi-lens-home");
	process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
	process.env.PI_LENS_DISABLE_TOOL_INSTALL = "1";
	resetProbeCacheStateForTesting();
	resetDegradationLedger();
	clearCoverageNoticeState();
});

afterEach(() => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	env.cleanup();
});

async function dispatchRunner(
	runnerId: string,
	file: string,
	content: string,
	project: Record<string, string> = {},
): Promise<{
	outcome: RunnerResult | undefined;
	inconclusive: readonly string[];
}> {
	const filePath = path.join(env.tmpDir, file);
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content);
	for (const [name, text] of Object.entries(project))
		fs.writeFileSync(path.join(env.tmpDir, name), text);
	const registry = new RunnerRegistry();
	registerDefaultRunners(registry);
	const outcomes = new Map<string, RunnerResult>();
	const ctx = createDispatchContext(
		filePath,
		env.tmpDir,
		// `no-lsp`: a language server on the host would otherwise cover the file.
		{ getFlag: (flag: string) => flag === "no-lsp" },
		new FactStore(),
		undefined,
		undefined,
		env.tmpDir,
	);
	const result = await dispatchForFile(
		ctx,
		[{ mode: "all", runnerIds: [runnerId] }],
		registry,
		(id, r) => outcomes.set(id, r),
		{ dedupeCoverageNotice: false },
	);
	return {
		outcome: outcomes.get(runnerId),
		inconclusive: result.inconclusiveSources?.runnerIds ?? [],
	};
}

describe.skipIf(POSIX_ONLY)(
	"a real tool that exits 0 and prints no report reads as not checked (#5258)",
	() => {
		for (const family of FAMILIES) {
			describe(family.runner, () => {
				it("reads garbage at exit 0 as unreadable, never clean", async () => {
					plantShim(family.runner, family.garbage);
					const { outcome, inconclusive } = await dispatchRunner(
						family.runner,
						family.file,
						family.content,
						family.project,
					);
					expect(outcome?.status).toBe("skipped");
					expect(outcome?.skipFault).toBe("report-unreadable");
					expect(outcome && reachedNoVerdict(outcome)).toBe(true);
					expect(inconclusive).toContain(family.runner);
					// The record names the tool once, bounded, readable after the run.
					const rows = getDegradationSummary().filter(
						(row) => row.kind === "runner-parsed-nothing",
					);
					expect(rows.map((row) => row.latestReasons[0]?.subject)).toEqual([
						family.runner,
					]);
				});

				it("reads the tool's own clean output as clean (the control)", async () => {
					plantShim(family.runner, family.clean);
					const { outcome, inconclusive } = await dispatchRunner(
						family.runner,
						family.file,
						family.content,
						family.project,
					);
					expect(outcome?.status).toBe("succeeded");
					expect(outcome?.diagnostics).toEqual([]);
					expect(inconclusive).not.toContain(family.runner);
					expect(
						getDegradationSummary().filter(
							(row) => row.kind === "runner-parsed-nothing",
						),
					).toEqual([]);
				});
			});
		}

		// The known-good form: taplo's exit status is its verdict and its clean run
		// prints tracing lines (fixture taplo/real), so an exit-0 run stays clean
		// whatever it printed. Pins that the producer rule admits the form instead of
		// refusing every exit-0 run that printed something.
		it("keeps a statusIsVerdict runner clean at exit 0 whatever it printed", async () => {
			plantShim(
				"taplo",
				"INFO taplo: a banner no report grammar reads: found files total=1 excluded=0",
			);
			const { outcome } = await dispatchRunner(
				"taplo",
				"a.toml",
				'name = "demo"\n',
			);
			expect(outcome?.status).toBe("succeeded");
			expect(outcome?.diagnostics).toEqual([]);
		});
	},
);

/** The verdict a reader acts on: clean, findings, or no verdict at all. */
function verdictOf(
	outcome: RunnerResult | undefined,
	inconclusive: readonly string[],
	runner: string,
): "clean" | "findings" | "no-verdict" {
	if (!outcome || reachedNoVerdict(outcome) || inconclusive.includes(runner))
		return "no-verdict";
	return outcome.diagnostics.length > 0 ? "findings" : "clean";
}

// #6205 r1 (F1, F4, F11, F3): the owner reads a report as read only when every
// finding-shaped line in it parsed, a nonzero exit as clean only when the report
// named some entry (for another file), and empty output as a report only from a
// tool whose captured clean run prints nothing. Recurrence: markdownlint read a
// real cli2 run that failed on a custom rule as a clean file, because its
// `Summary:` line alone marked the report read (real cli2 0.24.2 probe).
describe.skipIf(POSIX_ONLY)(
	"a run reads clean only when the owner read its report (#6205)",
	() => {
		const MD_BANNER =
			"markdownlint-cli2 v0.24.2 (markdownlint v0.42.2)\nFinding: a.md\nLinting: 1 file\nSummary: 1 issue in 1 file\n";

		it("reads a markdownlint custom-rule finding at exit 1 as a finding, never clean", async () => {
			// The bytes real cli2 0.24.2 prints for a custom rule named
			// `no-todo`/`CUSTOM001` (findings on stderr, the banner on stdout).
			plantShim("markdownlint-cli2", MD_BANNER, {
				exit: 1,
				stderr: "a.md:3 error no-todo/CUSTOM001 no TODO [found]\n",
				onlyFor: "a.md",
			});
			const { outcome, inconclusive } = await dispatchRunner(
				"markdownlint",
				"a.md",
				"# t\n\nTODO fix\n",
			);
			expect(verdictOf(outcome, inconclusive, "markdownlint")).toBe("findings");
			expect(outcome?.diagnostics.map((d) => [d.line, d.rule])).toEqual([
				[3, "no-todo"],
			]);
		});

		it("reads a markdownlint Summary with no finding line at exit 1 as no verdict", async () => {
			plantShim("markdownlint-cli2", MD_BANNER, { exit: 1, onlyFor: "a.md" });
			const { outcome, inconclusive } = await dispatchRunner(
				"markdownlint",
				"a.md",
				"# t\n",
			);
			expect(verdictOf(outcome, inconclusive, "markdownlint")).toBe(
				"no-verdict",
			);
			expect(outcome?.failureKind).toBe("parser_error");
		});

		it("reads a finding-shaped line the grammar cannot read as no verdict, even beside another file's finding", async () => {
			plantShim("markdownlint-cli2", MD_BANNER, {
				exit: 1,
				stderr: "other.md:1 error MD001/heading-increment x\na.md:3 error\n",
				onlyFor: "a.md",
			});
			const { outcome, inconclusive } = await dispatchRunner(
				"markdownlint",
				"a.md",
				"# t\n",
			);
			expect(verdictOf(outcome, inconclusive, "markdownlint")).toBe(
				"no-verdict",
			);
		});

		it("reads a yamllint report that names only another file at exit 1 as no verdict (F32: yamllint is given one file)", async () => {
			plantShim(
				"yamllint",
				"other.yaml:1:4: [error] too many spaces after colon (colons)\n",
				{ exit: 1 },
			);
			const { outcome, inconclusive } = await dispatchRunner(
				"yamllint",
				"a.yaml",
				"key: value\n",
			);
			expect(verdictOf(outcome, inconclusive, "yamllint")).toBe("no-verdict");
			expect(outcome?.failureKind).toBe("parser_error");
		});

		it("reads an empty shellcheck report at exit 1 as no verdict (F4: no entry explains the exit)", async () => {
			plantShim("shellcheck", "[]\n", { exit: 1 });
			const { outcome, inconclusive } = await dispatchRunner(
				"shellcheck",
				"a.sh",
				"#!/bin/sh\necho ok\n",
			);
			expect(verdictOf(outcome, inconclusive, "shellcheck")).toBe("no-verdict");
		});

		it("reads ruff exit 0 with no bytes at all as not checked (F11)", async () => {
			// ruff prints `[]` for a clean file (fixture ruff-lint/real), so a run
			// that printed nothing on either stream wrote no report.
			plantShim("ruff", "");
			const { outcome, inconclusive } = await dispatchRunner(
				"ruff-lint",
				"a.py",
				"x = 1\n",
			);
			expect(verdictOf(outcome, inconclusive, "ruff-lint")).toBe("no-verdict");
			expect(outcome?.skipFault).toBe("report-unreadable");
			// The not-checked verdict leaves its one bounded record (F13).
			expect(
				getDegradationSummary()
					.filter((row) => row.kind === "runner-parsed-nothing")
					.map((row) => row.latestReasons[0]?.subject),
			).toEqual(["ruff"]);
		});

		it("reads eslint exit 0 with no bytes at all as not checked (F11)", async () => {
			plantShim("eslint", "");
			const { outcome, inconclusive } = await dispatchRunner(
				"eslint",
				"a.js",
				"export const a = 1;\n",
				{ "eslint.config.js": "export default [];\n" },
			);
			expect(verdictOf(outcome, inconclusive, "eslint")).toBe("no-verdict");
		});

		it("reads JSON that is no biome report at exit 0 as not checked (F3)", async () => {
			for (const body of ["{}", "[]", '{"x":1}', "123"]) {
				plantShim("biome", body);
				resetDegradationLedger();
				const { outcome, inconclusive } = await dispatchRunner(
					"biome-check-json",
					"a.ts",
					"export const a = 1;\n",
					{ "biome.json": "{}" },
				);
				expect([
					body,
					verdictOf(outcome, inconclusive, "biome-check-json"),
				]).toEqual([body, "no-verdict"]);
				// The user reads what was wrong with the report, not a TypeError
				// from walking a missing array.
				expect([body, outcome?.failureMessage]).toEqual([
					body,
					expect.stringContaining("no `diagnostics` array"),
				]);
			}
		});
	},
);

// #6205 r3 F32: a nonzero exit reads clean only when the tool was run over more
// than the target (a package, a unit, a directory) and its report holds a
// finding about another file, read whole: a path, a line and a message. A tool
// given one file has no other file to report on, so a failing run with nothing
// for the target is no verdict. Recurrence: real oxlint 1.97.0 on an unreadable
// target exits 1 with one error that names no file; the head before this round
// read it as a clean file (master: parser_error), because every record that was
// not the target's counted as another file's.
describe.skipIf(POSIX_ONLY)(
	"a nonzero exit reads clean only from another file's finding in a run over more than the target (#6205 F32)",
	() => {
		/** What real oxlint 1.97.0 printed for `oxlint --format json a.js` with a.js chmod 000 (exit 1). */
		const OXLINT_UNREADABLE_TARGET = `{ "diagnostics": [{"message": "Failed to open file a.js with error \\"Permission denied (os error 13)\\"","severity": "error","labels": []}],
              "number_of_files": 1,
              "number_of_rules": 96,
              "threads_count": 32,
              "start_time": 0.032713291
            }
`;
		const ESLINT_PROJECT = { "eslint.config.js": "export default [];\n" };
		const TFLINT_ISSUE = {
			rule: { name: "terraform_unused_declarations", severity: "warning" },
			message: "variable declared but not used",
			range: { filename: "other.tf", start: { line: 1, column: 1 } },
		};

		it.each([
			{
				label: "oxlint: real bytes for an unreadable target (no filename)",
				runner: "oxlint",
				tool: "oxlint",
				file: "a.js",
				content: "debugger;\n",
				body: OXLINT_UNREADABLE_TARGET,
				exit: 1,
				project: { "package.json": "{}\n", ".oxlintrc.json": "{}\n" },
			},
			{
				label:
					"actionlint: a wrapper's {filepath, error} (no message, no line)",
				runner: "actionlint",
				tool: "actionlint",
				file: ".github/workflows/ci.yml",
				content: "on: push\n",
				body: '[{"filepath":"other.yml","error":"wrapper failure"}]',
				exit: 1,
			},
			{
				label: "actionlint: the same record bare",
				runner: "actionlint",
				tool: "actionlint",
				file: ".github/workflows/ci.yml",
				content: "on: push\n",
				body: '{"filepath":"other.yml","error":"wrapper failure"}',
				exit: 1,
			},
			{
				label: "eslint: another file's result whose messages is a string",
				runner: "eslint",
				tool: "eslint",
				file: "a.js",
				content: "export const a = 1;\n",
				body: '[{"filePath":"/nowhere/other.js","messages":"x"}]',
				exit: 1,
				project: ESLINT_PROJECT,
			},
			{
				label:
					"eslint: a well-formed finding about another file (eslint is given one file)",
				runner: "eslint",
				tool: "eslint",
				file: "a.js",
				content: "export const a = 1;\n",
				body: '[{"filePath":"/nowhere/other.js","messages":[{"ruleId":"no-undef","severity":2,"message":"x is not defined","line":1,"column":1}]}]',
				exit: 1,
				project: ESLINT_PROJECT,
			},
			{
				label: "tflint: another file's issue with no line and no message",
				runner: "tflint",
				tool: "tflint",
				file: "main.tf",
				content: 'variable "a" {}\n',
				body: JSON.stringify({
					issues: [
						{
							rule: TFLINT_ISSUE.rule,
							range: { filename: "other.tf" },
						},
					],
					errors: [],
				}),
				exit: 2,
			},
		])("$label reads as no verdict", async (row) => {
			plantShim(row.tool, row.body, { exit: row.exit });
			const { outcome, inconclusive } = await dispatchRunner(
				row.runner,
				row.file,
				row.content,
				row.project,
			);
			expect(verdictOf(outcome, inconclusive, row.runner)).toBe("no-verdict");
			expect(outcome?.failureKind).toBe("parser_error");
		});

		it("reads a tflint run whose one finding is another file's as clean (tflint runs over the directory)", async () => {
			plantShim(
				"tflint",
				JSON.stringify({ issues: [TFLINT_ISSUE], errors: [] }),
				{ exit: 2 },
			);
			const { outcome, inconclusive } = await dispatchRunner(
				"tflint",
				"main.tf",
				'variable "a" {}\n',
				{ "other.tf": 'variable "b" {}\n' },
			);
			expect(verdictOf(outcome, inconclusive, "tflint")).toBe("clean");
		});
	},
);

// #6216: a parser declares the fields each record of its report carries, and a
// record without one makes the report unreadable. Recurrence prevented: each
// of these reports at exit 0 parsed to no finding (the record was dropped or
// defaulted) and read as a clean file; `[{filePath, messages:[{}]}]` threw in
// eslint, and actionlint's `[{}]` became a blocker with a made-up message.
describe.skipIf(POSIX_ONLY)(
	"a report holding a record without its required fields reads as not checked (#6216)",
	() => {
		const CREDO_PROJECT = {
			"mix.exs": "defmodule A.MixProject do\nend\n",
			".credo.exs": "%{}\n",
		};
		const PHPSTAN_PROJECT = { "phpstan.neon": "parameters:\n  level: 1\n" };
		const VALE_PROJECT = {
			".vale.ini": "StylesPath = styles\n[*.md]\nBasedOnStyles = Vale\n",
		};
		const ESLINT_PROJECT = {
			"package.json": '{"type":"module"}\n',
			"eslint.config.js": "export default [];\n",
		};
		interface Cell {
			label: string;
			runner: string;
			tool: string;
			file: string;
			/** The report, given the target's absolute path. */
			body: (abs: string) => string;
			project?: Record<string, string>;
		}
		const json = (value: unknown) => JSON.stringify(value);
		const UNREADABLE: Cell[] = [
			{
				label: "sqlfluff [{filepath, error}]",
				runner: "sqlfluff",
				tool: "sqlfluff",
				file: "a.sql",
				body: () => json([{ filepath: "a.sql", error: "wrapper failed" }]),
			},
			{
				label: "sqlfluff violations:[{}]",
				runner: "sqlfluff",
				tool: "sqlfluff",
				file: "a.sql",
				body: () => json([{ filepath: "a.sql", violations: [{}] }]),
			},
			{
				label: "stylelint [{source: other.css, error}]",
				runner: "stylelint",
				tool: "stylelint",
				file: "a.css",
				body: () => json([{ source: "other.css", error: "wrapper failed" }]),
			},
			{
				label: "swiftlint [{rule_id}]",
				runner: "swiftlint",
				tool: "swiftlint",
				file: "a.swift",
				body: () => json([{ rule_id: "colon" }]),
			},
			{
				label: "tflint {errors: {message}}",
				runner: "tflint",
				tool: "tflint",
				file: "main.tf",
				body: () => json({ errors: { message: "plugin failed" } }),
			},
			{
				label: "vale {<target>: [{}]}",
				runner: "vale",
				tool: "vale",
				file: "a.md",
				body: (abs) => json({ [abs]: [{}] }),
				project: VALE_PROJECT,
			},
			{
				label: "ktlint [{}]",
				runner: "ktlint",
				tool: "ktlint",
				file: "a.kt",
				body: () => "[{}]",
			},
			{
				label: "ktlint [{file, errors: [{}]}]",
				runner: "ktlint",
				tool: "ktlint",
				file: "a.kt",
				body: (abs) => json([{ file: abs, errors: [{}] }]),
			},
			{
				label: "shellcheck [{file, level}]",
				runner: "shellcheck",
				tool: "shellcheck",
				file: "a.sh",
				body: (abs) => json([{ file: abs, level: "error" }]),
			},
			{
				label: "oxlint {diagnostics: [{}]}",
				runner: "oxlint",
				tool: "oxlint",
				file: "a.js",
				body: () => json({ diagnostics: [{}], number_of_files: 1 }),
			},
			{
				label: "eslint [{filePath, messages: [{}]}]",
				runner: "eslint",
				tool: "eslint",
				file: "a.js",
				body: (abs) => json([{ filePath: abs, messages: [{}] }]),
				project: ESLINT_PROJECT,
			},
			{
				label: "actionlint [{}]",
				runner: "actionlint",
				tool: "actionlint",
				file: ".github/workflows/ci.yml",
				body: () => "[{}]",
			},
			{
				label: "credo {issues: [{}]}",
				runner: "credo",
				tool: "mix",
				file: "lib/a.ex",
				body: () => json({ issues: [{}] }),
				project: CREDO_PROJECT,
			},
			{
				label: "phpstan {files: {<target>: {messages: [{}]}}}",
				runner: "phpstan",
				tool: "phpstan",
				file: "a.php",
				body: (abs) =>
					json({ files: { [abs]: { errors: 1, messages: [{}] } }, errors: [] }),
				project: PHPSTAN_PROJECT,
			},
			{
				label: "rubocop {files: [{path, offenses: [{}]}]}",
				runner: "rubocop",
				tool: "rubocop",
				file: "a.rb",
				body: (abs) => json({ files: [{ path: abs, offenses: [{}] }] }),
			},
			{
				label: "typos {type: typo} without its word",
				runner: "spellcheck",
				tool: "typos",
				file: "a.md",
				body: () => json({ type: "typo", path: "a.md" }),
			},
			// #6250 r5 F3: the empty side of these `nonempty` sites (their parsers
			// are not exported; the rest are in nonempty-text-sweep.test.ts).
			// Recurrence: turning one back into `string` passed every test and an
			// empty field read as a finding with no text.
			{
				label: "typos {type: typo} with an empty word",
				runner: "spellcheck",
				tool: "typos",
				file: "a.md",
				body: () => json({ type: "typo", path: "a.md", line_num: 1, typo: "" }),
			},
			{
				label: "shellcheck [{file, line, message: ''}]",
				runner: "shellcheck",
				tool: "shellcheck",
				file: "a.sh",
				body: (abs) =>
					json([{ file: abs, line: 1, column: 1, code: 2086, message: "" }]),
			},
			{
				label: "pyright {generalDiagnostics: [{message: ''}]}",
				runner: "pyright",
				tool: "pyright",
				file: "a.py",
				body: (abs) =>
					json({
						generalDiagnostics: [{ file: abs, severity: "error", message: "" }],
					}),
				project: { "pyrightconfig.json": "{}" },
			},
			// #6250 r5 F2: credo prints `line_no: null` for an issue with no line;
			// a missing key is still no credo report.
			{
				label: "credo {issues: [{check, message, priority}]} without line_no",
				runner: "credo",
				tool: "mix",
				file: "lib/a.ex",
				body: () =>
					json({
						issues: [{ check: "Credo.Check.X", message: "m", priority: 1 }],
					}),
				project: CREDO_PROJECT,
			},
		];
		const CLEAN: Cell[] = [
			{
				label: "sqlfluff violations:[]",
				runner: "sqlfluff",
				tool: "sqlfluff",
				file: "a.sql",
				body: () => json([{ filepath: "a.sql", violations: [] }]),
			},
			{
				label: "stylelint warnings:[]",
				runner: "stylelint",
				tool: "stylelint",
				file: "a.css",
				body: (abs) => json([{ source: abs, warnings: [] }]),
			},
			{
				label: "swiftlint []",
				runner: "swiftlint",
				tool: "swiftlint",
				file: "a.swift",
				body: () => "[]",
			},
			{
				label: "tflint {issues: [], errors: []}",
				runner: "tflint",
				tool: "tflint",
				file: "main.tf",
				body: () => json({ issues: [], errors: [] }),
			},
			{
				label: "vale {<target>: []}",
				runner: "vale",
				tool: "vale",
				file: "a.md",
				body: (abs) => json({ [abs]: [] }),
				project: VALE_PROJECT,
			},
			{
				label: "ktlint []",
				runner: "ktlint",
				tool: "ktlint",
				file: "a.kt",
				body: () => "[]",
			},
			{
				label: "credo {issues: []}",
				runner: "credo",
				tool: "mix",
				file: "lib/a.ex",
				body: () => json({ issues: [] }),
				project: CREDO_PROJECT,
			},
			{
				label: "phpstan {files: []}",
				runner: "phpstan",
				tool: "phpstan",
				file: "a.php",
				body: () => json({ files: [], errors: [] }),
				project: PHPSTAN_PROJECT,
			},
			{
				label: "rubocop offenses: []",
				runner: "rubocop",
				tool: "rubocop",
				file: "a.rb",
				body: (abs) => json({ files: [{ path: abs, offenses: [] }] }),
			},
			{
				label: "typos {type: binary_file}",
				runner: "spellcheck",
				tool: "typos",
				file: "a.md",
				body: () => json({ type: "binary_file", path: "a.md" }),
			},
		];

		async function run(cell: Cell) {
			const abs = path.join(env.tmpDir, cell.file);
			plantShim(cell.tool, cell.body(abs));
			return dispatchRunner(cell.runner, cell.file, "x\n", cell.project);
		}

		it.each(UNREADABLE)(
			"$label at exit 0 reads as not checked",
			async (cell) => {
				const { outcome, inconclusive } = await run(cell);
				expect(verdictOf(outcome, inconclusive, cell.runner)).toBe(
					"no-verdict",
				);
				expect(outcome?.skipFault).toBe("report-unreadable");
				const rows = getDegradationSummary().filter(
					(row) => row.kind === "runner-parsed-nothing",
				);
				expect(rows.map((row) => row.latestReasons[0]?.subject)).toEqual([
					cell.runner,
				]);
			},
		);

		it.each(CLEAN)(
			"$label at exit 0 reads as clean (the control)",
			async (cell) => {
				const { outcome, inconclusive } = await run(cell);
				expect(verdictOf(outcome, inconclusive, cell.runner)).toBe("clean");
			},
		);
	},
);

// #6250 r1 F2: master passed these tools' message and rule text through, blank
// or not. A parser that required it non-blank read a real report holding one
// whitespace message as unreadable and dropped every finding beside it (real
// eslint 9.39.5 with a custom rule reporting " ": two warnings on master,
// report-unreadable with none on the head under review).
describe.skipIf(POSIX_ONLY)(
	"a finding whose text is blank still reads as a finding (#6250 F2)",
	() => {
		const json = (value: unknown) => JSON.stringify(value);
		interface Cell {
			label: string;
			runner: string;
			tool: string;
			file: string;
			body: (abs: string) => string;
			project?: Record<string, string>;
		}
		const CELLS: Cell[] = [
			{
				label: "eslint: a blank message beside a real no-unused-vars",
				runner: "eslint",
				tool: "eslint",
				file: "a.js",
				body: (abs) =>
					json([
						{
							filePath: abs,
							messages: [
								{
									ruleId: "local/blank",
									severity: 1,
									message: " ",
									line: 1,
									column: 1,
								},
								{
									ruleId: "no-unused-vars",
									severity: 1,
									message: "'unused' is assigned a value but never used.",
									line: 1,
									column: 7,
								},
							],
						},
					]),
				project: {
					"package.json": '{"type":"module"}\n',
					"eslint.config.js": "export default [];\n",
				},
			},
			{
				label: "stylelint: a blank text",
				runner: "stylelint",
				tool: "stylelint",
				file: "a.css",
				body: (abs) =>
					json([
						{
							source: abs,
							warnings: [
								{
									line: 1,
									column: 1,
									severity: "warning",
									rule: "custom/blank",
									text: " ",
								},
							],
						},
					]),
			},
			{
				label: "ktlint: a blank message",
				runner: "ktlint",
				tool: "ktlint",
				file: "a.kt",
				body: (abs) =>
					json([
						{
							file: abs,
							errors: [{ line: 1, column: 1, message: " ", rule: "custom" }],
						},
					]),
			},
			{
				label: "credo: a blank message",
				runner: "credo",
				tool: "mix",
				file: "lib/a.ex",
				body: () =>
					json({
						issues: [
							{
								check: "Credo.Check.Custom",
								message: " ",
								line_no: 1,
								priority: 1,
							},
						],
					}),
				project: {
					"mix.exs": "defmodule A.MixProject do\nend\n",
					".credo.exs": "%{}\n",
				},
			},
			{
				label: "rubocop: a blank message",
				runner: "rubocop",
				tool: "rubocop",
				file: "a.rb",
				body: (abs) =>
					json({
						files: [
							{
								path: abs,
								offenses: [
									{
										severity: "warning",
										message: " ",
										cop_name: "Custom/Blank",
										location: { line: 1, column: 1 },
									},
								],
							},
						],
					}),
			},
			{
				label: "phpstan: a blank message",
				runner: "phpstan",
				tool: "phpstan",
				file: "a.php",
				body: (abs) =>
					json({
						files: {
							[abs]: { errors: 1, messages: [{ message: " ", line: 1 }] },
						},
						errors: [],
					}),
				project: { "phpstan.neon": "parameters:\n  level: 1\n" },
			},
			{
				label: "biome: a blank message",
				runner: "biome-check-json",
				tool: "biome",
				file: "a.ts",
				body: (abs) =>
					json({
						diagnostics: [
							{
								severity: "warning",
								category: "lint/custom",
								message: " ",
								location: {
									path: abs,
									start: { line: 1, column: 1 },
								},
							},
						],
					}),
				project: { "biome.json": "{}" },
			},
			{
				label: "hadolint: a blank message",
				runner: "hadolint",
				tool: "hadolint",
				file: "Dockerfile",
				body: () =>
					json([
						{
							code: "DL3000",
							message: " ",
							line: 1,
							level: "warning",
							column: 1,
							file: "Dockerfile",
						},
					]),
			},
			{
				label: "golangci-lint: a blank Text",
				runner: "golangci-lint",
				tool: "golangci-lint",
				file: "a.go",
				body: (abs) =>
					json({
						Issues: [
							{
								FromLinter: "custom",
								Text: " ",
								Pos: { Filename: abs, Line: 1, Column: 1 },
							},
						],
					}),
				project: {
					"go.mod": "module demo\n\ngo 1.21\n",
					".golangci.yml": 'version: "2"\n',
				},
			},
			{
				label: "tflint: a blank message",
				runner: "tflint",
				tool: "tflint",
				file: "main.tf",
				body: () =>
					json({
						issues: [
							{
								rule: { name: "custom_rule", severity: "warning" },
								message: " ",
								range: { start: { line: 1, column: 1 } },
							},
						],
						errors: [],
					}),
			},
			// #6250 r4 F2 sweep: master kept a whitespace-only message as the finding's
			// text (it tested only for an empty one, or made one up), so these
			// fields read as `nonempty`, not `text`. Recurrence: a blank text beside
			// a real report read the whole report unreadable (PRRT_kwDORt8rec7E3HAN).
			{
				label: "shellcheck: a blank message",
				runner: "shellcheck",
				tool: "shellcheck",
				file: "a.sh",
				body: (abs) =>
					json([
						{
							file: abs,
							line: 1,
							column: 1,
							level: "warning",
							code: 2086,
							message: " ",
						},
					]),
			},
			{
				label: "spellcheck: a blank typo",
				runner: "spellcheck",
				tool: "typos",
				file: "a.md",
				body: () =>
					json({
						type: "typo",
						path: "a.md",
						line_num: 1,
						byte_offset: 0,
						typo: " ",
						corrections: ["x"],
					}),
			},
			{
				label: "sqlfluff: a blank description",
				runner: "sqlfluff",
				tool: "sqlfluff",
				file: "a.sql",
				body: (abs) =>
					json([
						{
							filepath: abs,
							violations: [
								{ code: "LT01", description: " ", line_no: 1, line_pos: 1 },
							],
						},
					]),
				project: { ".sqlfluff": "[sqlfluff]\n" },
			},
			{
				label: "swiftlint: a blank reason",
				runner: "swiftlint",
				tool: "swiftlint",
				file: "a.swift",
				body: (abs) =>
					json([
						{
							file: abs,
							line: 1,
							character: 1,
							severity: "warning",
							rule_id: "custom",
							reason: " ",
						},
					]),
			},
			{
				label: "pyright: a blank message",
				runner: "pyright",
				tool: "pyright",
				file: "a.py",
				body: (abs) =>
					json({
						generalDiagnostics: [
							{
								file: abs,
								severity: "error",
								message: " ",
								range: {
									start: { line: 0, character: 0 },
									end: { line: 0, character: 1 },
								},
							},
						],
						summary: { errorCount: 1 },
					}),
				project: { "pyrightconfig.json": "{}" },
			},
		];

		it.each(CELLS)("$label", async (cell) => {
			const abs = path.join(env.tmpDir, cell.file);
			plantShim(cell.tool, cell.body(abs));
			const { outcome, inconclusive } = await dispatchRunner(
				cell.runner,
				cell.file,
				"x\n",
				cell.project,
			);
			expect(verdictOf(outcome, inconclusive, cell.runner)).toBe("findings");
			expect(outcome?.skipFault).toBeUndefined();
		});
	},
);

// #6250 r1 F4: real typos 1.53 prints a typo in a file's NAME with no `line_num`
// ({type: typo, path: recieve.md, byte_offset: 0, typo: recieve}). The owner's
// shape called that record malformed, so a file whose only typo was its name
// read as a parser error and, beside content typos, the name typo was dropped.
describe.skipIf(POSIX_ONLY)(
	"a typos record with no line_num is a finding about the file (#6250 F4)",
	() => {
		it("reads a file-name typo at line 1, alone and beside a content typo", async () => {
			const name = {
				type: "typo",
				path: "a.md",
				byte_offset: 0,
				typo: "recieve",
				corrections: ["receive"],
			};
			const content = {
				type: "typo",
				path: "a.md",
				line_num: 3,
				byte_offset: 9,
				typo: "teh",
				corrections: ["the"],
			};
			for (const records of [[name], [name, content]]) {
				plantShim("typos", records.map((r) => JSON.stringify(r)).join("\n"), {
					exit: 2,
				});
				const { outcome, inconclusive } = await dispatchRunner(
					"spellcheck",
					"a.md",
					"x\n",
				);
				expect(verdictOf(outcome, inconclusive, "spellcheck")).toBe("findings");
				expect(outcome?.diagnostics.map((d) => [d.line, d.message])).toEqual([
					[1, 'Typo: "recieve" → receive'],
					...(records.length > 1 ? [[3, 'Typo: "teh" → the']] : []),
				]);
			}
		});
	},
);

// #6205 r3 F35: golangci-lint prints `Issues` as null or an array; any other
// value is no report of it, not a clean file.
describe.skipIf(POSIX_ONLY)(
	"a golangci-lint report reads clean only with Issues null or an array (#6205 F35)",
	() => {
		const GO_PROJECT = {
			"go.mod": "module demo\n\ngo 1.21\n",
			".golangci.yml": 'version: "2"\n',
		};

		it.each(["false", "0", '""'])(
			"reads Issues: %s at exit 0 as not checked",
			async (value) => {
				plantShim("golangci-lint", `{"Issues":${value}}`);
				const { outcome, inconclusive } = await dispatchRunner(
					"golangci-lint",
					"a.go",
					"package main\n",
					GO_PROJECT,
				);
				expect(verdictOf(outcome, inconclusive, "golangci-lint")).toBe(
					"no-verdict",
				);
				expect(outcome?.skipFault).toBe("report-unreadable");
			},
		);

		it.each(["null", "[]"])(
			"reads Issues: %s at exit 0 as clean (the control)",
			async (value) => {
				plantShim("golangci-lint", `{"Issues":${value}}`);
				const { outcome, inconclusive } = await dispatchRunner(
					"golangci-lint",
					"a.go",
					"package main\n",
					GO_PROJECT,
				);
				expect(verdictOf(outcome, inconclusive, "golangci-lint")).toBe("clean");
			},
		);
	},
);

// #6250 r5: a declared report shape stricter than the master parser it replaced.
// Recurrence F1: a rust-clippy message the owner rejected was skipped while a
// crate-mate's message kept cargo's stream readable, and the runner keeps only
// the edited file's findings, so the edited file read clean where master
// reported "Clippy warning". Recurrence F2: credo prints `line_no: null` for an
// issue with no line (Credo.Issue defaults it to nil), and one such issue made
// the whole credo report unreadable where master kept it.
describe.skipIf(POSIX_ONLY)(
	"a record master read stays read, never clean (#6250 r5)",
	() => {
		const json = (value: unknown) => JSON.stringify(value);
		// The crate sits below the fixture root: the root is above the fixture's
		// HOME, and the cwd walk never reads a marker at or above HOME.
		const CARGO_PROJECT = {
			"crate/Cargo.toml": '[package]\nname = "p"\nversion = "0.1.0"\n',
			// The crate-mate a finding names is a real file (#6761).
			"crate/src/b.rs": "fn mate() {}\n",
		};
		const message = (file: string, text: unknown) =>
			json({
				reason: "compiler-message",
				message: {
					code: { code: "clippy::x" },
					message: text,
					level: "warning",
					spans: [{ file_name: file, line_start: 1, column_start: 1 }],
				},
			});
		// A successful build names what it compiled (#6735).
		const FINISHED = `${json({ reason: "compiler-artifact" })}\n${json({ reason: "build-finished", success: true })}`;
		async function clippy(lines: string[]) {
			fs.mkdirSync(path.join(env.tmpDir, "crate/src"), { recursive: true });
			fs.writeFileSync(path.join(env.tmpDir, "crate/src/b.rs"), "fn b() {}\n");
			// Only the lint run prints the stream; clippy's `--version` probe
			// exits 0 with nothing.
			plantShim("cargo", lines.join("\n"), { onlyFor: "message-format" });
			const { outcome, inconclusive } = await dispatchRunner(
				"rust-clippy",
				"crate/src/a.rs",
				"fn main() {}\n",
				CARGO_PROJECT,
			);
			return verdictOf(outcome, inconclusive, "rust-clippy");
		}

		it("reads an empty-message record for the edited file beside a crate-mate's as no verdict", async () => {
			expect(
				await clippy([
					message("src/b.rs", "mate warning"),
					message("src/a.rs", ""),
					FINISHED,
				]),
			).toBe("no-verdict");
		});

		it("reads the crate-mate's message alone as clean, and a real target message as a finding (the controls)", async () => {
			expect(
				await clippy([message("src/b.rs", "mate warning"), FINISHED]),
			).toBe("clean");
			expect(
				await clippy([
					message("src/b.rs", "mate warning"),
					message("src/a.rs", "target warning"),
					FINISHED,
				]),
			).toBe("findings");
		});

		it("reads a credo issue with a null line_no at line 1, beside its siblings", async () => {
			plantShim(
				"mix",
				json({
					issues: [
						{
							check: "Credo.Check.Readability.ModuleDoc",
							message: "Modules should have a @moduledoc tag.",
							line_no: null,
							column: null,
							priority: 1,
						},
						{
							check: "Credo.Check.Warning.IoInspect",
							message: "There should be no calls to IO.inspect/1.",
							line_no: 7,
							column: 5,
							priority: 20,
						},
					],
				}),
			);
			const { outcome, inconclusive } = await dispatchRunner(
				"credo",
				"lib/a.ex",
				"x\n",
				{
					"mix.exs": "defmodule A.MixProject do\nend\n",
					".credo.exs": "%{}\n",
				},
			);
			expect(verdictOf(outcome, inconclusive, "credo")).toBe("findings");
			expect(outcome?.diagnostics.map((d) => d.line)).toEqual([1, 7]);
		});
	},
);
