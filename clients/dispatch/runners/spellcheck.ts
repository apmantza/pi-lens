/**
 * Spellcheck runner for dispatch system
 *
 * Uses typos-cli (Rust-based, fast, zero-config) to check spelling in:
 * - Markdown files (.md, .mdx)
 * - Code comments (optional, if typos is configured)
 *
 * Key features:
 * - Fast (Rust-based, ~10x faster than cspell)
 * - Low false positives (only checks known typos)
 * - Zero-config by default
 * - JSON output for easy parsing
 *
 * Alternative considered: cspell
 * - cspell: More comprehensive, but higher false positives, needs config
 * - typos-cli: Faster, less noise, works out of the box
 *
 * Install: cargo install typos-cli
 * Or: npm install -g typos-cli (if wrapped)
 */

import * as path from "node:path";
import { pathsEqual } from "../../path-utils.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import {
	resolveToolCommandWithInstallFallback,
	toolAbsentSkip,
} from "./utils/runner-helpers.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import {
	classifyRunOutcome,
	type ToolExitCodes,
} from "./utils/spawn-outcome.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	parseToolRun,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
	secondAnswer,
} from "./utils/tool-failure.js";
import { hasEntries, skipped } from "../types.js";

// EXIT TABLE (typos-cli 1.29 docs https://github.com/crate-ci/typos): 0 = no typos, 2 = typos found, 1 = an error that
// stopped the scan. Anything nonzero outside {2} is a rejected invocation.
const TYPOS_EXIT_CODES: ToolExitCodes = { ran: [2] };

/**
 * Parse typos-cli JSON output (JSON Lines format)
 *
 * Each line is a JSON object:
 * {
 *   "path": "file.md",
 *   "line_num": 42,
 *   "byte_offset": 1234,
 *   "typo": "recieve",
 *   "corrections": ["receive"]
 * }
 */
/** Any typos JSONL record names its `type` (`typo`, `binary_file`, ...). */
const TYPOS_RECORD = {
	fields: { type: "string" },
} as const satisfies ReportShape;

// A `typo` record that misses its word makes the report unreadable (#6216). One
// with no `line_num` is a typo in the file's NAME (real typos 1.53 prints
// `{type: typo, path: recieve.md, byte_offset: 0, typo: recieve}`): a finding
// about the whole file, so it reads at line 1 (#6250 F4).
const TYPOS_TYPO = {
	fields: {
		type: "string",
		typo: "nonempty",
		line_num: { optional: "line" },
		path: { optional: "string" },
		corrections: { optional: { list: "string" } },
	},
} as const satisfies ReportShape;

/**
 * `null` is "this output is not a typos report" (#5411); `EMPTY_REPORT` is a
 * report that was read and holds nothing for this file. `finishParsedRun`
 * tells them apart.
 */
function parseTyposOutput(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	const diagnostics: Diagnostic[] = [];
	// A line that reads as a typos record, whatever file it names; none at all
	// means the output was not typos JSONL.
	let readRecords = 0;
	const absTarget = path.resolve(cwd, filePath);

	for (const line of raw.split("\n")) {
		const entry = sink.json(line, TYPOS_RECORD);
		if (!entry) continue;
		readRecords += 1;
		if (entry.type !== "typo") continue;
		const typo = sink.json(line, TYPOS_TYPO);
		if (!typo) continue;
		// #3295: every typos JSONL record names its own `path`; a `typos.toml`
		// `files.extend-exclude` or a directory argv makes that a second file.
		if (typo.path && !pathsEqual(path.resolve(cwd, typo.path), absTarget)) {
			continue;
		}

		const lineNo = typo.line_num ?? 1;
		const corrections = typo.corrections?.join(", ") || "no suggestions";
		const message = `Typo: "${typo.typo}" → ${corrections}`;

		diagnostics.push({
			id: `typos-${lineNo}-${typo.typo}`,
			message,
			filePath,
			line: lineNo,
			column: 1, // typos-cli doesn't provide column, just byte offset
			severity: "warning",
			semantic: "warning",
			tool: "typos",
			rule: "typo",
			fixable: !!typo.corrections?.length,
			autoFixAvailable: false,
			fixKind: typo.corrections?.length ? "suggestion" : undefined,
			fixSuggestion: typo.corrections?.[0],
		});
	}

	if (hasEntries(diagnostics)) return diagnostics;
	// typos JSONL records were read, every one about another file.
	return readRecords > 0 ? EMPTY_REPORT : null;
}

const spellcheckRunner: RunnerDefinition = {
	id: "spellcheck",
	appliesTo: ["markdown"],
	priority: PRIORITY.DOC_QUALITY,
	skipTestFiles: false, // Check docs in test files too

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "spellcheck/typos");
		// Skip if typos-cli is not installed
		const cmd = await resolveToolCommandWithInstallFallback(cwd, "typos");
		if (!cmd) return toolAbsentSkip(cwd, { id: "typos" });

		// Run typos-cli with JSON output
		// --format json: Output JSON Lines
		// --exclude <pattern>: Could be used to exclude code blocks if needed
		// --force-exclude: typos reads a file named on the command line past its
		// own `extend-exclude` without it, and matches an anchored pattern only
		// against a path relative to the directory it runs in (#6741).
		const target = path.relative(cwd, path.resolve(cwd, ctx.filePath));
		const args = ["--format", "json", "--force-exclude", "--", target];

		const result = await safeSpawnAsync(cmd, args, {
			cwd,
			timeout: 15000,
		});

		// #1816: typos-cli exits 0 clean, 2 with typos found, and 1 on an ERROR
		// (unreadable config, bad argument). The `status === 2 || stdout` test
		// below is false for exit 1 with an empty stdout, so a failed run was
		// reported as a clean file. Only 0 and 2 are runs.
		//
		// #1948: parse through the shared seam so an exit-2 run whose JSON lines
		// yield nothing leaves a record. `parseOutput` keeps the historical
		// split: the gate judges "did it run" on stdout, the parser reads both
		// streams.
		const run = parseToolRun(
			"spellcheck",
			{ result, exitCodes: TYPOS_EXIT_CODES },
			(out, sink) => parseTyposOutput(out, ctx.filePath, cwd, sink),
			// typos prints nothing for a clean file (fixture spellcheck/real,
			// clean run).
			{
				parseOutput: `${result.stdout ?? ""}${result.stderr ?? ""}`,
				silentWhenClean: true,
			},
		);
		if (run.skipped) return run.skipped;

		// An excluded file now prints nothing, like a clean one. `--files` names
		// the file only when typos would read it.
		let analysed: boolean | undefined;
		if (
			run.diagnostics.length === 0 &&
			classifyRunOutcome({ result }).status === 0
		) {
			const listing = secondAnswer(
				"spellcheck",
				await safeSpawnAsync(
					cmd,
					["--files", "--force-exclude", "--", target],
					{ cwd, timeout: 15000, cooldown: false },
				),
			);
			if (!listing) return skipped("read-unconfirmed");
			analysed = listing.stdout.trim() !== "";
		}

		return finishParsedRun({
			tool: "spellcheck",
			ctx,
			result,
			diagnostics: run.diagnostics,
			report: run.report,
			analysed,
			classify: () => ({ status: "failed", semantic: "warning" }),
		});
	},
};

export default spellcheckRunner;
