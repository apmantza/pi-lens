import { toolAbsentSkip } from "./utils/runner-helpers.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectDataDir } from "../../file-utils.js";
import { pathsEqual, relativeInside } from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { hasToolConfig } from "../../tool-config-presence.js";
import { HOOK_WALL_BUDGET_MS } from "../../hook-budgets.js";
import { PRIORITY } from "../priorities.js";
import { classifyRunOutcome } from "./utils/spawn-outcome.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { createAvailabilityChecker } from "./utils/runner-helpers.js";
import {
	entriesOnly,
	finishParsedRun,
	parseToolRun,
	skipUnlessToolRan,
} from "./utils/tool-failure.js";
import { semanticFor, skipped } from "../types.js";

// Per-cwd cached `--version` probes (#120). Before this, each dispatch
// invocation fired a fresh `safeSpawnAsync` per command — once per Elixir
// file save.
const mix = createAvailabilityChecker("mix", ".bat");
const elixirc = createAvailabilityChecker("elixirc", ".bat");

// Elixir 1.16+ emits diagnostics in a multi-line "code snippet" format where
// the file:line:col lives on a trailing `└─ path:line:col` line, several lines
// after the `error:`/`warning:` header:
//
//     warning: variable "x" is unused
//     │
//   3 │     x = 1
//     │     ~
//     │
//     └─ lib/foo.ex:3:5: Foo.bar/0
//
// Older Elixir put the location on the line immediately after `warning:` and
// reported compile errors as a single `** (Kind) path:line:col: message` line.
// We support both so the runner works across toolchain versions.
const ELIXIR_SNIPPET_LOCATION = /└─\s+(.+?):(\d+)(?::(\d+))?(?::|$)/; // NOSONAR S8786: one line of mix compile output, bounded only by the 32 MiB spawn output cap; quadratic on a long run of repeated `└─ ` (#6253)

function parseElixirOutput(
	raw: string,
	filePath: string,
	cwd: string = process.cwd(),
): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const resolvedTarget = path.resolve(cwd, filePath);
	const lines = raw.split(/\r?\n/);

	// elixirc reports paths RELATIVE to its cwd (e.g. `bad.ex`, not the absolute
	// path we passed), so resolve the reported path against the runner cwd — not
	// process.cwd(). Two resolved spellings of ONE file still differ in ways
	// only the filesystem can settle — Elixir 1.16+ normalizes to a lowercase
	// drive letter and forward slashes (`c:/...`), which never string-equals
	// `C:\...` on Windows — so ask `pathsEqual`, the repo's on-disk identity
	// seam, instead of hand-rolling a win32 case fold here. It folds case
	// exactly where the filesystem does and nowhere else, which a
	// `process.platform` test cannot express; `terragrunt.ts:90` asks the same
	// question the same way (#1193).
	const matchesTarget = (sourcePath: string): boolean =>
		pathsEqual(path.resolve(cwd, sourcePath.trim()), resolvedTarget);

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		// Defense-in-depth: cap line length before regex matching. The input is
		// trusted, bounded compiler output and the patterns have no exponential
		// backtracking, but this bounds worst-case work regardless (ReDoS guard).
		if (line.length > 2000) continue;

		// Legacy one-line compile error: ** (CompileError) path:line:col: message
		const syntax = line.match(
			/^\*\* \(([^)]+)\)\s+(.+?):(\d+):(?:(\d+):)?\s*(.+)$/, // NOSONAR S8786: one line of mix compile output, bounded only by the 32 MiB spawn output cap; quadratic on a long blank run followed by a CR (20k chars 126 ms) (#6253)
		);
		if (syntax) {
			const [, kind, sourcePath, lineStr, colStr, message] = syntax;
			if (!matchesTarget(sourcePath)) continue;
			diagnostics.push({
				id: `elixir-check-${kind}-${lineStr}-${colStr || "1"}`,
				message: `[${kind}] ${message.trim()}`,
				filePath,
				line: Number.parseInt(lineStr, 10) || 1,
				column: Number.parseInt(colStr || "1", 10) || 1,
				severity: "error",
				semantic: "blocking",
				tool: "elixir-check",
				rule: kind,
				fixable: false,
			});
			continue;
		}

		// error:/warning: header — may be bare (legacy) or indented (1.16+).
		const header = line.match(/^\s*(error|warning):\s+(.+)$/); // NOSONAR S8786: one line of mix compile output, bounded only by the 32 MiB spawn output cap; quadratic on a long blank run (#6253)
		if (!header) continue;
		const [, severityLabel, message] = header;
		const severity = severityLabel === "error" ? "error" : "warning";

		// New format: scan forward for the `└─ path:line:col` snippet footer.
		let located = false;
		for (
			let lookahead = index + 1;
			lookahead < lines.length && lookahead <= index + 12;
			lookahead++
		) {
			const next = lines[lookahead];
			// A blank gap or another header ends this diagnostic block.
			if (/^\s*(error|warning):\s+/.test(next)) break;
			const snippet = next.match(ELIXIR_SNIPPET_LOCATION);
			if (snippet) {
				const [, sourcePath, lineStr, colStr] = snippet;
				if (matchesTarget(sourcePath)) {
					diagnostics.push({
						id: `elixir-check-${severity}-${lineStr}-${colStr || "1"}`,
						message:
							severity === "error"
								? `[error] ${message.trim()}`
								: message.trim(),
						filePath,
						line: Number.parseInt(lineStr, 10) || 1,
						column: Number.parseInt(colStr || "1", 10) || 1,
						severity,
						semantic: semanticFor(severity),
						tool: "elixir-check",
						rule: severity === "error" ? "error" : "warning",
						fixable: false,
					});
				}
				located = true;
				break;
			}
		}
		if (located) continue;

		// Legacy format: location on the immediately following line.
		const location = lines[index + 1]?.match(/^\s+(.+?):(\d+):(?:(\d+):)?$/); // NOSONAR S8786: one line of mix compile output, bounded only by the 32 MiB spawn output cap; quadratic on a long blank run (#6253)
		if (!location) continue;
		const [, sourcePath, lineStr, colStr] = location;
		if (!matchesTarget(sourcePath)) continue;
		diagnostics.push({
			id: `elixir-check-${severity}-${lineStr}-${colStr || "1"}`,
			message:
				severity === "error" ? `[error] ${message.trim()}` : message.trim(),
			filePath,
			line: Number.parseInt(lineStr, 10) || 1,
			column: Number.parseInt(colStr || "1", 10) || 1,
			severity,
			semantic: semanticFor(severity),
			tool: "elixir-check",
			rule: severity === "error" ? "error" : "warning",
			fixable: false,
		});
	}
	return diagnostics;
}

/** The stack frame that says `mix.exs` itself failed to load. */
const MIX_EXS_LOAD_FRAME = "Mix.CLI.load_mix_exs/1";

/** Whether a mix compile reads `file`, given the project's own `elixirc_paths`. */
function mixCompiles(
	cwd: string,
	file: string,
	compiledPaths: readonly string[],
): boolean {
	const name = path.basename(file);
	if (name === "mix.exs" || relativeInside(cwd, file) === "config/config.exs")
		return true;
	return (
		file.endsWith(".ex") &&
		compiledPaths.some(
			(dir) => relativeInside(path.resolve(cwd, dir), file) !== undefined,
		)
	);
}

const elixirCheckRunner: RunnerDefinition = {
	id: "elixir-check",
	appliesTo: ["elixir"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "elixir-check");
		const absPath = path.resolve(cwd, ctx.filePath);

		let command: string | undefined;
		let args: string[] = [];
		// #6130 R3: ONE wall deadline for the serial mix-then-elixirc search,
		// drawn once and passed down (the dart-analyze seam): each checker's
		// first-use budget otherwise restarts per candidate, and a hanging mix
		// plus a hanging elixirc ran past the 10 s tool_result_edit wall before
		// either verdict could render.
		const availabilityDeadlineAt =
			Date.now() + HOOK_WALL_BUDGET_MS.tool_result_edit;
		const mixProject = hasToolConfig("mix", cwd);
		if (
			mixProject &&
			(await mix.isAvailableAsync(cwd, availabilityDeadlineAt))
		) {
			command = "mix";
			args = ["compile", "--warnings-as-errors"];
		} else if (await elixirc.isAvailableAsync(cwd, availabilityDeadlineAt)) {
			const outDir = path.join(getProjectDataDir(cwd), "elixir-check");
			fs.mkdirSync(outDir, { recursive: true });
			command = "elixirc";
			args = ["-o", outDir, absPath];
		}

		// #5258: mix is probed only in a mix project; elsewhere the skip reads
		// the elixirc probe that decided it.
		if (!command) {
			return toolAbsentSkip(cwd, { checker: mixProject ? mix : elixirc });
		}

		const result = await safeSpawnAsync(command, args, {
			cwd,
			timeout: 30000,
		});
		const raw = `${result.stderr || ""}\n${result.stdout || ""}`;
		const hasProjectContext = command === "mix";
		const parsed = parseToolRun(
			"elixir-check",
			{
				result,
				output: raw,
				// EXIT TABLE (Elixir 1.16 measured fixture): 0 clean; 1 findings; 2 error; other nonzero rejected.
				exitCodes: { ran: [1, 2] },
			},
			(out) =>
				entriesOnly(
					parseElixirOutput(out, ctx.filePath, cwd).map((d) =>
						hasProjectContext
							? d
							: {
									...d,
									// A direct elixirc invocation cannot resolve Mix dependencies.
									// Standalone findings inform the agent, but cannot block it.
									semantic: "warning" as const,
								},
					),
				),
		);
		if (parsed.skipped) return parsed.skipped;

		const stack = raw.split("\n");
		const rejectedConfig =
			hasProjectContext &&
			classifyRunOutcome({ result }).status !== 0 &&
			parsed.diagnostics.length === 0 &&
			stack.some((line) => line.trim().endsWith(MIX_EXS_LOAD_FRAME))
				? {
						file: path.join(cwd, "mix.exs"),
						detail:
							stack.find((line) => line.startsWith("** (")) ?? "mix.exs failed",
					}
				: undefined;

		// #6735: exit 0 says the compiled paths compiled, nothing about a file
		// outside them. mix names them; they are not guessed.
		let analysed: boolean | undefined;
		if (
			hasProjectContext &&
			classifyRunOutcome({ result }).status === 0 &&
			parsed.diagnostics.length === 0
		) {
			const asked = await safeSpawnAsync(
				command,
				[
					"eval",
					'IO.puts(Enum.join(Mix.Project.config()[:elixirc_paths], "\\n"))',
				],
				{ cwd, timeout: 30000, cooldown: false },
			);
			if (
				skipUnlessToolRan("elixir-check", { result: asked }) ||
				classifyRunOutcome({ result: asked }).status !== 0
			)
				return skipped("read-unconfirmed");
			const paths = asked.stdout.split("\n").filter((line) => line.trim());
			analysed = mixCompiles(cwd, absPath, paths);
		}
		return finishParsedRun({
			analysed,
			rejectedConfig,
			tool: "elixir-check",
			// #5258 known-good form: a compile: exit 0 is "it compiled"; its clean run prints `Compiling...` lines (fixture elixir-check/real).
			statusIsVerdict: true,
			ctx,
			result,
			diagnostics: parsed.diagnostics,
			classify: (diagnostics) => {
				const hasBlocking = diagnostics.some((d) => d.semantic === "blocking");
				return {
					status: hasBlocking ? "failed" : "succeeded",
					semantic: hasBlocking ? "blocking" : "warning",
				};
			},
		});
	},
};

export default elixirCheckRunner;
export { parseElixirOutput };
