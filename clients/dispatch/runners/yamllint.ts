import { toolAbsentSkip } from "./utils/runner-helpers.js";
import { hasToolConfig } from "../../tool-config-presence.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { load as loadYaml } from "../../deps/js-yaml.js";
import {
	findNearestContaining,
	pathsEqual,
	relativeInside,
} from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { classifyRunOutcome } from "./utils/spawn-outcome.js";
import { logRunnerAdvisoryOnce, resolveRunnerCwd } from "../../tool-cwd.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { resolveToolCommandWithInstallFallback } from "./utils/runner-helpers.js";
import {
	parseToolRun,
	readReportLines,
	type ReportAnswer,
	REPORT_LINE,
} from "./utils/tool-failure.js";
import { finishParsedRun, skipUnlessToolRan } from "./utils/tool-failure.js";
import { semanticFor } from "../types.js";

/**
 * `null` is "this output is no yamllint report" (#5258, #6205): no line of it
 * is a `file:line:col: [level] text (rule)` line, whichever file it names, or a
 * `path:line` line does not read as one (`readReportLines`). `[]` is a report
 * that holds nothing for this file.
 */
function parseYamllintParsable(
	raw: string,
	filePath: string,
	cwd: string,
): ReportAnswer<Diagnostic> {
	const absTarget = path.resolve(cwd, filePath);
	return readReportLines<Diagnostic>(raw, (line) => {
		const match = line.match(
			/^(.*?):(\d+):(\d+):\s*\[(error|warning)\]\s*(.*?)\s*\(([^)]+)\)\s*$/i, // NOSONAR S8786: one line of yamllint output, bounded only by the 32 MiB spawn output cap; cubic on a long blank run followed by a non-blank (1k chars 126 ms, 2k chars 964 ms); quadratic on a long run of repeated ` (` (#6253)
		);
		if (!match) return undefined;
		if (!pathsEqual(path.resolve(cwd, match[1]!), absTarget))
			return REPORT_LINE;
		const severity = match[4]!.toLowerCase() === "error" ? "error" : "warning";
		return {
			id: `yamllint-${match[2]}-${match[3]}-${match[6]}`,
			message: `[${match[6]}] ${match[5]}`,
			filePath,
			line: Number(match[2]),
			column: Number(match[3]),
			severity,
			semantic: semanticFor(severity),
			tool: "yamllint",
			rule: match[6],
		};
	});
}

/** Session fact: this yamllint has no `--list-files`. */
const noListingFact = (cmd: string) => `session.yamllint.no-list-files:${cmd}`;

const YAMLLINT_CONFIGS = [".yamllint", ".yamllint.yaml", ".yamllint.yml"];

/** Whether the config at `file`, or a local file it `extends`, ignores files. */
function configIgnoresFiles(file: string, seen = new Set<string>()): boolean {
	if (seen.has(file)) return false;
	seen.add(file);
	let config: unknown;
	try {
		config = loadYaml(fs.readFileSync(file, "utf8"));
	} catch {
		return false;
	}
	if (typeof config !== "object" || config === null) return false;
	if ("ignore" in config || "ignore-from-file" in config) return true;
	const base = "extends" in config ? config.extends : undefined;
	return (
		typeof base === "string" &&
		configIgnoresFiles(path.resolve(path.dirname(file), base), seen)
	);
}

function projectConfigIgnoresFiles(absPath: string): boolean {
	const dir = findNearestContaining(path.dirname(absPath), YAMLLINT_CONFIGS);
	if (!dir) return false;
	const name = YAMLLINT_CONFIGS.find((n) => fs.existsSync(path.join(dir, n)));
	return name !== undefined && configIgnoresFiles(path.join(dir, name));
}

const yamllintRunner: RunnerDefinition = {
	id: "yamllint",
	appliesTo: ["yaml"],
	priority: PRIORITY.YAML_LINT,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "yamllint");
		const hasConfig = hasToolConfig("yamllint", cwd);
		if (!hasConfig) {
			logRunnerAdvisoryOnce(
				ctx,
				"yamllint",
				cwd,
				"yamllint: no config detected, running with default rules",
			);
		}

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "yamllint");

		if (!cmd) return toolAbsentSkip(cwd, { id: "yamllint" });

		// #5544: the CLI matches its config's `ignore` globs against the path string
		// it is handed, so an absolute argument lets a glob that names an ANCESTOR of
		// the file exclude the file from its own lint — a lane under
		// `<scratch>/.claude/worktrees/lane1` with a `.yamllint` of `ignore: .claude/`
		// answered "no files selected", exit 0, and the runner reported a silent
		// clean. The spawn cwd is the project, so the argument is the
		// project-relative path, actionlint's form
		// (clients/dispatch/runners/actionlint.ts); a dispatched file outside the
		// project keeps today's absolute form, as it has no project-relative spelling.
		const targetRel = relativeInside(cwd, ctx.filePath) ?? ctx.filePath;

		// #5544 round 2: the `--` is the price of a relative argument. A root-level
		// file named `-a.yml` reached argparse as an unknown option, so yamllint
		// answered `one of the arguments FILE_OR_DIR - is required` and exited 2 — a
		// visible skipped run, never the file's findings. The option terminator makes
		// argparse stop reading flags, and it is inert for every ordinary name.
		// (Probed: `yamllint -f parsable -a.yml` exit 2, no lint; `-- -a.yml` reports
		// document-start and trailing-spaces.)
		const result = await safeSpawnAsync(
			cmd,
			["-f", "parsable", "--", targetRel],
			{
				cwd,
				timeout: 15000,
			},
		);

		// #1816: this runner read `result.status` zero times, so a yamllint
		// that rejected its config reported a clean YAML file.
		//
		// No exit-code table: yamllint returns 2 both for "warnings only" and
		// for an argparse usage error, so declaring 2 a rejection would discard
		// real warnings. The discriminator is the STREAM instead. `-f parsable`
		// writes findings to stdout and nothing else; stderr carries usage text
		// and tracebacks. So the gate judges "nothing to parse" on stdout alone,
		// while the parser still reads both streams.
		const raw = `${result.stdout ?? ""}${result.stderr ?? ""}`;
		// #1948: classify on stdout as before, parse both streams as before, and
		// record when a failing run yields nothing.
		const run = parseToolRun(
			"yamllint",
			{
				result,
				output: result.stdout,
				// EXIT TABLE (yamllint 1.35 docs https://yamllint.readthedocs.io/en/stable/): 0 clean; 1 findings; 2 error; other nonzero rejected.
				exitCodes: { ran: [1, 2] },
			},
			// ADR 0009: the finding is attributed to the dispatched path; the parser
			// resolves the tool's project-relative report against the spawn cwd.
			(out) => parseYamllintParsable(out, ctx.filePath, cwd),
			// yamllint's parsable format prints nothing for a clean file (fixture
			// yamllint/real, clean run).
			{ parseOutput: raw, silentWhenClean: true },
		);
		if (run.skipped) return run.skipped;

		const diagnostics = run.diagnostics;
		// #6733: an `ignore:` in the project's config prints nothing at exit 0,
		// like a clean file. `--list-files` names the file only when yamllint
		// would lint it. It also filters by `yaml-files`, so it is asked only for
		// a name the default pattern lists.
		let analysed: boolean | undefined;
		if (
			hasConfig &&
			diagnostics.length === 0 &&
			classifyRunOutcome({ result: result }).kind === "ran" &&
			/\.ya?ml$/.test(ctx.filePath) &&
			!ctx.facts.hasSessionFact(noListingFact(cmd))
		) {
			const listing = await safeSpawnAsync(
				cmd,
				["--list-files", "--", targetRel],
				{ cwd, timeout: 15000 },
			);
			// yamllint before 1.29 refuses the option. There is then no listing to
			// ask, so the file's own run decides.
			if (
				listing.status === 2 &&
				listing.stderr.includes("unrecognized arguments: --list-files")
			) {
				ctx.facts.setSessionFact(noListingFact(cmd), true);
			} else {
				const unread = skipUnlessToolRan("yamllint", { result: listing });
				if (unread) return unread;
				analysed = listing.stdout.trim() !== "";
			}
		}
		// #6735: with no listing to ask, an empty run under an `ignore` key proves
		// nothing about this file.
		if (
			diagnostics.length === 0 &&
			ctx.facts.hasSessionFact(noListingFact(cmd)) &&
			projectConfigIgnoresFiles(path.resolve(cwd, ctx.filePath))
		)
			analysed = false;
		return finishParsedRun({
			tool: "yamllint",
			ctx,
			result,
			diagnostics,
			report: run.report,
			analysed,
		});
	},
};

export default yamllintRunner;
