/**
 * Pyright runner for dispatch system
 *
 * Provides real Python type-checking (not just linting).
 * Catches type errors like: result: str = add(1, 2)  # Type "int" not assignable to "str"
 *
 * Requires: pyright (pip install pyright or npm install -g pyright)
 */

import {
	resolveToolCommandWithInstallFallback,
	toolAbsentSkip,
} from "./utils/runner-helpers.js";
import { logExtension } from "../../extension-log.js";
import { getLSPService } from "../../lsp/capabilities.js";
import {
	augmentPythonEnvironment,
	detectPythonEnvironment,
} from "../../python-environment.js";
import { hashText } from "../../finding-identity.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { PRIORITY } from "../priorities.js";
import { coveredByPrimary } from "./utils/primary-cover.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { faultSkip, hasEntries, semanticFor, skipped } from "../types.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	readReport,
	type ReportShape,
	type ShapedReport,
} from "./utils/tool-failure.js";

// A pyright document carries its `generalDiagnostics` array (fixture
// runner-output/pyright/real); a diagnostic with no `message` makes the report
// unreadable (#6216). `range` is omitted when pyright has no location (#1802).
const PYRIGHT_REPORT = {
	fields: {
		summary: {
			optional: { fields: { filesAnalyzed: { optional: "number" } } },
		},
		generalDiagnostics: {
			list: {
				fields: {
					message: "nonempty",
					severity: { optional: "string" },
					file: { optional: "string" },
					rule: { optional: "string" },
					range: {
						optional: {
							fields: {
								start: {
									optional: {
										fields: {
											line: { optional: "number" },
											character: { optional: "number" },
										},
									},
								},
							},
						},
					},
				},
			},
		},
	},
} as const satisfies ReportShape;

const pyrightRunner: RunnerDefinition = {
	id: "pyright",
	appliesTo: ["python"],
	priority: PRIORITY.LSP_FALLBACK,
	timeoutMs: 75_000,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		// #6815: the Pyright server's answer on these bytes is this command's.
		const covered = await coveredByPrimary(ctx, "pyright");
		if (covered) return covered;

		// Always allow pyright CLI fallback even when LSP is enabled.
		// LSP can be present but still fail transiently for a file; in that case,
		// pyright provides a resilient second signal path.
		// When LSP is enabled (not disabled via --no-lsp), connect to the LSP service for this file
		if (!ctx.pi.getFlag("no-lsp")) {
			const lspService = getLSPService();
			await lspService.getClientForFile(ctx.filePath);
		}

		const cwd = resolveRunnerCwd(ctx, "pyright");

		// The registry resolver: the project's venv or node_modules at this cwd,
		// then the managed copy, then PATH, each proven by a version probe (#5410).
		const cmd = await resolveToolCommandWithInstallFallback(cwd, "pyright");
		if (!cmd) return toolAbsentSkip(cwd, { id: "pyright" });

		// Pyright's Node CLI falls back to `python` on PATH when the project has no
		// explicit Pyright config. Apply the same environment the Python LSP uses so
		// a conventional project .venv resolves without shell activation.
		const pythonEnvironment = await detectPythonEnvironment(cwd);
		const env = augmentPythonEnvironment(process.env, pythonEnvironment);
		const result = await safeSpawnAsync(cmd, ["--outputjson", ctx.filePath], {
			timeout: 60000,
			cwd,
			env,
		});

		// Pyright returns non-zero when errors found, that's OK
		if (result.error) {
			return faultSkip("did-not-run");
		}

		// Only a pyright report (an object with its `generalDiagnostics` array)
		// is read; other JSON, text that is no JSON, and an empty stdout are no
		// report (#1839, #5258, #6205 F10/F11): pyright prints its JSON document
		// on every run (fixture pyright/real, clean run), so `finishParsedRun`
		// reads each of them as a parse error at a nonzero exit and as not
		// checked (with its record) at exit 0.
		// #6741: a file the config's `exclude` covers is reported by
		// `summary.filesAnalyzed: 0` alone; its diagnostics read like a clean run.
		let filesAnalyzed: number | undefined;
		const read = readReport(result.stdout || "", (out, sink) => {
			const data = sink.json(out.trim(), PYRIGHT_REPORT);
			if (!data) {
				logExtension({
					subsystem: "runner:pyright",
					message: `JSON parse failed for ${ctx.filePath} — raw output: ${out.trim().slice(0, 200)}`,
					metadata: { filePath: ctx.filePath },
				});
				return null;
			}
			filesAnalyzed = data.summary?.filesAnalyzed ?? undefined;
			const diagnostics = parsePyrightOutput(data, ctx.filePath);
			// A pyright document with its `generalDiagnostics` array, empty here.
			return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
		});

		const verdict = finishParsedRun({
			tool: "pyright",
			ctx,
			result,
			diagnostics: read.diagnostics,
			report: read.report,
			analysed: filesAnalyzed === 0 ? false : undefined,
			classify: (diagnostics) => {
				const hasErrors = diagnostics.some((d) => d.severity === "error");
				return {
					status: hasErrors ? "failed" : "succeeded",
					semantic: hasErrors ? "blocking" : "warning",
				};
			},
		});
		// A clean report with no file count is no proof the file was analysed.
		return filesAnalyzed === undefined &&
			verdict.status === "succeeded" &&
			!hasEntries(verdict.diagnostics)
			? skipped("read-unconfirmed")
			: verdict;
	},
};

/**
 * Map pyright's own severity vocabulary onto the four-tier `Diagnostic.severity`
 * (clients/dispatch/types.ts), the same way `normalizeBiomeSeverity` does for
 * biome-check (#1791) and `normalizeRuleSeverity` does for ast-grep-napi
 * (#1787). Pyright names its info tier `"information"`; `"error"`/`"warning"`
 * pass through as-is. An unrecognized value falls back to `"warning"` — the
 * tier every pyright diagnostic reported at before this fix, so reviving the
 * info tier never silently demotes an existing finding. Pyright has no
 * `"hint"` tier in its own vocabulary, so that tier is unreachable here.
 */
export function normalizePyrightSeverity(
	raw: string | null | undefined,
): Diagnostic["severity"] {
	// oxlint-disable-next-line typescript/switch-exhaustiveness-check -- warning and an absent severity both take the deliberate warning fallback (#1802, the comment below); a case "warning" would be the redundant branch that comment declines.
	switch (raw) {
		case "error":
			return "error";
		case "information":
			return "info";
		// "warning" and any unrecognized value fall back below — the tier
		// every pyright diagnostic reported at before this fix, so reviving
		// the info tier never silently demotes an existing finding. There is
		// no separate `case "warning"` branch: it would be redundant with
		// this default and unprovable as its own branch.
		default:
			return "warning";
	}
}

export function parsePyrightOutput(
	data: ShapedReport<typeof PYRIGHT_REPORT>,
	_filePath: string,
): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const generalDiags = data.generalDiagnostics;

	for (const diag of generalDiags) {
		// Skip if not for this file (pyright may output diagnostics for imports)
		// For now, include all - caller will filter if needed

		// pyright's `range.start.line`/`character` are zero-based (see the
		// `PyrightDiagnostic` note above); `Diagnostic.line`/`column` are
		// one-based, the same convention ast-grep-napi and taplo already
		// convert to (`range.start.line + 1`). `range` itself is omitted when
		// pyright has nothing to point at, so both fall back to line 1.
		const start = diag.range?.start;
		const message = diag.message;
		const severity = normalizePyrightSeverity(diag.severity);
		const line = (start?.line ?? 0) + 1;
		diagnostics.push({
			// #5412: a rule-less finding (a syntax error, say) keys its id on its
			// line and its message, as go vet's id does (`go-vet-<line>-<hash>`).
			// A message-only id gave two identical messages on different lines one
			// id, and within one tool the delta reads `Diagnostic.id` alone, so the
			// second line was held back as already seen.
			id: diag.rule
				? `pyright-${diag.rule}`
				: `pyright-${line}-${hashText(message)}`,
			message,
			filePath: diag.file || _filePath,
			line,
			column: (start?.character ?? 0) + 1,
			severity,
			// Blocking classification stays error-only — reviving the info tier
			// must never widen what fails a turn (`semanticFor`).
			semantic: semanticFor(severity),
			tool: "pyright",
			rule: diag.rule ?? undefined,
		});
	}

	return diagnostics;
}

export default pyrightRunner;
