import { toolAbsentSkip } from "./utils/runner-helpers.js";
import { hasEntries, skipped } from "../types.js";
import * as path from "node:path";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { toolBaseDir } from "../../path-types.js";
import { hasToolConfig } from "../../tool-config-presence.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { PRIORITY } from "../priorities.js";
import { markUnanchored, withOverlayFile } from "./utils/ignore-anchor.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	parseToolRun,
	readReport,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
	secondAnswer,
	reportedPath,
} from "./utils/tool-failure.js";
import { createCwdCachedProbe } from "./utils/runner-helpers.js";
import { classifyRunOutcome } from "./utils/spawn-outcome.js";

const CREDO_PROBE_BUDGET_MS = 10_000;

// Per-cwd cached `mix credo --version` probe (#120), governed by the shared
// availability policy (#1494). The probe returns the spawn result so the policy
// can tell a cold-BEAM timeout from a genuinely absent credo: the 10 s budget
// here is the widest in the repo and the most likely to expire on a slow first
// compile, and latching that as "not installed" used to disable credo for the
// rest of the session.
const probeCredo = createCwdCachedProbe(
	(cwd) =>
		safeSpawnAsync("mix", ["credo", "--version"], {
			timeout: CREDO_PROBE_BUDGET_MS,
			cwd,
		}),
	{ tool: "credo", budgetMs: CREDO_PROBE_BUDGET_MS },
);

// A credo report is an object whose `issues` each name their check, message,
// line and priority; an issue without one makes the report unreadable (#6216).
// The line is null for an issue with no line (Credo.Issue defaults `line_no` to
// nil and the JSON formatter prints it), which reads at line 1 (#6250 r5).
const CREDO_REPORT = {
	fields: {
		issues: {
			list: {
				fields: {
					check: "string",
					message: "string",
					line_no: { nullable: "number" },
					priority: "number",
					filename: { optional: "string" },
					column: { optional: "number" },
				},
			},
		},
	},
} as const satisfies ReportShape;

// `mix credo <file>` is single-file-scoped today, so blanket attribution would
// be correct — but map issue.filename (resolved against cwd) for robustness so
// this stays correct if the invocation ever widens to a directory (#265 A4).
/** `null` is "no credo report" (#5258); `EMPTY_REPORT` is a report holding nothing. */
export function parseCredoJson(
	raw: string,
	fallbackPath: string,
	cwd: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	const output = sink.json(raw, CREDO_REPORT);
	if (!output) return null;
	const ranIn = toolBaseDir(cwd);
	const diagnostics = output.issues.map((issue) => {
		const { filePath, note } = reportedPath(
			ranIn,
			issue.filename,
			fallbackPath,
		);
		return {
			id: `credo:${issue.check}:${issue.line_no ?? 1}`,
			message: `${note}[${issue.check}] ${issue.message}`,
			filePath,
			line: issue.line_no ?? 1,
			column: issue.column ?? 1,
			severity:
				issue.priority <= 10 ? ("error" as const) : ("warning" as const),
			semantic:
				issue.priority <= 10 ? ("blocking" as const) : ("warning" as const),
			tool: "credo",
			rule: issue.check,
			fixable: false,
		};
	});
	// An object whose `issues` is an array: credo's report, holding nothing.
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

/** `credo info --verbose --format json`: the files a run would read. */
const CREDO_INFO_REPORT = {
	fields: { config: { fields: { files: { list: "string" } } } },
} as const satisfies ReportShape;

/** How many files that answer lists; `undefined` when it is no answer. */
function listedFileCount(stdout: string): number | undefined {
	let count: number | undefined;
	readReport(stdout, (out, sink) => {
		const data = sink.json(out.trim(), CREDO_INFO_REPORT);
		if (!data) return null;
		count = data.config.files.length;
		return EMPTY_REPORT;
	});
	return count;
}

/**
 * #5594: credo tests each regex in `files.excluded` against the file's ABSOLUTE
 * path (`String.match?(path, regex)`), so `~r"/\.claude/"` also matches a project
 * checked out under `<root>/.claude/worktrees/<lane>`, and credo then reports
 * "No files found!" for a file it never read. A string entry is not affected:
 * credo expands it from the working directory, the project root. That holds for
 * the top-level `files` and for a check's own `files` param alike
 * (`Sources.find_in_dir`).
 *
 * `mix credo --config-file` replaces the config chain credo would have found, so
 * this script, which credo evaluates as that config, rebuilds the chain with
 * credo's own `ConfigFile.read_or_default` (the same function, the same default
 * config, the same ancestor and `config/` search, over a fresh execution so the
 * script is not read twice) and hands the merged result back unchanged, except
 * for the regexes in each `excluded` list. String entries stay as written. Each
 * regex is decided for this one file (#5606 round 3, rows C3-C13):
 *
 * - it gives the same answer on the real path and on the file's path under a
 *   neutral root (`/pi-lens-anchor/pi-lens-root/lib/a.ex`): that answer;
 * - it matches the real path and also the root alone (`<root>/`): only the
 *   ancestors made it match, so the neutral answer, no;
 * - anything else depends on the root's own path in a way this cannot read, and
 *   the script refuses.
 *
 * A file excluded that way is listed by its absolute path, which credo excludes
 * literally. The project root and the file come from the environment, so the
 * script is one constant and nothing is interpolated into Elixir source.
 *
 * It refuses by raising a message that starts `pi-lens-ignore-unanchored:`
 * (the file lies outside the root, the project's own config did not load, a
 * regex it cannot decide, or this credo lacks the API it calls); credo prints
 * it, and the runner then runs credo on the project's own config.
 */
const CREDO_ANCHOR_OVERLAY = `refuse = fn why -> raise "pi-lens-ignore-unanchored: #{why}" end

try do
  root = System.get_env("PI_LENS_ANCHOR_ROOT") || refuse.("no project root")
  target = System.get_env("PI_LENS_ANCHOR_TARGET") || refuse.("no target file")
  prefix = String.trim_trailing(root, "/") <> "/"

  if not String.starts_with?(target, prefix),
    do: refuse.("the file is outside the project root")

  rel = "/" <> binary_part(target, byte_size(prefix), byte_size(target) - byte_size(prefix))
  overlay = Path.expand(__ENV__.file)

  inner =
    exec
    |> Credo.Execution.get_config_files()
    |> Enum.reject(fn {origin, file, _} -> origin == :file and Path.expand(file) == overlay end)
    |> Enum.reduce(Credo.Execution.build([]), &Credo.Execution.append_config_file(&2, &1))

  dir = Credo.CLI.Filename.remove_line_no_and_column(exec.cli_options.path)
  name = exec.cli_options.switches[:config_name]

  config =
    case Credo.ConfigFile.read_or_default(inner, dir, name) do
      {:ok, config} -> config
      {:error, _} -> refuse.("the project's credo config did not load")
    end

  neutral = "/pi-lens-anchor/pi-lens-root" <> rel

  decide = fn regex ->
    here = Regex.match?(regex, target)

    cond do
      Regex.match?(regex, neutral) == here -> here
      here and Regex.match?(regex, prefix) -> false
      true -> refuse.("a files.excluded regex reads the project's own path")
    end
  end

  anchor_excluded = fn listed ->
    {regexes, others} = Enum.split_with(List.wrap(listed), &match?(%Regex{}, &1))
    if Enum.any?(Enum.map(regexes, decide)), do: others ++ [target], else: others
  end

  excluded = anchor_excluded.(config.files.excluded)

  fix_params = fn params ->
    if Keyword.keyword?(params) do
      Enum.map(params, fn
        {key, files} when key in [:files, :__files__] and (is_map(files) or is_list(files)) ->
          case files[:excluded] do
            nil ->
              {key, files}

            listed ->
              kept = anchor_excluded.(listed)

              {key,
               if(is_map(files),
                 do: Map.put(files, :excluded, kept),
                 else: Keyword.put(files, :excluded, kept)
               )}
          end

        other ->
          other
      end)
    else
      params
    end
  end

  fix_check = fn
    {check, params} when is_list(params) -> {check, fix_params.(params)}
    other -> other
  end

  checks =
    case config.checks do
      %{} = grouped ->
        Map.new(grouped, fn
          {group, list} when is_list(list) -> {group, Enum.map(list, fix_check)}
          other -> other
        end)

      list when is_list(list) ->
        Enum.map(list, fix_check)

      other ->
        other
    end

  %{
    configs: [
      %{
        name: name || "default",
        files: %{included: config.files.included, excluded: excluded},
        checks: checks,
        color: config.color,
        parse_timeout: config.parse_timeout,
        plugins: config.plugins,
        requires: config.requires,
        strict: config.strict
      }
    ]
  }
rescue
  error ->
    reason = String.replace_prefix(Exception.message(error), "pi-lens-ignore-unanchored: ", "")
    refuse.(reason)
end`;

/**
 * What credo prints on stderr when the overlay raises, so the runner can tell a
 * refusal from a finding: its own "Execution halted" line carrying the
 * exception struct. The marker is looked for there only, never in stdout or in
 * a line of the edited file's text that a finding message may quote (#5606 F4).
 */
const CREDO_UNANCHORED_REFUSAL =
	/^warning: Execution halted during [^\n]*%RuntimeError\{message: "pi-lens-ignore-unanchored: ((?:[^"\\\n]|\\.)*)"/m;

const credoRunner: RunnerDefinition = {
	id: "credo",
	appliesTo: ["elixir"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,
	// mix never walks up, so the seam answers for `cwd` alone.
	requiresConfig: (cwd) => hasToolConfig("mix", cwd),

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "credo");

		if (!credoRunner.requiresConfig?.(cwd)) {
			return skipped("not-configured");
		}

		if (!(await probeCredo(cwd))) {
			return toolAbsentSkip(cwd, { checker: probeCredo });
		}

		const absPath = path.resolve(cwd, ctx.filePath);
		const spawnCredo = (
			config: readonly string[],
			env?: NodeJS.ProcessEnv,
			question: readonly string[] = [],
		) =>
			safeSpawnAsync(
				"mix",
				[
					"credo",
					...question,
					"--format",
					"json",
					...(question.length > 0 ? [] : ["--strict"]),
					...config,
					absPath,
				],
				{
					timeout: 30000,
					cwd,
					...(env ? { env } : {}),
					...(question.length > 0 ? { cooldown: false } : {}),
				},
			);
		// #5594: credo runs on the project's own config with its `files.excluded`
		// regexes read from the project root (`CREDO_ANCHOR_OVERLAY`). When the
		// overlay refuses, credo runs on the config as it stands and `finish`
		// withholds a clean answer.
		const spawnAnchored = (question: readonly string[] = []) =>
			withOverlayFile("credo", "anchor.exs", CREDO_ANCHOR_OVERLAY, (file) =>
				spawnCredo(
					["--config-file", file],
					{ PI_LENS_ANCHOR_ROOT: cwd, PI_LENS_ANCHOR_TARGET: absPath },
					question,
				),
			);
		const anchoredRun = await spawnAnchored();
		const refusal = CREDO_UNANCHORED_REFUSAL.exec(anchoredRun.stderr ?? "");
		const result = refusal ? await spawnCredo([]) : anchoredRun;
		const finish = (verdict: RunnerVerdict): RunnerVerdict =>
			refusal
				? markUnanchored("credo", refusal[1] ?? "no reason given", verdict)
				: verdict;

		const parsed = parseToolRun(
			"credo",
			{
				result,
				// EXIT TABLE (Credo 1.7 measured fixture): the nonzero status is a
				// category bitmask. Stock categories set bits 1, 2, 4, 8 and 16, so a
				// stock run exits 1..31; 32..127 come only from custom checks.
				// Admitted statuses (the full bitmask): 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127; rejected statuses: 128+.
				exitCodes: {
					ran: [
						1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
						20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
						37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53,
						54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70,
						71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87,
						88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103,
						104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116,
						117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127,
					],
				},
			},
			(raw, sink) => parseCredoJson(raw, ctx.filePath, cwd, sink),
			{ parseStreams: "stdout-else-stderr" },
		);
		if (parsed.skipped) return parsed.skipped;
		// #6741: an excluded file answers `"issues": []` like a clean one. `credo
		// info` on the same config lists the files a run would read.
		let analysed: boolean | undefined;
		if (
			parsed.diagnostics.length === 0 &&
			parsed.report.kind !== "not-a-report" &&
			classifyRunOutcome({ result }).status === 0
		) {
			const question = ["info", "--verbose"];
			const info = secondAnswer(
				"credo",
				refusal
					? await spawnCredo([], undefined, question)
					: await spawnAnchored(question),
			);
			const count = info && listedFileCount(info.stdout);
			if (count === undefined) return finish(skipped("read-unconfirmed"));
			analysed = count > 0;
		}
		return finish(
			finishParsedRun({
				tool: "credo",
				ctx,
				result,
				diagnostics: parsed.diagnostics,
				report: parsed.report,
				analysed,
			}),
		);
	},
};

export default credoRunner;
