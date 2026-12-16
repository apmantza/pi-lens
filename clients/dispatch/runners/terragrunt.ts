import * as path from "node:path";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { pathsEqual } from "../../path-utils.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { faultSkip, hasEntries } from "../types.js";
import {
	resolveToolCommandWithInstallFallback,
	toolAbsentSkip,
} from "./utils/runner-helpers.js";
import { spawnFailedWithNoOutput } from "./utils/spawn-outcome.js";
import {
	EMPTY_REPORT,
	faultIfCutShort,
	finishParsedRun,
	readReport,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
	type ShapedReport,
} from "./utils/tool-failure.js";
import { semanticFor } from "../types.js";

// One `hcl validate` diagnostic: it names its `summary` or its `detail`, which
// a finding's message is never built without (#6216: a record with neither read
// as a finding with a made-up message). Every other field is optional: a
// locationless error is a finding about the unit. A field of the wrong kind, or
// an `invalid_files` entry with no `diagnostics` array, makes the report
// unreadable.
const TERRAGRUNT_FIELDS = {
	severity: { optional: "unknown" },
	summary: { optional: "string" },
	detail: { optional: "string" },
	range: {
		optional: {
			fields: {
				filename: { optional: "string" },
				start: {
					optional: {
						fields: {
							line: { optional: "number" },
							column: { optional: "number" },
						},
					},
				},
			},
		},
	},
} as const;

const TERRAGRUNT_DIAGNOSTIC = {
	either: [
		{ fields: { ...TERRAGRUNT_FIELDS, summary: "nonempty" } },
		{ fields: { ...TERRAGRUNT_FIELDS, detail: "nonempty" } },
	],
} as const satisfies ReportShape;

type TerragruntDiagnostic = ShapedReport<typeof TERRAGRUNT_DIAGNOSTIC>;

function normalizeSeverity(raw: unknown): "error" | "warning" {
	if (typeof raw === "number") return raw === 1 ? "error" : "warning";
	if (typeof raw === "string" && raw.toLowerCase() === "error") return "error";
	return "warning";
}

/** The diagnostics array, or the older `invalid_files` wrapper's diagnostics. */
function readDiagnostics(
	raw: string,
	sink: ReportSink,
): readonly TerragruntDiagnostic[] | null {
	const list = sink.json(raw, { list: TERRAGRUNT_DIAGNOSTIC });
	if (list) return list;
	const wrapper = sink.json(raw, {
		fields: {
			invalid_files: {
				list: { fields: { diagnostics: { list: TERRAGRUNT_DIAGNOSTIC } } },
			},
		},
	});
	return wrapper ? wrapper.invalid_files.flatMap((f) => f.diagnostics) : null;
}

/**
 * Parse `terragrunt hcl validate --json` output.
 *
 * OBSERVED CONTRACT (captured empirically from terragrunt v1.1.2, win-x64):
 * the payload is a FLAT JSON array of diagnostic objects on stdout, e.g.
 *
 *   [{"range":{"filename":"<ABSOLUTE path>","start":{"line":1,"column":8,...},
 *     "end":{...}},"snippet":{...},"summary":"Unclosed configuration block",
 *     "detail":"...","severity":"error"}]
 *
 * Key facts: `severity` is a STRING ("error"), `range.filename` is an ABSOLUTE
 * path (host separator), and a CLEAN unit prints NOTHING (empty stdout, exit 0)
 * — not `[]`. The nested `{invalid_files:[{diagnostics:[...]}]}` wrapper and the
 * numeric (1=error/2=warning) severity encoding were NOT observed on v1.1.2 and
 * are retained only as a tolerant fallback for other/older shapes.
 * Malformed/unparseable input returns `null` (#5258): it is no report of this
 * tool, which is not the same answer as a clean unit's empty output.
 */
export function parseTerragruntOutput(
	raw: string,
	filePath: string,
	absPath: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	// `hcl validate --json` prints an array of diagnostics (or the older
	// `invalid_files` wrapper); any other JSON is no report.
	const rawDiagnostics = readDiagnostics(raw, sink);
	if (!rawDiagnostics) return null;

	// Resolved against the unit dir, not compared by basename: a unit that
	// includes its parent via find_in_parent_folders() gets diagnostics from a
	// parent terragrunt.hcl, whose basename matches but whose lines do not.
	const unitDir = path.dirname(absPath);
	const diagnostics: Diagnostic[] = [];
	for (const d of rawDiagnostics) {
		const diagFile = d.range?.filename;
		if (diagFile && !pathsEqual(path.resolve(unitDir, diagFile), absPath)) {
			sink.otherFile({
				file: diagFile,
				line: d.range?.start?.line,
				message: d.summary || d.detail,
			});
			continue;
		}
		const line = d.range?.start?.line ?? 1;
		const column = d.range?.start?.column ?? 1;
		const severity = normalizeSeverity(d.severity);
		// The shape admits no record without a non-blank summary or detail.
		const message = d.summary || d.detail || "";
		// No rule code in hcl validate output, so the message carries the identity.
		const idMessage = message
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.slice(0, 80);
		diagnostics.push({
			id: `terragrunt-hclvalidate-${line}-${column}-${idMessage}`,
			message,
			filePath,
			line,
			column,
			severity,
			semantic: semanticFor(severity),
			tool: "terragrunt",
			fixable: false,
		});
	}
	// A JSON array or `invalid_files` object (the owner read each), empty here.
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

/**
 * Runner for `terragrunt hcl validate --json`, the linter for terragrunt units.
 *
 * REQUIRES the redesigned terragrunt CLI: the `terragrunt hcl validate` /
 * `terragrunt hcl fmt` command group replaced the old `hclvalidate`/`hclfmt`
 * top-level commands in the CLI redesign (~terragrunt v0.75; the legacy names
 * were removed in v1.0). Contract verified empirically on terragrunt v1.1.2.
 *
 * Observed exit-code / output table (terragrunt v1.1.2, win-x64):
 *   - clean unit ............ exit 0, EMPTY stdout (no `[]`)
 *   - validation findings ... exit 1, flat JSON array on stdout (+ a log line
 *                             "N HCL validation error(s) found" on stderr)
 *   - unknown command ....... an older binary that predates `hcl validate`
 *                             exits non-zero with the error on STDERR and EMPTY
 *                             stdout; `spawnFailedWithNoOutput` classifies that
 *                             as SKIPPED (never a false blocker, and never a
 *                             false CLEAN — a nonzero exit carries no
 *                             `SpawnResult.error`, so the status has to be part
 *                             of the test).
 *
 * `hcl validate` recursively validates the unit(s) at its working dir; it has no
 * per-file flag (`--filter` takes component filter-syntax, NOT a filename — a
 * bare basename silently matches zero components and suppresses ALL findings,
 * verified on v1.1.2). So we validate the edited file's unit directory and
 * attribute findings back to the edited file by absolute path in
 * parseTerragruntOutput.
 *
 * Misdetection edge: `root.hcl` is filename-detected as terragrunt, so a
 * `root.hcl` that is NOT a terragrunt file still gets validated here — `hcl
 * validate` just checks generic HCL, so a non-terragrunt file fails soft
 * (either clean or a plain HCL diagnostic, never a spurious hard blocker).
 */
const terragruntRunner: RunnerDefinition = {
	id: "terragrunt",
	appliesTo: ["terragrunt"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "terragrunt");

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "terragrunt");
		if (!cmd) return toolAbsentSkip(cwd, { id: "terragrunt" });

		const absPath = path.resolve(cwd, ctx.filePath);
		const fileDir = path.dirname(absPath);
		const result = await safeSpawnAsync(
			cmd,
			["hcl", "validate", "--json", "--non-interactive"],
			{ cwd: fileDir, timeout: 30000 },
		);

		if (spawnFailedWithNoOutput(result)) return faultSkip("did-not-run");

		// A clean unit prints nothing (fixture terragrunt/real, clean run).
		const read = readReport(
			result.stdout || "",
			(out, sink) => parseTerragruntOutput(out, ctx.filePath, absPath, sink),
			{ silentWhenClean: true },
		);
		const diagnostics = read.diagnostics;
		// #4130: a validate cut short is a fault whatever it printed.
		const cutShort = faultIfCutShort(result, diagnostics);
		if (cutShort) return cutShort;
		return finishParsedRun({
			tool: "terragrunt",
			ctx,
			result,
			diagnostics,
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

export default terragruntRunner;
