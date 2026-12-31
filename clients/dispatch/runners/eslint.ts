/**
 * ESLint runner for dispatch system
 *
 * Runs ESLint on JS/TS files when an ESLint config is present in the project.
 * Prefers the local node_modules installation over global.
 *
 * Gate: skips when no ESLint config is detected (project uses Biome/OxLint instead).
 */

import { toolAbsentSkip } from "./utils/runner-helpers.js";
import { hasEntries, skipped } from "../types.js";
import { hasToolConfig } from "../../tool-config-presence.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwdWithReason } from "../../tool-cwd.js";
import { readOnlyCheckInvocation } from "./utils/read-only-check.js";
import { getAutofixCapability } from "../../tool-policy.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import {
	createCwdCachedProbe,
	resolveToolCommand,
} from "./utils/runner-helpers.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	parseToolRun,
	type ReportShape,
	type ReportSink,
} from "./utils/tool-failure.js";
import { semanticFor } from "../types.js";

const ESLINT_PROBE_BUDGET_MS = 5000;

// Per-cwd cached eslint `--version` verification (#120). Before this, every
// dispatch invocation ran a fresh `safeSpawnAsync(cmd, ["--version"])` after
// the local cmd resolution. The probe is cached per cwd because
// `resolveToolCommand("eslint")` is deterministic from cwd; the underlying
// cmd identity is captured inside the probe closure.
//
// The verdict is governed by the shared availability policy (#1494): the probe
// hands back the spawn result, so one stalled probe on the first JS/TS save
// expires on a cooldown instead of disabling eslint for the whole session.
function makeEslintProbe(cmd: string) {
	return createCwdCachedProbe(
		(cwd) =>
			safeSpawnAsync(cmd, ["--version"], {
				timeout: ESLINT_PROBE_BUDGET_MS,
				cwd,
			}),
		{
			tool: "eslint",
			budgetMs: ESLINT_PROBE_BUDGET_MS,
			flightKeyComponent: cmd,
		},
	);
}
const eslintAvailabilityByCmd = new Map<
	string,
	ReturnType<typeof makeEslintProbe>
>();
function getEslintProbe(cmd: string) {
	const existing = eslintAvailabilityByCmd.get(cmd);
	if (existing) return existing;
	const created = makeEslintProbe(cmd);
	eslintAvailabilityByCmd.set(cmd, created);
	return created;
}

// eslint's JSON report is an array of file results, each with its `messages`
// (fixture runner-output/eslint). A result or message that misses a field the
// finding is built from makes the report unreadable (#6205 F28, #6216); a
// file-level message (an ignored file) carries no position, so line and column
// stay optional.
const ESLINT_REPORT = {
	list: {
		fields: {
			filePath: { optional: "string" },
			messages: {
				list: {
					fields: {
						message: "string",
						severity: "number",
						ruleId: { optional: "string" },
						line: { optional: "number" },
						column: { optional: "number" },
						fix: { optional: "unknown" },
					},
				},
			},
		},
	},
} as const satisfies ReportShape;

/** `null` is "no eslint report" (#5258). */
function parseEslintJson(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
): Diagnostic[] | null {
	const results = sink.json(raw, ESLINT_REPORT);
	if (!results) return null;
	const autofix = getAutofixCapability("eslint");
	const diagnostics: Diagnostic[] = [];

	for (const fileResult of results) {
		// #3295: flat config `files`/`ignores` and a directory argv both put a
		// SECOND result in this array; each names its own `filePath`.
		if (
			fileResult.filePath &&
			!sink.isTarget(cwd, fileResult.filePath, filePath)
		) {
			continue;
		}
		for (const msg of fileResult.messages) {
			const severity = msg.severity === 2 ? "error" : "warning";
			diagnostics.push({
				id: `eslint:${msg.ruleId ?? "unknown"}:${msg.line}`,
				message: msg.ruleId ? `${msg.ruleId}: ${msg.message}` : msg.message,
				filePath,
				line: msg.line ?? 1,
				column: msg.column ?? 1,
				severity,
				semantic: semanticFor(severity),
				tool: "eslint",
				rule: msg.ruleId ?? undefined,
				// ESLint's own rules read one file; a plugin's (`import/named`) may not.
				...(msg.ruleId?.includes("/") === false && {
					judgedApart: true as const,
				}),
				fixable: !!msg.fix,
				autoFixAvailable: !!msg.fix && (autofix?.safePipelineAutofix ?? false),
				fixKind:
					!!msg.fix && autofix?.fixKind !== "none"
						? autofix?.fixKind
						: undefined,
			});
		}
	}

	return diagnostics;
}

const eslintRunner: RunnerDefinition = {
	id: "eslint",
	appliesTo: ["jsts"],
	priority: PRIORITY.LINT_SECONDARY,
	requiresConfig: (cwd) => hasToolConfig("eslint", cwd),
	lintsGivenContent: true,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		// `cwd` is where the child starts (the config's directory, #5541); the
		// package the file lives in still answers the install lookup. The gate
		// stays at `cwd`: an anchor is an ESLint config, so it cannot disagree
		// with the package's own answer, and `effective-config.ts` asks it there.
		const resolution = resolveRunnerCwdWithReason(ctx, "eslint");
		const cwd = resolution.cwd;
		const packageDir = resolution.packageDir ?? cwd;

		// Only run if project has an ESLint config.
		if (!eslintRunner.requiresConfig?.(cwd)) {
			return skipped("not-configured");
		}

		const cmd = resolveToolCommand(packageDir, "eslint") ?? "eslint";
		const eslintProbe = getEslintProbe(cmd);
		if (!(await eslintProbe(packageDir))) {
			return toolAbsentSkip(packageDir, { checker: eslintProbe });
		}

		// #5621: given bytes arrive on stdin under the file's real path, so the
		// config, the ignores and the reported `filePath` are the file's.
		const invocation = await readOnlyCheckInvocation({
			tool: "eslint",
			command: cmd,
			cwd,
			args: [
				"--format",
				"json",
				"--no-error-on-unmatched-pattern",
				...(ctx.givenContent === undefined
					? [ctx.filePath]
					: ["--stdin", "--stdin-filename", ctx.filePath]),
			],
		});
		const result = await safeSpawnAsync(invocation.command, invocation.args, {
			timeout: 30000,
			cwd,
			...(ctx.givenContent !== undefined && { input: ctx.givenContent }),
		});

		// Exit table: 0 is clean-or-findings, and 1/2 are ran outcomes whose
		// JSON parser decides whether findings or a parse/config error reached the
		// user. In particular, status 2 carries file-local fatal parse messages
		// as JSON and must not be discarded before parsing.
		//
		// ESLint exits 0 whenever nothing reached ERROR severity — that
		// includes a run that found only warnings (#1954), which also prints a
		// full JSON report. So parse stdout unconditionally and branch on the
		// parsed diagnostic count instead of letting the exit code discard the
		// warning case. `parseStreams` makes stderr only a fallback for a
		// failing run whose stdout went missing; parsing stderr noise on a
		// healthy exit-0 run would turn deprecation chatter into spurious
		// parse-error findings.
		const parsed = parseToolRun(
			"eslint",
			{
				result,
				// EXIT TABLE (ESLint 9.10 docs https://eslint.org/docs/latest/use/command-line-interface): 0 clean; 1 findings; 2 fatal findings/error; other nonzero rejected.
				exitCodes: { ran: [1, 2] },
			},
			(rawOutput, sink) => {
				const read = parseEslintJson(rawOutput, ctx.filePath, cwd, sink);
				// #5258: a report that did not parse (or is no results array) is no
				// report, not an empty one.
				if (read === null) return null;
				// A results array whose entries name nothing for this file.
				return hasEntries(read) ? read : EMPTY_REPORT;
			},
			{ parseStreams: "stdout-else-stderr" },
		);
		if (parsed.skipped) return parsed.skipped;
		return finishParsedRun({
			tool: "eslint",
			ctx,
			result,
			diagnostics: parsed.diagnostics,
			report: parsed.report,
		});
	},
};

export default eslintRunner;
