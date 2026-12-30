import { toolAbsentSkip } from "./utils/runner-helpers.js";
import { classifyRunOutcome } from "./utils/spawn-outcome.js";
import * as path from "node:path";
import { pathsEqual } from "../../path-utils.js";
import {
	findLocalBinUpwards,
	isLocalBinTrustRefusal,
	localBinPath,
} from "../../package-manager.js";
import { stripAnsi } from "../../sanitize.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import {
	TAPLO_ENV,
	taploFileArg,
	taploReadNoFile,
} from "../../taplo-file-arg.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import {
	coveringLaneAnswered,
	lspPrimaryCoversFile,
	resolveToolCommandWithInstallFallback,
} from "./utils/runner-helpers.js";
import type { ToolExitCodes } from "./utils/spawn-outcome.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	parseToolRun,
	type ReportAnswer,
	secondAnswer,
} from "./utils/tool-failure.js";
import { hasEntries, semanticFor } from "../types.js";

// Verified against taplo 0.10.0: 0 = clean, 1 = the file is invalid (lint
// findings, or a schema it could not load), 2 = clap rejected the invocation.
//
// #1937 round 2: the parser fix alone turned the old silent-clean into a false
// BLOCKING diagnostic. clap prints `error: unexpected argument '--output'
// EXIT TABLE (taplo 0.9 measured fixture): 0 clean; 1 findings; other nonzero rejected/error.
// found`, which starts with the same lowercase `error:` a real taplo
// diagnostic does, so a mistyped flag would have reddened every valid TOML
// file. Both readings are wrong; the exit code is what separates them.
const TAPLO_EXIT_CODES: ToolExitCodes = { ran: [1] };

/** `error: <summary>` or `warning: <summary>` at the head of a codespan block. */
const HEADER_PATTERN = /^\s*(error|warning):(.*)$/;

/** The box-drawing lead taplo puts on a codespan location line. */
const LOCATION_LEAD = "┌─";

/** The `:line:column` tail of a codespan location line. */
const LOCATION_PATTERN = /^\s*┌─\s+(.+?):(\d+):(\d+)$/; // NOSONAR S8786: one line of taplo output, bounded only by the 32 MiB spawn output cap; quadratic on a long blank run followed by a non-blank (20k chars 166 ms) (#6253)

/**
 * Parse `taplo lint` output (#1937).
 *
 * This parser used to `JSON.parse` a `{ errors: [{ range, message, kind }] }`
 * envelope that taplo has never emitted, fed by a `--output=json` flag taplo
 * has never accepted. Real taplo rejected the flag with exit 2 and a usage
 * error, the JSON parse threw, the catch returned [], and malformed TOML was
 * reported clean. Same shape as the vale parser in #1933.
 *
 * Real taplo 0.10.0 writes codespan diagnostics to STDERR, interleaved with
 * uppercase tracing lines:
 *
 *     error: invalid TOML
 *       ┌─ /path/to/bad.toml:2:9
 *       │
 *     2 │   [package
 *
 * Verified against tests/fixtures/runner-output/taplo/real.captured.json.
 *
 * A header alone is NOT enough to emit a diagnostic. The codespan location
 * line must follow it. clap's own failures start with the same lowercase
 * `error:` and carry no location, so without that requirement a rejected
 * invocation becomes a blocking finding on line 1 of a perfectly valid file
 * (#1937 round 2). The exit-code table in the runner is the primary guard;
 * this is the structural one, and each covers a case the other does not.
 */
/**
 * `null` is "this output is not a taplo report" (#5411); `[]` is a report that
 * was read and holds nothing for this file. `finishParsedRun` tells them apart.
 */
export function parseTaploOutput(
	raw: string,
	filePath: string,
	cwd: string,
): ReportAnswer<Diagnostic> {
	const diagnostics: Diagnostic[] = [];
	// A located codespan for ANY file is a taplo report; a header with no
	// location (clap's own failures, #1937 round 2) is not.
	let located = 0;
	if (!raw.trim()) return null;
	const absTarget = path.resolve(cwd, filePath);
	const lines = stripAnsi(raw ?? "").split(/\r?\n/);

	for (let i = 0; i < lines.length; i++) {
		// Lowercase `error:`/`warning:` starts a diagnostic. taplo's tracing
		// lines are uppercase (`ERROR taplo:lint_files: ...`), so a
		// case-sensitive match keeps them out.
		//
		// Both patterns below trim in code rather than with a trailing `\s*`,
		// and the location one tests for its box-drawing lead separately
		// instead of skipping to it with `.*`. Either shape backtracks
		// super-linearly on a long line, and this parser reads bytes a third
		// party wrote.
		const header = HEADER_PATTERN.exec(lines[i].trimEnd());
		if (!header) continue;
		const severityWord = header[1];
		const summary = header[2].trim();
		if (!summary) continue;

		// The location arrives on a following `┌─ file:line:col` line. Scan a
		// short window rather than assuming adjacency: taplo puts a gutter line
		// between them in some layouts.
		let line: number | null = null;
		let column = 1;
		for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
			if (!lines[j].includes(LOCATION_LEAD)) continue;
			const location = LOCATION_PATTERN.exec(lines[j].trimEnd());
			if (!location) continue;
			located += 1;
			if (!pathsEqual(path.resolve(cwd, location[1]!.trim()), absTarget)) {
				continue;
			}
			line = Number.parseInt(location[2]!, 10) || 1;
			column = Number.parseInt(location[3]!, 10) || 1;
			break;
		}
		if (line === null) continue;

		const severity = severityWord === "warning" ? "warning" : "error";
		diagnostics.push({
			id: `taplo-${severity}-${line}-${column}`,
			message: summary,
			filePath,
			line,
			column,
			severity,
			semantic: semanticFor(severity),
			tool: "taplo",
			rule: `taplo/${severity}`,
			fixable: false,
		});
	}

	if (located === 0) return null;
	// Located codespans were read, every one about another file.
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

/** taplo 0.10's tracing lines for the config it found and then refused. */
const TAPLO_CONFIG_FOUND =
	'INFO taplo:load_config: found configuration file path="';
const TAPLO_CONFIG_REFUSED =
	"WARN taplo:load_config: invalid configuration file error=";

function refusedTaploConfig(
	stderr: string,
): { file?: string; detail: string } | undefined {
	const lines = stripAnsi(stderr)
		.split("\n")
		.map((line) => line.trim());
	const refused = lines.find((line) => line.startsWith(TAPLO_CONFIG_REFUSED));
	if (!refused) return undefined;
	const found = lines.find((line) => line.startsWith(TAPLO_CONFIG_FOUND));
	return {
		...(found && { file: found.slice(TAPLO_CONFIG_FOUND.length, -1) }),
		detail: refused.slice(TAPLO_CONFIG_REFUSED.length),
	};
}

const taploRunner: RunnerDefinition = {
	id: "taplo",
	appliesTo: ["toml"],
	priority: PRIORITY.FORMAT_AND_LINT_PRIMARY,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "taplo");

		// #233, generalized (#3968): the `toml` LSP server IS `taplo lsp` (same
		// binary), so the LSP covers this RUNNER's capability — the covers fact
		// table (clients/lsp/server-covers.ts `toml` → `taplo`) carries the
		// mapping. When that server's lane answered this file earlier in the
		// group, its diagnostics are these — skip the redundant CLI scan. A lane
		// that gave no answer (disabled, skipped, refused, crashed) leaves the
		// CLI to run, so TOML coverage never regresses (#5410).
		const cover = lspPrimaryCoversFile(ctx, "taplo");
		if (cover && coveringLaneAnswered(ctx, cover)) {
			return {
				status: "skipped",
				diagnostics: [],
				semantic: "none",
				// The closed skip taxonomy — the shellcheck lane named its skip
				// since #3968; this lane's identical skip was bare, reading as
				// an unexplained empty output on the delivery surfaces
				// (defect shape 10). F2 adds the claim's provenance beside it.
				skipReason: "covered-by-primary",
				claimSource: cover.claimSource,
				// #4484 round 8: the lane this skip defers to (it answered).
				coveredBy: { runnerId: "lsp", serverId: cover.serverId },
			};
		}

		// Project binary first (#1731, discipline B): the project's own
		// `node_modules/.bin/taplo` (npm `@taplo/cli`), found by the upward walk,
		// wins outright. `findLocalBinUpwards` defaults to `.cmd` on Windows,
		// matching that npm shim. Only when it is absent does the shared
		// resolver (`resolveToolCommandWithInstallFallback`) run its ladder:
		// the project rung from `cwd` to the trusted root, then pi-lens's managed
		// install, then PATH. Its `.exe` (the registry spec) matches pi-lens's
		// OWN managed install, a GitHub-release binary
		// (`clients/installer/index.ts` taplo entry), a different artifact.
		const projectTaplo = findLocalBinUpwards("taplo", cwd);
		let cmd: string | null = localBinPath(projectTaplo) ?? null;
		if (!cmd) {
			cmd = await resolveToolCommandWithInstallFallback(cwd, "taplo");
		}

		// #5258: the walk can refuse an ancestor's taplo the ladder never sees.
		if (!cmd)
			return toolAbsentSkip(cwd, {
				id: "taplo",
				trustRefused: isLocalBinTrustRefusal(projectTaplo),
			});

		const absPath = path.resolve(cwd, ctx.filePath);
		// #1937: `--output=json` is not a taplo flag. taplo rejected it with a
		// usage error, so this runner never linted anything. `--colors never`
		// keeps ANSI escapes out of the bytes the parser reads.
		const args = ["check", "--colors", "never", taploFileArg(absPath)];
		let result = await safeSpawnAsync(cmd, args, {
			cwd,
			timeout: 15000,
			env: TAPLO_ENV,
		});
		// #6735: taplo can exit before its last line, the one that says whether it
		// read the file. A clean exit without it is asked once more.
		if (
			classifyRunOutcome({ result }).status === 0 &&
			taploReadNoFile(result.stderr) === undefined
		)
			result =
				secondAnswer(
					"taplo",
					await safeSpawnAsync(cmd, args, {
						cwd,
						timeout: 15000,
						env: TAPLO_ENV,
						cooldown: false,
					}),
					(answer) =>
						classifyRunOutcome({
							result: answer,
							output: answer.stderr,
							exitCodes: TAPLO_EXIT_CODES,
						}).kind === "ran",
				) ?? result;

		// taplo reports on stderr and leaves stdout empty, so the
		// "nothing to parse" test must read the same string the parser gets —
		// otherwise every real run looks like a failed spawn.
		const raw = result.stderr?.trim() ? result.stderr : (result.stdout ?? "");
		//
		// taplo exits 1 only when a file is INVALID, and it does not always draw
		// a codespan block when it does: a schema it could not load is reported
		// through its tracing output alone. Claiming that file clean would be an
		// outright lie (#1948); `finishParsedRun` reports it as
		// failed/parser_error, the verdict every JSON runner gives a nonzero exit
		// whose output cannot be read (#5411, which replaced taplo's own
		// `skipWhenParsedNothing` skip).
		const run = parseToolRun(
			"taplo",
			{ result, output: raw, exitCodes: TAPLO_EXIT_CODES },
			(out) => parseTaploOutput(out, ctx.filePath, cwd),
		);
		if (run.skipped) return run.skipped;

		const readNoFile = taploReadNoFile(raw);
		const rejectedConfig = refusedTaploConfig(result.stderr ?? "");
		if (
			readNoFile === undefined &&
			!rejectedConfig &&
			run.diagnostics.length === 0 &&
			classifyRunOutcome({ result }).status === 0
		)
			return {
				status: "skipped",
				diagnostics: [],
				semantic: "none",
				skipReason: "read-unconfirmed",
			};

		return finishParsedRun({
			tool: "taplo",
			// #5258 known-good form: its clean run prints tracing `INFO` lines on stderr (fixture taplo/real).
			statusIsVerdict: true,
			ctx,
			result,
			diagnostics: run.diagnostics,
			report: run.report,
			// #6558: a clean verdict from a run that read nothing is not a clean file.
			analysed: !readNoFile,
			rejectedConfig,
			classify: () => ({ status: "failed", semantic: "blocking" }),
		});
	},
};

export default taploRunner;
