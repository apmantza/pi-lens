/**
 * Biome check runner for dispatch system
 *
 * Dispatch mode is diagnostics-only.
 * Autofix is handled earlier by the post-write pipeline to avoid
 * mutating files mid-dispatch after LSP sync has already happened.
 */

import { toolAbsentSkip } from "./utils/runner-helpers.js";
import * as path from "node:path";
import { incrementDegradationCount } from "../../degradation-ledger.js";
import { pathsEqual } from "../../path-utils.js";
import { mapWithConcurrency } from "../../dependency-checker.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import {
	biomeConfigArgs,
	getAutofixCapability,
	getJstsLintPolicyForCwd,
} from "../../tool-policy.js";
import { PRIORITY } from "../priorities.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
	PolicySkipReason,
} from "../types.js";
import { faultResult, faultSkip, hasEntries, skipped } from "../types.js";

import { resolveToolCommandWithInstallFallback } from "./utils/runner-helpers.js";
import { readOnlyCheckInvocation } from "./utils/read-only-check.js";
import { resolveRunnerCwd, resolveToolCwd } from "../../tool-cwd.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	readReport,
	recordParsedNothing,
	type ReportShape,
	type ReportSink,
} from "./utils/tool-failure.js";
import { semanticFor } from "../types.js";

// Real `biome lint --reporter=json` output (probed against the shipped 2.5.x
// binary for #1810) carries `location.path`, never `location.source` — the
// field the parser and its fixtures assumed. There is also no `tags` field on
// a real diagnostic; `d.tags?.includes("fixable")` always missed, so
// `fixable`/`autoFixAvailable`/`fixKind` were permanently false. See
// `resolveBiomeFixKinds` for the real fixability signal. A diagnostic with no
// message or start position makes the report unreadable (#6216).
const BIOME_REPORT = {
	fields: {
		diagnostics: {
			list: {
				fields: {
					severity: "string",
					category: { optional: "string" },
					message: "string",
					location: {
						fields: {
							path: { optional: "string" },
							start: { fields: { line: "number", column: "number" } },
						},
					},
				},
			},
		},
	},
} as const satisfies ReportShape;

/**
 * Map biome's own severity vocabulary onto the four-tier `Diagnostic.severity`
 * (clients/dispatch/types.ts), the same way `normalizeRuleSeverity` does for
 * ast-grep-napi post-#1787. Biome's real `lint --reporter=json` output
 * (re-probed live for #1810's review round) spells its info tier `"info"`,
 * not `"information"` — the value this switch matched before, which meant a
 * real info-tier diagnostic fell through the `default` and was silently
 * promoted to `"warning"`, one tier too loud. Every other tier is a direct
 * pass-through; an unrecognized value still falls back to `"warning"` — the
 * tier every biome diagnostic reported at before this fix, so reviving
 * hint/info never silently demotes an existing finding.
 */
export function normalizeBiomeSeverity(
	raw: string | undefined,
): Diagnostic["severity"] {
	switch (raw) {
		case "error":
			return "error";
		case "info":
			return "info";
		case "hint":
			return "hint";
		case "warning":
			return "warning";
		case undefined:
		default:
			return "warning";
	}
}

/** Biome's own fix-safety tier for a rule (`biome explain <rule>`'s "Fix:" line). */
export type BiomeFixKind = "safe" | "unsafe" | "none";

/**
 * A diagnostic's `category` is `"lint/<group>/<ruleName>"` — extracts the
 * bare rule name `biome explain` expects. Returns `undefined` for anything
 * that isn't a `lint/` category (e.g. a parse-error pseudo-category), so
 * callers never look up fixability for a rule that was never a real rule.
 */
export function biomeRuleNameFromCategory(
	category: string | undefined,
): string | undefined {
	if (!category?.startsWith("lint/")) return undefined;
	const parts = category.split("/");
	return parts[parts.length - 1] || undefined;
}

/**
 * `null` is "no biome report": text that is no JSON, JSON without biome's
 * `diagnostics` array (#6205 F3: every biome report carries it, fixture
 * biome-check-json/real, clean run), or a diagnostic that misses a field the
 * finding is built from (#6216). `[]` is a report naming nothing here.
 */
export function parseBiomeJson(
	raw: string,
	filePath: string,
	cwd: string,
	sink: ReportSink,
	fixKindByRule?: ReadonlyMap<string, BiomeFixKind>,
): Diagnostic[] | null {
	const result = sink.json(raw, BIOME_REPORT);
	if (!result) return null;
	const autofix = getAutofixCapability("biome");
	const absTarget = path.resolve(cwd, filePath);

	return result.diagnostics.flatMap((d) => {
		// #3295: `location.path` is biome's own name for the file each
		// diagnostic is about; `biome.json` `files.includes` can widen the
		// run past the argv.
		if (
			d.location.path &&
			!pathsEqual(path.resolve(cwd, d.location.path), absTarget)
		) {
			return [];
		}
		const category = d.category ?? undefined;
		const ruleName = biomeRuleNameFromCategory(category);
		const fixKind = ruleName ? fixKindByRule?.get(ruleName) : undefined;
		const isFixable = fixKind === "safe" || fixKind === "unsafe";

		return [
			{
				id: `biome:${category}:${d.location.start.line}`,
				message: d.message,
				filePath,
				line: d.location.start.line,
				column: d.location.start.column,
				severity: normalizeBiomeSeverity(d.severity),
				semantic: semanticFor(normalizeBiomeSeverity(d.severity)),
				tool: "biome",
				rule: category,
				fixable: isFixable,
				// Mirrors `biomeClient.fixFileAsync`'s own `lint --write` call
				// (no `--unsafe`, clients/biome-client.ts): the pipeline only
				// ever applies SAFE fixes, so only "safe" earns autoFixAvailable.
				autoFixAvailable:
					fixKind === "safe" && (autofix?.safePipelineAutofix ?? false),
				fixKind:
					isFixable && autofix?.fixKind !== "none"
						? autofix?.fixKind
						: undefined,
			},
		];
	});
}

// Process-lifetime cache: a rule's fix kind is a static property of the
// (biome binary, rule name) pair, not of any one diagnostic occurrence, so
// it's resolved once and reused. Keyed on the resolved `cmd` so a different
// biome binary (e.g. a different project's pinned version) never reuses
// another binary's answer. Registered in
// tests/support/session-state-registry.ts as `process_lifetime` — the
// answer cannot change without a different biome binary, which is a
// different cache key, so there is nothing for a session boundary to
// invalidate.
const biomeFixKindCache = new Map<string, BiomeFixKind>();

/** Test-only: drop every cached verdict so a test starts from a clean cache. */
export function _resetBiomeFixKindCacheForTests(): void {
	biomeFixKindCache.clear();
}

const BIOME_FIX_KIND_PATTERN = /^-\s*Fix:\s*(safe|unsafe)\s*$/m;
// The explicit "no fix" statement `biome explain` prints for a rule with no
// autofix at all (e.g. `noConstantCondition`). Matching this SEPARATELY from
// "the safe/unsafe pattern didn't match" is the point (#1810 review F1/F2):
// only a POSITIVE read — either a stated fix tier or this explicit negative
// — is trustworthy enough to cache. Anything else (a differently-shaped
// `explain` output, e.g. a biome 1.x install) is a parse failure, not a
// verdict, and must never be cached as one.
const BIOME_NO_FIX_PATTERN = /^-\s*No fix available\.\s*$/m;

/** At most this many `biome explain` spawns run concurrently (#1810 review F6). */
const EXPLAIN_CONCURRENCY = 4;

/**
 * Resolves each rule referenced by `categories` to its fix kind via
 * `biome explain <rule>` — the one place biome's shipped CLI states
 * fixability as structured text (`- Fix: safe|unsafe`, or `- No fix
 * available.` when absent), sourced live from the running binary's own rule
 * registry rather than a hand-maintained table (#1810; real diagnostics
 * carry no per-occurrence fixability field — see `BiomeDiagnostic`).
 *
 * Only a POSITIVE read is cached: either `- Fix: safe|unsafe` or the
 * explicit `- No fix available.` statement. A spawn failure, a nonzero
 * exit, or output that matches NEITHER pattern (e.g. a biome 1.x install —
 * its `explain` text differs and would otherwise poison every rule as
 * permanently unfixable, #1810 review F1) resolves to `"none"` for THIS
 * call only and is never written to the cache — caching an unparsed result
 * would permanently under-report a genuinely fixable rule for the rest of
 * the process's life (the never-cache-a-transient-failure screen).
 */
export async function resolveBiomeFixKinds(
	cmd: string,
	cwd: string,
	categories: Iterable<string | undefined>,
): Promise<Map<string, BiomeFixKind>> {
	const resolved = new Map<string, BiomeFixKind>();
	const ruleNames = new Set<string>();
	for (const category of categories) {
		const ruleName = biomeRuleNameFromCategory(category);
		if (ruleName) ruleNames.add(ruleName);
	}
	const toResolve: string[] = [];
	for (const ruleName of ruleNames) {
		const cacheKey = `${cmd}::${ruleName}`;
		const cached = biomeFixKindCache.get(cacheKey);
		if (cached === undefined) {
			toResolve.push(ruleName);
		} else {
			resolved.set(ruleName, cached);
		}
	}

	await mapWithConcurrency(toResolve, EXPLAIN_CONCURRENCY, async (ruleName) => {
		const cacheKey = `${cmd}::${ruleName}`;

		const spawned = await safeSpawnAsync(cmd, ["explain", ruleName], {
			timeout: 10000,
			cwd,
		});
		if (spawned.error || spawned.status !== 0) {
			incrementDegradationCount({
				kind: "biome-explain-unavailable",
				subject: ruleName,
				reason: spawned.error
					? `spawn failed: ${spawned.error}`
					: `explain exited ${spawned.status}`,
			});
			resolved.set(ruleName, "none");
			return;
		}

		const stdout = spawned.stdout || "";
		const fixMatch = stdout.match(BIOME_FIX_KIND_PATTERN);
		if (fixMatch) {
			const kind: BiomeFixKind = fixMatch[1] === "safe" ? "safe" : "unsafe";
			biomeFixKindCache.set(cacheKey, kind);
			resolved.set(ruleName, kind);
			return;
		}
		if (BIOME_NO_FIX_PATTERN.test(stdout)) {
			biomeFixKindCache.set(cacheKey, "none");
			resolved.set(ruleName, "none");
			return;
		}

		// Neither pattern matched — an unrecognized `explain` output shape, not
		// a confirmed negative. Resolve to "none" for this call, but leave the
		// cache untouched so the next batch retries against real output.
		incrementDegradationCount({
			kind: "biome-explain-unavailable",
			subject: ruleName,
			reason: "explain output matched neither the Fix nor No-fix pattern",
		});
		resolved.set(ruleName, "none");
	});

	return resolved;
}

// Defer to ESLint/oxlint if the project has explicitly configured one — biome
// runs as the default linter only when no alternative is present. `run()` and
// `policySkip` (the one predicate `effective_config` asks, #5830) both end
// here; which of the two linter-config rules should hold is #5829's decision.
function biomePolicySkip(
	cwd: string,
	selected: readonly string[] | undefined,
): PolicySkipReason | undefined {
	const policy = getJstsLintPolicyForCwd(cwd, selected);
	return !policy.hasBiomeConfig && policy.hasExplicitNonBiomeLinter
		? "configured-non-biome-linter"
		: undefined;
}

/**
 * Biome's report counts the files it read (`summary.changed` and `unchanged`);
 * both zero is a file its own `files.includes` excluded (#6733). Anything else,
 * an unreadable report included, is left to the report reading.
 */
function biomeProcessedNothing(stdout: string): boolean {
	try {
		const summary = (
			JSON.parse(stdout) as {
				summary?: { changed?: unknown; unchanged?: unknown };
			} | null
		)?.summary;
		return summary?.changed === 0 && summary.unchanged === 0;
	} catch {
		return false;
	}
}

const biomeCheckJsonRunner: RunnerDefinition = {
	id: "biome-check-json",
	appliesTo: ["jsts"],
	priority: PRIORITY.FORMAT_AND_LINT_PRIMARY,
	policySkip: (ctx) =>
		biomePolicySkip(
			resolveToolCwd("runner", "biome", ctx.filePath, ctx).cwd,
			ctx.configuredLint?.tools,
		),

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		const cwd = resolveRunnerCwd(ctx, "biome");
		const policySkip = biomePolicySkip(cwd, ctx.configuredLint?.tools);
		if (policySkip) return skipped(policySkip);

		const cmd = await resolveToolCommandWithInstallFallback(cwd, "biome");
		if (!cmd) {
			return toolAbsentSkip(cwd, { id: "biome" });
		}

		// Shared config-args seam (#1247): `biomeClient.fixFileAsync` consumes
		// the same builder, so the user's config / package fallback applies on
		// `lint --write` too.
		const configArg = biomeConfigArgs(cwd);

		// Run biome lint (diagnostics only - format is handled separately)
		const invocation = await readOnlyCheckInvocation({
			tool: "biome",
			command: cmd,
			cwd,
			args: [
				"lint",
				"--reporter=json",
				"--no-errors-on-unmatched",
				...configArg,
				ctx.filePath,
			],
		});
		const checkResult = await safeSpawnAsync(
			invocation.command,
			invocation.args,
			{ timeout: 30000, cwd },
		);

		// Handle spawn errors (e.g., binary not found)
		if (checkResult.error) {
			return faultSkip("did-not-run");
		}

		let fixKindByRule: Map<string, BiomeFixKind> | undefined;
		if (checkResult.status === 0 || checkResult.status === 1) {
			// Cheap pre-parse just to collect rule categories — the real parse
			// (with parseError handling) happens below via parseBiomeJson. A
			// malformed-JSON pre-parse simply yields no categories, and
			// `resolveBiomeFixKinds` no-ops on an empty list (no spawn, an
			// immediately-resolved empty map) — the real parse still surfaces
			// the parseError diagnostic as before.
			let categories: (string | undefined)[] = [];
			try {
				const preParsed = JSON.parse(checkResult.stdout || "{}") as {
					diagnostics?: Array<{ category?: string }>;
				} | null;
				categories = (preParsed?.diagnostics || []).map((d) => d.category);
			} catch {
				categories = [];
			}
			fixKindByRule = await resolveBiomeFixKinds(cmd, cwd, categories);
		}

		// Exit 0 and 1 carry biome's JSON report; any other status has none to
		// read, which the owner judges from the empty reading (#6205).
		let parseError: string | undefined;
		const read = readReport(
			checkResult.status === 0 || checkResult.status === 1
				? checkResult.stdout || ""
				: "",
			(out, sink) => {
				const parsed = parseBiomeJson(
					out,
					ctx.filePath,
					cwd,
					sink,
					fixKindByRule,
				);
				if (parsed === null) {
					parseError =
						"no biome report: not JSON, no `diagnostics` array, or a diagnostic without its message or start position";
					return null;
				}
				// A JSON object carrying biome's `diagnostics` array (the owner
				// read each record) that names nothing for this file.
				return hasEntries(parsed) ? parsed : EMPTY_REPORT;
			},
		);

		if (parseError) {
			const raw = checkResult.stdout || checkResult.stderr || "";
			// #6205 F22: a report biome did not write leaves the owner's one record.
			recordParsedNothing({
				tool: "biome",
				status: checkResult.status ?? null,
				output: raw,
				parsedCount: 0,
				unreadable: true,
			});
			const preview = raw.replace(/\s+/g, " ").slice(0, 160);
			const message =
				"Biome JSON parse failed: " +
				parseError +
				(preview ? " (output preview: " + preview + ")" : "");
			return faultResult(
				{ kind: "parser_error", failureMessage: message },
				{
					id: "biome:parse-error:1",
					message,
					filePath: ctx.filePath,
					line: 1,
					column: 1,
					tool: "biome",
				},
			);
		}

		return finishParsedRun({
			tool: "biome",
			ctx,
			result: checkResult,
			analysed: !biomeProcessedNothing(checkResult.stdout),
			diagnostics: read.diagnostics,
			// A report that failed to parse returned above, so the reading is the
			// owner's verdict on what biome printed (#5258, #6205): an empty
			// stdout at exit 0 is no report, as biome prints one on every run.
			report: read.report,
		});
	},
};

export default biomeCheckJsonRunner;
