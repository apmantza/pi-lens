import { toolAbsentSkip } from "./utils/runner-helpers.js";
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

function parseHtmlhintOutput(
	raw: string,
	filePath: string,
	cwd: string,
): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const absTarget = path.resolve(cwd, filePath);
	// unix format: "file:line:col: message [severity/rule]"
	const lineRe = /^(.+?):(\d+):(\d+): (.+?) \[(error|warning)\/([^\]]+)\]/;

	for (const line of raw.split("\n")) {
		const match = line.match(lineRe);
		if (!match) continue;
		if (!pathsEqual(path.resolve(cwd, match[1]!), absTarget)) continue;

		const lineNum = Number.parseInt(match[2]!, 10); // multicriteria probe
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
		const result = await safeSpawnAsync(
			cmd,
			[
				"--rules",
				rulesArg,
				"--format",
				"unix",
				path.resolve(cwd, ctx.filePath),
			],
			{ cwd },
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
			(out) => entriesOnly(parseHtmlhintOutput(out, ctx.filePath, cwd)),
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
