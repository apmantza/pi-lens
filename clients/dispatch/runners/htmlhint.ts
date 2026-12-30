import { findNearestConfigFile } from "../../tool-config-presence.js";
import { toolAbsentSkip } from "./utils/runner-helpers.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathsEqual } from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { resolveToolCommandWithInstallFallback } from "./utils/runner-helpers.js";
import { entriesOnly, parseToolRun } from "./utils/tool-failure.js";
import { finishParsedRun } from "./utils/tool-failure.js";
import { semanticFor } from "../types.js";

const HTMLHINT_RULES = {
	"tag-pair": true,
	"attr-no-duplication": true,
	"tagname-lowercase": true,
	"doctype-first": false,
	"spec-char-escape": true,
	"id-unique": true,
};

/**
 * htmlhint globs its target, so a name such as `{a,b}.html` or `[id].html` can
 * match nothing, or another file, and still exit 0 (#6558). A backslash is a
 * separator only on Windows; elsewhere htmlhint rewrites it.
 */
const GLOB_TARGET =
	process.platform === "win32" ? /[*?[\]{}]|[@!+]\(/ : /[*?[\]{}\\]|[@!+]\(/;

function parseHtmlhintOutput(
	raw: string,
	filePath: string,
	cwd: string,
	reportedAs: string,
): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const absTarget = path.resolve(cwd, reportedAs);
	// unix format: "file:line:col: message [severity/rule]"
	const lineRe = /^(.+?):(\d+):(\d+): (.+?) \[(error|warning)\/([^\]]+)\]/;

	for (const line of raw.split("\n")) {
		const match = line.match(lineRe);
		if (!match) continue;
		if (!pathsEqual(path.resolve(cwd, match[1]!), absTarget)) continue;

		const lineNum = parseInt(match[2]!, 10);
		const col = parseInt(match[3]!, 10);
		const message = match[4]!.trim();
		const level = match[5]!;
		const rule = match[6]!.trim();
		const severity = level === "error" ? "error" : "warning";

		diagnostics.push({
			id: `htmlhint-${rule}-${lineNum}`,
			message,
			filePath,
			line: lineNum,
			column: col,
			severity,
			semantic: semanticFor(severity),
			tool: "htmlhint",
			rule,
			fixable: false,
		});
	}

	return diagnostics;
}

/** htmlhint's own line for a `.htmlhintrc` it cannot read; it then lints with its defaults. */
const HTMLHINT_CONFIG_REFUSED = "Config could not be parsed: ";

function refusedHtmlhintConfig(
	output: string,
): { file: string; detail: string } | undefined {
	const line = output
		.split("\n")
		.map((raw) => raw.trim())
		.find((raw) => raw.startsWith(HTMLHINT_CONFIG_REFUSED));
	return line
		? { file: line.slice(HTMLHINT_CONFIG_REFUSED.length), detail: line }
		: undefined;
}

const htmlhintRunner: RunnerDefinition = {
	id: "htmlhint",
	appliesTo: ["html"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "htmlhint");

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "htmlhint");

		if (!cmd) {
			return toolAbsentSkip(cwd, { id: "htmlhint" });
		}

		// htmlhint's --rules flag takes a comma-separated ruleid list
		// ("tag-pair,id-class-value=underline"), NOT a JSON object. The old JSON
		// blob parsed as one bogus rule id, leaving ZERO rules enabled — every
		// file read CLEAN (exit 0, no output) no matter what it contained.
		// Root-caused live against htmlhint 1.x after the tier-1 parser smoke
		// caught htmlhint reporting 0 findings on the planted tag-pair defect.
		// Entries set to false are omitted: under --rules semantics an unlisted
		// rule is off, which is exactly what `false` means here.
		const rulesArg = Object.entries(HTMLHINT_RULES)
			.flatMap(([rule, enabled]) => (enabled === true ? [rule] : []))
			.join(",");
		const absPath = path.resolve(cwd, ctx.filePath);
		// Stdin takes the text, so no name can match; the report then says "stdin".
		const viaStdin = GLOB_TARGET.test(absPath);
		const target = viaStdin ? "stdin" : absPath;
		// #6735: htmlhint reads `.htmlhintrc` only when no `--rules` is passed, so
		// a project that has one is linted by its own rules.
		const ownConfig = findNearestConfigFile(
			path.dirname(absPath),
			".htmlhintrc",
		);
		const result = await safeSpawnAsync(
			cmd,
			[
				// Named, because a stdin run would search from the cwd instead.
				...(ownConfig ? ["--config", ownConfig] : ["--rules", rulesArg]),
				"--format",
				"unix",
				target,
			],
			{
				cwd,
				...(viaStdin && { input: await fs.readFile(absPath, "utf8") }),
			},
		);

		// #1948: htmlhint exits 1 when it finds errors and prints them in `unix`
		// format on stdout. Zero parsed out of a nonzero exit is a parser break.
		const output = result.stdout || result.stderr || "";
		const run = parseToolRun(
			"htmlhint",
			{
				result,
				output,
				// EXIT TABLE (HTMLHint 1.1 measured fixture): 0 clean; 1 findings; 2 error; other nonzero rejected.
				exitCodes: { ran: [1, 2] },
			},
			(out) => entriesOnly(parseHtmlhintOutput(out, ctx.filePath, cwd, target)),
			// `--format unix` prints nothing for a clean file (fixture htmlhint/real).
			{ silentWhenClean: true },
		);
		if (run.skipped) return run.skipped;

		const diagnostics = run.diagnostics;
		return finishParsedRun({
			tool: "htmlhint",
			ctx,
			result,
			diagnostics,
			report: run.report,
			rejectedConfig: refusedHtmlhintConfig(output),
			classify: (diagnostics) => {
				const hasErrors = diagnostics.some((d) => d.severity === "error");
				return {
					status: "failed",
					semantic: hasErrors ? "blocking" : "warning",
				};
			},
		});
	},
};

export default htmlhintRunner;
