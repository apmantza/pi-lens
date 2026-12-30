import * as path from "node:path";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { findGlobalBinary } from "../../package-manager.js";
import {
	resolveToolCommandWithInstallFallback,
	toolAbsentSkip,
} from "./utils/runner-helpers.js";
import {
	faultIfCutShort,
	finishParsedRun,
	skipUnlessToolRan,
} from "./utils/tool-failure.js";

/**
 * The trailer of prisma's own validation report, measured on prisma 6.16.2:
 * every schema-error run ends with `Validation Error Count: N` (#3781).
 * Measured on prisma 4.16.2, 5.22.0, 6.16.2 and 7.10.0 (stderr; the runner joins both streams).
 */
const PRISMA_VALIDATION_REPORT = /\bValidation Error Count:\s*\d+/;

function parsePrismaValidateOutput(
	raw: string,
	filePath: string,
): Diagnostic[] {
	const output = raw
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.filter((line) => !line.startsWith("Environment variables loaded"))
		.filter((line) => !line.startsWith("Prisma schema loaded"))
		.join(" ");

	if (!output) return [];

	const message =
		output.match(/Error:\s*(.+)$/i)?.[1]?.trim() ?? // NOSONAR S8786: one line of prisma validate output, bounded only by the 32 MiB spawn output cap; quadratic on a long blank run (#6253)
		output.match(/Validation Error Count:\s*\d+\s*(.+)$/i)?.[1]?.trim() ?? // NOSONAR S8786: one line of prisma validate output, bounded only by the 32 MiB spawn output cap; quadratic on a long digit run (#6253)
		output;
	const lineMatch = output.match(/:(\d+)(?::\d+)?\b/);

	return [
		{
			id: `prisma-validate:${lineMatch?.[1] ?? "1"}`,
			message,
			filePath,
			line: lineMatch ? Number.parseInt(lineMatch[1], 10) : 1,
			column: 1,
			severity: "error",
			semantic: "blocking",
			tool: "prisma-validate",
			rule: "schema",
			fixable: false,
		},
	];
}

/**
 * The command that runs prisma for `cwd`: the registry ladder (the project's
 * own copy from `cwd` to the trusted root, then PATH with a version check, the
 * verdict held in the shared latch, #5410), then a package manager's global bin
 * dir. No copy found is `undefined` (#6744).
 */
async function resolvePrisma(cwd: string): Promise<string | undefined> {
	return (
		(await resolveToolCommandWithInstallFallback(cwd, "prisma")) ??
		(await findGlobalBinary("prisma", ".cmd", cwd))
	);
}

const prismaValidateRunner: RunnerDefinition = {
	id: "prisma-validate",
	appliesTo: ["prisma"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "prisma-validate");
		const cmd = await resolvePrisma(cwd);
		if (!cmd) return toolAbsentSkip(cwd, { id: "prisma" });
		const absPath = path.resolve(cwd, ctx.filePath);
		const result = await safeSpawnAsync(
			cmd,
			["validate", "--schema", absPath],
			{ timeout: 20000, cwd },
		);

		if (result.status === 0) {
			// #5258 known-good form: `prisma validate` exit 0 is "the schema is
			// valid"; it prints that sentence, not a report. Its clean run has no
			// captured fixture (documented behaviour only).
			return finishParsedRun({
				tool: "prisma-validate",
				ctx,
				result,
				diagnostics: [],
				statusIsVerdict: true,
			});
		}

		const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
		const diagnostics = parsePrismaValidateOutput(output, ctx.filePath);
		// #4130: a validate cut short is a fault whatever it printed, including
		// startup lines only. Its findings count only when they are prisma's own
		// validation report (below); any other output goes to the shared
		// parse-error arm.
		const findings = PRISMA_VALIDATION_REPORT.test(output) ? diagnostics : [];
		// #5411: a run that produced no findings AND no output (exit 1 with
		// nothing printed, or killed first) never validated the schema. The seam
		// answers it as a did-not-run skip with its one row; `finishParsedRun`
		// alone would call blank output clean.
		if (findings.length === 0) {
			const skipped = skipUnlessToolRan("prisma-validate", { result, output });
			if (skipped) return skipped;
		}
		const cutShort = faultIfCutShort(result, findings);
		if (cutShort) return cutShort;

		return finishParsedRun({
			tool: "prisma-validate",
			ctx,
			result,
			// #3781: only prisma's own validation report is findings. Any other
			// nonzero output is a tool that never validated, and goes to the shared
			// parse-error arm instead of becoming a blocking "schema" finding.
			diagnostics: findings,
			statusIsVerdict: true,
			classify: () => ({ status: "failed", semantic: "blocking" }),
		});
	},
};

export default prismaValidateRunner;
