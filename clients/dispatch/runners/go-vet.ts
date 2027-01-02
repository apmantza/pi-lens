/**
 * Go vet runner for dispatch system
 *
 * Runs `go vet` for Go files to catch common mistakes.
 */

import { toolAbsentSkip } from "./utils/runner-helpers.js";

import { goClient, goErrorUnjudged, goPackageArg } from "../../go-client.js";
import { classifyRunOutcome } from "./utils/spawn-outcome.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { stripAnsi } from "../../sanitize.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	notWhollyBuilt,
	readReport,
	secondAnswer,
	skipUnlessToolRan,
} from "./utils/tool-failure.js";
import { GO_VET_LINE, parseGoVetOutput } from "./utils/diagnostic-parsers.js";
import type {
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { PRIORITY } from "../priorities.js";
import { hasEntries, skipped } from "../types.js";

const failed = (result: Awaited<ReturnType<typeof safeSpawnAsync>>) =>
	classifyRunOutcome({ result }).status !== 0;

/** The dispatch budget is 40 s; the spawns of one run share this much of it. */
const RUN_BUDGET_MS = 35_000;

const goVetRunner: RunnerDefinition = {
	id: "go-vet",
	appliesTo: ["go"],
	priority: PRIORITY.SPECIALIZED_ANALYSIS,
	timeoutMs: 40_000,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		// Resolve go path using platform-aware lookup (handles system install paths on Windows)
		const goExe = await goClient.findGoPathAsync();
		if (!goExe) {
			return toolAbsentSkip(ctx.cwd);
		}

		// Vet the package containing the file from the module root. ctx.cwd is the
		// go.mod module root (resolveLanguageRootForFile, markers ["go.mod"]).
		const cwd = resolveRunnerCwd(ctx, "go-vet");
		const deadlineAt = Date.now() + RUN_BUDGET_MS;
		const vet = (...args: string[]) =>
			safeSpawnAsync(goExe, ["vet", ...args], {
				timeout: 30000,
				deadlineAt,
				cwd,
			});
		const judge = async (target: string) => {
			const result = await vet(target);
			const alone = target === ctx.filePath;
			let partly = false;

			const raw = stripAnsi(result.stdout + result.stderr);

			// #1816: `go vet` exits nonzero both for "found problems" and for a
			// toolchain failure it never got past — `go.mod file not found in
			// current directory or any parent directory` is the one that bit us
			// (#263). That prose carries no `file:line:col:` prefix, so it parsed to
			// zero diagnostics and the file was reported CLEAN by a vet that never
			// ran. The exit code cannot separate the two cases; the presence of a
			// parsable diagnostic line can, so that is what the gate is handed.
			const parsableLines = raw
				.split("\n")
				.filter((line) => /^.+?:\d+:\d+:/.test(line))
				.join("\n");
			const notRun = skipUnlessToolRan("go-vet", {
				result,
				output: parsableLines,
			});
			if (notRun) return { notRun };

			// createLineParser ignores the output filename and attributes every
			// diagnostic to ctx.filePath, so keep only this file's lines — package
			// vetting reports siblings too. Resolve each output path against the vet
			// cwd before comparing, so go's path FORM (a leading `./` for the
			// module-root package, an absolute path, `.` segments) can't cause the
			// edited file's OWN diagnostics to be silently dropped.
			//
			// #3277: resolving is not enough — the two sides are SPELLED by
			// different actors. `ctx.filePath` is `normalizeMapKey`-canonical
			// (#2016) while go prints its own spelling: `cmd/go` rewrites the
			// package-dir prefix to a cwd-relative one only when the rewrite
			// matches byte-for-byte (`replacePrefix`), even though the check that
			// authorized it (`filepath.Rel`) compares case-insensitively on
			// Windows, so a differently-cased ABSOLUTE path reaches this filter.
			// A bare `===` then drops every line for the edited file and the run
			// is reported clean — the #209 defect. `pathsEqual` asks the
			// filesystem instead of a platform list, so it is also right on a
			// case-folding POSIX mount. It does NOT resolve symlinks on POSIX
			// (`clients/path-utils.ts:181`); nothing here relies on that.
			// A vet that printed something with no diagnostic line in it is no vet
			// report (#5258), not a clean package; a sibling-file line is an entry of
			// the report (the sink), so a nonzero run naming only siblings reads
			// clean: a sibling-file error no longer flags the edited file's turn (it
			// surfaces when that file is itself edited). `finishParsedRun` owns both
			// verdicts. vet prints nothing for a clean package (fixture go-vet/real).
			const read = readReport(
				raw,
				(out, sink) => {
					const relevant: string[] = [];
					let vetLines = 0;
					for (const line of out.split("\n")) {
						const m = line.match(GO_VET_LINE);
						if (!m) continue;
						vetLines += 1;
						if (sink.isTarget(cwd, m[1].trim(), ctx.filePath)) {
							// A file built alone lacks its siblings' names.
							if (alone && goErrorUnjudged(m[4] ?? "", ctx.filePath, true))
								partly = true;
							else relevant.push(line);
						} else
							sink.otherFile({ file: m[1], line: Number(m[2]), message: m[4] });
					}
					if (vetLines === 0) return null;
					const diagnostics = parseGoVetOutput(
						relevant.join("\n"),
						ctx.filePath,
						cwd,
						sink,
					);
					// Vet lines were read, every one about a sibling file.
					return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
				},
				{ silentWhenClean: true },
			);

			return { result, read, partly };
		};

		let target = goPackageArg(cwd, ctx.filePath) ?? ".";
		let run = await judge(target);
		// `go vet` stops at a compile error of any file of the package, and then
		// judged none of it. `-json` exits 0 for findings, so a nonzero exit says
		// so; the file alone may still be judged (the golangci-lint rule, #6775).
		if (
			!run.notRun &&
			failed(run.result) &&
			run.read.diagnostics.length === 0 &&
			!secondAnswer("go-vet", await vet("-json", target))
		)
			run = await judge((target = ctx.filePath));
		if (run.notRun) return run.notRun;
		const { result, read, partly } = run;

		// Everything it said was a name only a sibling could declare.
		if (partly && read.diagnostics.length === 0) return skipped("build-failed");

		const verdict = finishParsedRun({
			tool: "go-vet",
			ctx,
			result,
			diagnostics: read.diagnostics,
			report: read.report,
			classify: () => ({ status: "failed", semantic: "warning" }),
		});
		// A failing run of the file alone did not judge all of it.
		const unjudged =
			target === ctx.filePath &&
			failed(result) &&
			(partly || read.diagnostics.length === 0);
		return unjudged ? notWhollyBuilt(verdict) : verdict;
	},
};

export default goVetRunner;
