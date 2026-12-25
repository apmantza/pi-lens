import { toolAbsentSkip } from "./utils/runner-helpers.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { logLatency } from "../../latency-logger.js";
import { pathsEqual } from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { scannerReportParentDir } from "../../scanner-temp-root.js";
import { configCeiling, resolveRunnerCwd } from "../../tool-cwd.js";
import { hasToolConfig } from "../../tool-config-presence.js";
import { PRIORITY } from "../priorities.js";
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
} from "./utils/tool-failure.js";

const javac = createAvailabilityChecker("javac", ".exe");

function parseJavacOutput(
	raw: string,
	filePath: string,
	cwd: string,
): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const lines = raw.split(/\r?\n/);
	const absTarget = path.resolve(cwd, filePath);

	for (const line of lines) {
		const match = line.match(/^(.*?\.java):(\d+):\s+(error|warning):\s+(.+)$/i); // NOSONAR S8786: one line of javac output, bounded only by the 32 MiB spawn output cap; no super-linear input found by blank, digit, colon and token-run probes to 16k chars (#6253)
		if (!match) continue;

		const [, reportedFile, lineStr, severityLabel, message] = match;
		// Is this reported diagnostic about the file we dispatched for? ONE seam
		// answers that for every runner (#3278): resolve the tool's spelling against
		// the cwd the tool RAN in — never `process.cwd()`, which is the extension's,
		// not the runner's — and compare through `pathsEqual`, the repo's on-disk
		// identity predicate. A bare `===` treats a spelling that differs only in
		// case (the same file on Windows and on a case-folding POSIX mount) as a
		// different file and drops every finding for the edited file (#209, #3277).
		if (!pathsEqual(path.resolve(cwd, reportedFile.trim()), absTarget))
			continue;

		const severity =
			severityLabel.toLowerCase() === "error" ? "error" : "warning";
		const lineNum = Number.parseInt(lineStr, 10) || 1;
		diagnostics.push({
			id: `javac-${severity}-${lineNum}-${message}`,
			message: message.trim(),
			filePath,
			line: lineNum,
			column: 1,
			severity,
			// A standalone single-file javac run has no project classpath. It can
			// report useful syntax/type evidence, but it cannot prove a blocker.
			semantic: "warning",
			tool: "javac",
			rule: "compile",
			fixable: false,
		});
	}

	return diagnostics;
}

/** Remove a run's class files. Never throws: the verdict is already built. */
function discardOutputDir(outputDir: string, filePath: string): void {
	try {
		fs.rmSync(outputDir, { recursive: true, force: true });
	} catch (error) {
		logLatency({
			type: "phase",
			phase: "javac_scratch_leak",
			filePath,
			durationMs: 0,
			metadata: {
				outputDir,
				error: error instanceof Error ? error.message : String(error),
			},
		});
	}
}

/**
 * Run javac into a fresh folder outside the project: without `-d` it writes
 * class files beside the source (#6584). Concurrent checks share nothing and no
 * class file of an earlier check survives. With no folder, javac is not spawned
 * and the answer is a run that never started, which `parseToolRun` records and
 * skips as `did-not-run`.
 */
async function compile(
	cmd: string,
	absPath: string,
	cwd: string,
	filePath: string,
): Promise<Awaited<ReturnType<typeof safeSpawnAsync>>> {
	let outputDir: string;
	try {
		outputDir = fs.mkdtempSync(
			path.join(scannerReportParentDir(), "pi-lens-javac-"),
		);
	} catch (error) {
		const cause = error instanceof Error ? error.message : String(error);
		return {
			error: new Error(`no output folder: ${cause}`),
			status: null,
			stdout: "",
			stderr: "",
		};
	}
	try {
		return await safeSpawnAsync(
			cmd,
			["-Xlint:none", "-proc:none", "-d", outputDir, absPath],
			{ cwd, timeout: 30000 },
		);
	} finally {
		discardOutputDir(outputDir, filePath);
	}
}

const javacRunner: RunnerDefinition = {
	id: "javac",
	appliesTo: ["java"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "javac");
		const absPath = path.resolve(cwd, ctx.filePath);

		// Inside a Maven/Gradle project a classpath-less single-file compile
		// cannot produce a valid verdict: every non-JDK import becomes a
		// "package does not exist" error, and the fallback turns those into
		// false blocking diagnostics (#1877). jdtls owns those projects; this
		// runner keeps its value for standalone files with no build descriptor.
		// Same shared descriptor walk the SpotBugs gate uses.
		if (
			hasToolConfig("javaBuild", path.dirname(absPath), {
				ceiling: configCeiling(ctx.cwd, ctx.projectRoot),
			})
		) {
			ctx.log?.(
				"javac: skipped — file is inside a Maven/Gradle project; a classpath-less compile would emit false positives",
			);
			return { status: "skipped", diagnostics: [], semantic: "none" };
		}

		if (!(await javac.isAvailableAsync(cwd))) {
			return toolAbsentSkip(cwd, { checker: javac });
		}

		const cmd = javac.getCommand(cwd);
		if (!cmd) {
			return toolAbsentSkip(cwd, { checker: javac });
		}
		const result = await compile(cmd, absPath, cwd, ctx.filePath);
		const raw = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();

		const parsed = parseToolRun(
			"javac",
			{
				result,
				output: raw,
				// EXIT TABLE (javac 21 docs https://docs.oracle.com/en/java/javase/21/docs/specs/man/javac.html): 0 clean; 1 findings; 2 error; other nonzero rejected.
				exitCodes: { ran: [1, 2] },
			},
			(output) => entriesOnly(parseJavacOutput(output, ctx.filePath, cwd)),
		);
		if (parsed.skipped) return parsed.skipped;
		return finishParsedRun({
			tool: "javac",
			// #5258 known-good form: a compiler: exit 0 is "it compiled"; `Note:` lines at exit 0 are free-form.
			statusIsVerdict: true,
			ctx,
			result,
			diagnostics: parsed.diagnostics,
			classify: (diagnostics) => ({
				status: diagnostics.some((d) => d.severity === "error")
					? "failed"
					: "succeeded",
				semantic: "warning",
			}),
		});
	},
};

export default javacRunner;
