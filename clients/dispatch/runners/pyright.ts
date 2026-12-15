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
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { faultSkip, hasEntries, semanticFor } from "../types.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	readReport,
} from "./utils/tool-failure.js";

const pyrightRunner: RunnerDefinition = {
	id: "pyright",
	appliesTo: ["python"],
	priority: PRIORITY.LSP_FALLBACK,
	timeoutMs: 75_000,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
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
		const read = readReport(result.stdout || "", (out) => {
			let data: { generalDiagnostics?: unknown } | null;
			try {
				data = JSON.parse(out.trim()) as {
					generalDiagnostics?: unknown;
				} | null;
			} catch {
				logExtension({
					subsystem: "runner:pyright",
					message: `JSON parse failed for ${ctx.filePath} — raw output: ${out.trim().slice(0, 200)}`,
					metadata: { filePath: ctx.filePath },
				});
				return null;
			}
			if (!Array.isArray(data?.generalDiagnostics)) return null;
			const diagnostics = parsePyrightOutput(data, ctx.filePath);
			// A pyright document with its `generalDiagnostics` array, empty here.
			return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
		});

		return finishParsedRun({
			tool: "pyright",
			ctx,
			result,
			diagnostics: read.diagnostics,
			report: read.report,
			classify: (diagnostics) => {
				const hasErrors = diagnostics.some((d) => d.severity === "error");
				return {
					status: hasErrors ? "failed" : "succeeded",
					semantic: hasErrors ? "blocking" : "warning",
				};
			},
		});
	},
};

interface PyrightDiagnostic {
	severity?: "error" | "warning" | "information";
	message?: string;
	file?: string;
	rule?: string;
	// #1802 fix round: pyright's `--outputjson` output does NOT have a
	// top-level `start`. Each diagnostic carries `range: { start, end }`,
	// and pyright's own docs (docs/command-line.md, "JSON Output") state
	// range positions are zero-based. `range` is omitted entirely when
	// pyright has no location to report, so it must stay optional.
	range?: {
		start?: { line?: number; character?: number };
		end?: { line?: number; character?: number };
	};
}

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
	raw: PyrightDiagnostic["severity"] | undefined,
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
	data: { generalDiagnostics?: unknown },
	_filePath: string,
): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];

	// Pyright JSON output has generalDiagnostics array
	const generalDiags = (
		Array.isArray(data.generalDiagnostics) ? data.generalDiagnostics : []
	) as PyrightDiagnostic[];

	for (const diag of generalDiags) {
		// Skip if not for this file (pyright may output diagnostics for imports)
		// For now, include all - caller will filter if needed

		// pyright's `range.start.line`/`character` are zero-based (see the
		// `PyrightDiagnostic` note above); `Diagnostic.line`/`column` are
		// one-based, the same convention ast-grep-napi and taplo already
		// convert to (`range.start.line + 1`). `range` itself is omitted when
		// pyright has nothing to point at, so both fall back to line 1.
		const start = diag.range?.start;
		const message = diag.message || "Type error";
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
			rule: diag.rule,
		});
	}

	return diagnostics;
}

export default pyrightRunner;
