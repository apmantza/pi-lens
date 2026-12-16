import * as path from "node:path";
import { PathKeyedMap } from "../../path-keyed-map.js";
import { withMessageIds } from "../../finding-identity.js";
import { isWithinIdentity, normalizeMapKey } from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { truncatedByOutputCap } from "../../spawn-output-cap.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { findNearestDirWithMarker } from "../../workspace-topology.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import {
	resolveToolCommandWithInstallFallback,
	toolBinaryVerdict,
	type AvailabilityOutcome,
} from "./utils/runner-helpers.js";
import { spawnTimedOut } from "./utils/spawn-outcome.js";
import {
	finishParsedRun,
	readReport,
	readReportLines,
	REPORT_LINE,
	skipUnlessToolRan,
} from "./utils/tool-failure.js";
import { findingsResult, hasEntries, semanticFor } from "../types.js";

const inFlightByChartRoot = new PathKeyedMap<Promise<RunnerVerdict>>(
	normalizeMapKey,
);
const HELM_LINT_TIMEOUT_MS = 30_000;
// `helm lint` prints one `[LEVEL]` line per finding for one chart, so nothing
// legitimate approaches 8 MiB: this bounds a wedged or runaway helm rather than
// real lint output, and it is what makes `outputTruncated` reachable for this
// runner at all (#2100). Same value as the sibling report caps.
const MAX_HELM_LINT_OUTPUT_BYTES = 8 * 1024 * 1024;

const SKIPPED: RunnerVerdict = {
	status: "skipped",
	diagnostics: [],
	semantic: "none",
};

function diagnosticLocation(
	message: string,
	chartRoot: string,
): { filePath: string; line?: number; message: string } {
	// helm 4.3.0 does not quote a template name, so `templates/my file.yaml`
	// reaches us with a space in it, in three spellings: `templates/my file.yaml:
	// unable to parse`, `(chart/templates/my file.yaml:5)` and
	// `chart/templates/my file.yaml:1:10` (#4453). A path may hold spaces only
	// after its first slash: prose such as `cannot load values.yaml` has no slash
	// before the file name, so it never joins the path.
	const location = message.match(
		/(?:^|[\s(])((?:[^\s:()\r\n]*\/[^:()\r\n"]*?|[^\s:()\r\n]+)\.(?:ya?ml|tpl|json))(?::(\d+))?(?=[:\s)]|$)/i, // NOSONAR S8786: one line of helm lint output, bounded only by its 8 MiB output cap; quadratic on a long slash run (#6253)
	);
	const [, found, rawLine] = location ?? [];
	if (!found) {
		return { filePath: path.join(chartRoot, "Chart.yaml"), message };
	}
	// A message-leading path is relative to the chart root. One embedded later
	// in the message is spelled `<chart name>/<path>` by helm: drop the chart name.
	const embedded = !message.startsWith(found);
	const relative = embedded ? found.slice(found.indexOf("/") + 1) : found;
	const candidate = path.resolve(chartRoot, relative);
	return {
		filePath: isWithinIdentity(candidate, chartRoot)
			? candidate
			: path.join(chartRoot, "Chart.yaml"),
		line: rawLine ? Number(rawLine) : undefined,
		message,
	};
}

export function parseHelmLintOutput(
	raw: string,
	chartRoot: string,
): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const match = line.trim().match(/^\[(INFO|WARNING|ERROR)\]\s*(.+)$/); // NOSONAR S8786: one trimmed line of helm lint output (8 MiB cap), so no line break inside; no super-linear input found by blank, digit, colon and token-run probes to 16k chars (#6253)
		if (!match) {
			// helm indents multi-line diagnostic detail under its [LEVEL] header
			// (#1342 review): fold continuation text into the open diagnostic
			// instead of silently dropping it.
			const last = diagnostics[diagnostics.length - 1];
			if (last && /^\s+\S/.test(line)) {
				last.message += `
${line.trim()}`;
			}
			continue;
		}
		const level = match[1];
		const location = diagnosticLocation(match[2].trim(), chartRoot);
		const severity =
			level === "ERROR" ? "error" : level === "WARNING" ? "warning" : "info";
		diagnostics.push({
			id: `helm-lint-${level.toLowerCase()}`,
			message: location.message,
			filePath: location.filePath,
			line: location.line,
			column: 1,
			severity,
			semantic: semanticFor(severity),
			tool: "helm-lint",
			rule: level.toLowerCase(),
			fixable: false,
		});
	}
	// After the loop: a message is complete only once its continuations folded.
	return withMessageIds(diagnostics);
}

function failedResult(kind: string, message: string): RunnerVerdict {
	return {
		status: "failed",
		diagnostics: [],
		semantic: "warning",
		failureKind: kind,
		failureMessage: message.slice(0, 200),
	};
}

async function lintChart(
	chartRoot: string,
	cwd: string,
): Promise<RunnerVerdict> {
	const cmd = await resolveToolCommandWithInstallFallback(cwd, "helm");
	if (!cmd) {
		const outcome: AvailabilityOutcome | null = toolBinaryVerdict(
			"helm",
			cwd,
		).outcome;
		return {
			status: "failed",
			diagnostics: [],
			semantic: "warning",
			failureKind: "unavailable",
			failureMessage: `helm unavailable (${outcome ?? "unknown"})`,
		};
	}

	const result = await safeSpawnAsync(cmd, ["lint", chartRoot], {
		cwd,
		timeout: HELM_LINT_TIMEOUT_MS,
		deadlineAt: Date.now() + HELM_LINT_TIMEOUT_MS,
		resourceLabel: "helm-lint",
		maxOutputBytes: MAX_HELM_LINT_OUTPUT_BYTES,
	});
	// FIRST (#2100): the cap kill is OUR SIGTERM, so it also sets
	// `spawnFailure.kind === "killed"` and `failure === "signal"`. Read after
	// those two, a truncated lint was reported as a server_error — helm blamed
	// for output we threw away. A timed-out or aborted run carries
	// `outputTruncated` too, and `truncatedByOutputCap` leaves those to the
	// typed-failure block below so they keep reporting timeout/aborted.
	if (truncatedByOutputCap(result)) {
		return failedResult(
			"parser_error",
			"helm lint output was truncated before parsing completed",
		);
	}
	// A timeout is the budget ending the run, the same `did-not-run` skip every
	// seam runner reports (#5411); it was `failed/timeout` here.
	const timedOut = spawnTimedOut(result)
		? skipUnlessToolRan("helm-lint", { result })
		: null;
	if (timedOut) return timedOut;
	const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
	const diagnostics = parseHelmLintOutput(output, chartRoot);
	const typedFailure = result.spawnFailure?.kind;
	if (typedFailure) {
		const failureKind =
			typedFailure === "tool-not-found"
				? "unavailable"
				: typedFailure === "killed" && result.failure === "aborted"
					? "aborted"
					: "server_error";
		return failedResult(
			failureKind,
			result.error?.message || `helm lint ${typedFailure}`,
		);
	}
	if (result.failure) {
		return failedResult(
			result.failure,
			result.error?.message || `helm lint ${result.failure}`,
		);
	}
	const hasErrorDiagnostic = diagnostics.some(
		(diagnostic) => diagnostic.severity === "error",
	);
	if (result.status !== 0 && !hasErrorDiagnostic) {
		return failedResult(
			output.trim() ? "parser_error" : "server_error",
			output.trim() || "helm lint exited without an error diagnostic",
		);
	}
	// Exit 0 with nothing found is clean only when helm said so: every run ends
	// with its `N chart(s) linted, M chart(s) failed` summary (fixture
	// helm-lint/real, clean run), so output without it is no helm report (#5258).
	if (!hasEntries(diagnostics)) {
		const read = readReport(output, (out) =>
			readReportLines(out, (line) =>
				/chart\(s\) linted/.test(line) ? REPORT_LINE : undefined,
			),
		);
		return finishParsedRun({
			tool: "helm-lint",
			ctx: { filePath: chartRoot },
			result,
			diagnostics,
			report: read.report,
		});
	}
	return findingsResult(diagnostics, {
		status: "succeeded",
		semantic: hasErrorDiagnostic ? "blocking" : "warning",
	});
}

const helmLintRunner: RunnerDefinition = {
	id: "helm-lint",
	appliesTo: ["yaml", "helm-template"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,
	timeoutMs: 35_000,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "helm");
		const workspaceRoot = path.resolve(ctx.projectRoot ?? ctx.cwd);
		const startDir = path.dirname(path.resolve(ctx.filePath));
		const discovered = findNearestDirWithMarker(startDir, "chartYamlPath");
		if (!discovered) return SKIPPED;
		const chartRoot = path.resolve(discovered);
		if (!isWithinIdentity(chartRoot, workspaceRoot)) return SKIPPED;
		const existing = inFlightByChartRoot.get(chartRoot);
		if (existing) return existing;
		const promise = lintChart(chartRoot, cwd).finally(() => {
			if (inFlightByChartRoot.get(chartRoot) === promise)
				inFlightByChartRoot.delete(chartRoot);
		});
		inFlightByChartRoot.set(chartRoot, promise);
		return promise;
	},
};

export default helmLintRunner;
