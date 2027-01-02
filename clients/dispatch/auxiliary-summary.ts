/**
 * #6680: the ONE seam for presenting auxiliary findings in bulk diagnostics
 * results (`lsp_diagnostics` and every `lens_diagnostics` mode).
 *
 * Pure and presentation-only: it classifies primary vs auxiliary rows through
 * the #1488 role predicate, evaluates auxiliary promotion through the owning
 * auxiliary profiles, normalizes rule identity and rule filters, groups the
 * surviving auxiliary rows into a deterministic summary, and fits rendered
 * blocks into the shared character budget. Verdicts that prove clean never
 * read this module's output; callers feed them pre-mode, pre-rule-filter
 * (post-severity) counts.
 */

import { normalizeForLedger } from "../ledger-bounds.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import type { LSPDiagnostic } from "../lsp/client.js";
import { getServerById } from "../lsp/server.js";
import { LSP_SEVERITY_NAMES } from "../lsp/severity-names.js";
import { isAuxiliary } from "../lsp/server-traits.js";
import {
	AUXILIARY_LSP_PROFILES,
	findAuxiliaryProfileForSource,
	type AuxiliaryLspProfile,
} from "./auxiliary-lsp.js";

/** #6680: the character budget every bulk diagnostics surface renders into. */
export const MAX_OUTPUT_CHARS = 16_000;

/** #6680: rows at the head of a first-page summary carry their file count. */
const TOP_SUMMARY_ROWS = 8;

type AuxiliaryMode = "summary" | "full" | "none";

export interface ParsedAuxiliaryParams {
	/** The mode the caller named, when they named one. */
	explicitMode: AuxiliaryMode | undefined;
	/** Explicit mode wins; else a non-empty include list drills down to full. */
	effectiveMode: AuxiliaryMode;
	includeRules: readonly string[] | undefined;
	excludeRules: readonly string[] | undefined;
	ruleOffset: number;
}

type AuxiliaryParamsResult =
	| { ok: true; params: ParsedAuxiliaryParams }
	| {
			ok: false;
			refusal: {
				content: Array<{ type: "text"; text: string }>;
				isError: true;
				details: Record<string, never>;
			};
	  };

const AUXILIARY_MODES: readonly AuxiliaryMode[] = ["summary", "full", "none"];

/**
 * The minimal row shape the seam reads. Both raw LSP diagnostics and the
 * session stores' widget/warning rows satisfy it; a caller adapts a row whose
 * fields are named differently before passing it in.
 */
export interface AuxiliaryRow {
	file?: string | undefined;
	severity: number | string | undefined;
	tool?: string | undefined;
	source?: string | undefined;
	serverId?: string | undefined;
	code?: string | number | undefined;
	rule?: string | undefined;
	flagged?: boolean | undefined;
	semantic?: string | undefined;
	message?: string | undefined;
}

export type AuxiliarySeverityName =
	| "error"
	| "warning"
	| "information"
	| "hint";

const SEVERITY_RANK: Record<AuxiliarySeverityName, number> = {
	error: 4,
	warning: 3,
	information: 2,
	hint: 1,
};

/**
 * Numeric LSP severities and the session stores' words, one vocabulary:
 * the numeric arm reads the shared {@link LSP_SEVERITY_NAMES} owner table,
 * and the word arm mirrors the session severity owner's tiers —
 * `info`/`note`/`help` are the information tier there (`matchesRecordSeverity`
 * in `tools/lens-diagnostics.ts`), never the hint tier.
 */
export function auxiliarySeverityName(
	severity: number | string | undefined,
): AuxiliarySeverityName {
	if (typeof severity === "number") {
		const name = LSP_SEVERITY_NAMES[severity];
		return name === "error" || name === "warning" || name === "information"
			? name
			: "hint";
	}
	const word = (severity ?? "").trim().toLowerCase();
	if (word === "error") return "error";
	if (word === "warning" || word === "warn") return "warning";
	if (
		word === "information" ||
		word === "info" ||
		word === "note" ||
		word === "help"
	) {
		return "information";
	}
	return "hint";
}

function auxiliarySeverityRank(severity: AuxiliarySeverityName): number {
	return SEVERITY_RANK[severity];
}

/**
 * Tool ids whose findings are auxiliary when no LSP server row answers the
 * question: the auxiliary LSP profiles' tools plus the in-process auxiliary
 * runners. Compilers, type-checkers, project linters, and heavyweight
 * analyzers are deliberately absent, so they stay primary.
 */
const AUXILIARY_TOOL_IDS: ReadonlySet<string> = new Set([
	...AUXILIARY_LSP_PROFILES.map((profile) => profile.tool.toLowerCase()),
	"ast-grep-napi",
	"tree-sitter",
	"fact-rules",
	"markdownlint",
]);

function refusal(text: string): AuxiliaryParamsResult {
	return {
		ok: false,
		refusal: {
			content: [{ type: "text" as const, text }],
			isError: true,
			details: {},
		},
	};
}

function parseRuleList(
	name: "includeRules" | "excludeRules",
	value: unknown,
): { values: string[] } | { error: string } {
	if (value === undefined) return { values: [] };
	if (!Array.isArray(value)) {
		return {
			error: `${name} must be an array of rule strings (for example ["ast-grep:nested-ternary"] or ["typos:*"]).`,
		};
	}
	const values: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") {
			return {
				error: `${name} entries must be strings; received ${typeof entry}.`,
			};
		}
		const trimmed = entry.trim();
		if (
			trimmed.length === 0 ||
			trimmed.startsWith(":") ||
			trimmed.endsWith(":")
		) {
			return {
				error: `${name} entry "${entry}" is malformed. Use "tool:rule", a bare "rule", or a "tool:*" wildcard.`,
			};
		}
		values.push(trimmed);
	}
	return { values };
}

/**
 * Fail-closed parsing of the four #6680 parameters, matching the shape of
 * `unknownSeverityRefusal`: an unrecognized value refuses the whole call
 * instead of silently presenting the wrong rows.
 */
export function parseAuxiliaryParams(params: {
	auxiliary?: unknown;
	includeRules?: unknown;
	excludeRules?: unknown;
	ruleOffset?: unknown;
}): AuxiliaryParamsResult {
	let explicitMode: AuxiliaryMode | undefined;
	if (params.auxiliary !== undefined) {
		if (
			typeof params.auxiliary !== "string" ||
			!(AUXILIARY_MODES as readonly string[]).includes(params.auxiliary)
		) {
			return refusal(
				`Unknown auxiliary mode "${params.auxiliary === null ? "null" : normalizeForLedger(params.auxiliary)}". Accepted modes: ${AUXILIARY_MODES.join(", ")}.`,
			);
		}
		explicitMode = params.auxiliary as AuxiliaryMode;
	}
	const include = parseRuleList("includeRules", params.includeRules);
	if ("error" in include) return refusal(include.error);
	const exclude = parseRuleList("excludeRules", params.excludeRules);
	if ("error" in exclude) return refusal(exclude.error);
	let ruleOffset = 0;
	if (params.ruleOffset !== undefined) {
		if (
			typeof params.ruleOffset !== "number" ||
			!Number.isInteger(params.ruleOffset) ||
			params.ruleOffset < 0
		) {
			return refusal(
				`ruleOffset must be an integer >= 0; received ${params.ruleOffset === null ? "null" : normalizeForLedger(params.ruleOffset)}.`,
			);
		}
		ruleOffset = params.ruleOffset;
	}
	const includeRules = include.values.length > 0 ? include.values : undefined;
	const excludeRules = exclude.values.length > 0 ? exclude.values : undefined;
	return {
		ok: true,
		params: {
			explicitMode,
			effectiveMode:
				explicitMode ?? (includeRules !== undefined ? "full" : "summary"),
			includeRules,
			excludeRules,
			ruleOffset,
		},
	};
}

/**
 * The auxiliary profile a row belongs to, by serverId first, then by the
 * source its profile names (`Semgrep` -> opengrep), then by tool. This is
 * what lets the raw LSP surface (`source: "Semgrep"`, no tool) and the
 * session surface (`tool: "opengrep"`) canonicalize to the same tool.
 */
function profileToolOf(row: AuxiliaryRow): string | undefined {
	const profile = profileForRow(row);
	return profile === undefined ? undefined : profile.tool.trim().toLowerCase();
}

/**
 * The row's normalized tool id: trimmed, lowercased, never blank. An
 * auxiliary profile wins over every spelling beside it; the generic
 * `"lsp"` widget/dispatch tag is a placeholder, not an identity, so a
 * present `source` (`ts`) outranks it — that is what makes a session row
 * (`tool: "lsp"`, `source: "ts"`, `rule: "ts:2345"`) and the raw row
 * (`source: "ts"`, `code: 2345`) share the key `ts:2345`.
 */
function auxiliaryToolOf(row: AuxiliaryRow): string {
	const profileTool = profileToolOf(row);
	if (profileTool !== undefined && profileTool.length > 0) return profileTool;
	const tool = (row.tool ?? "").trim().toLowerCase();
	if (tool.length > 0 && tool !== "lsp") return tool;
	const source = (row.source ?? "").trim().toLowerCase();
	if (source.length > 0) return source;
	const serverId = (row.serverId ?? "").trim().toLowerCase();
	if (serverId.length > 0) return serverId;
	return tool.length > 0 ? tool : "(unknown)";
}

interface AuxiliaryRuleIdentity {
	tool: string;
	rule: string;
	key: string;
}

/**
 * The row's normalized rule identity. A numeric code stringifies; a missing
 * or blank rule reads `(no-rule)`; redundant leading `tool:`/`source:`
 * prefixes are stripped REPEATEDLY, so `ast-grep:ast-grep:no-alert`,
 * `opengrep:Semgrep:rule-x`, and a session widget's `Semgrep:rule-x` all
 * canonicalize to the one key their raw row produces.
 */
export function auxiliaryRuleIdentity(
	row: AuxiliaryRow,
): AuxiliaryRuleIdentity {
	const tool = auxiliaryToolOf(row);
	const raw =
		row.rule !== undefined && row.rule !== null
			? String(row.rule)
			: row.code !== undefined && row.code !== null
				? String(row.code)
				: "";
	let rule = raw.trim();
	const prefixes = [
		tool,
		(row.source ?? "").trim().toLowerCase(),
		(row.tool ?? "").trim().toLowerCase(),
		(row.serverId ?? "").trim().toLowerCase(),
	].filter((prefix) => prefix.length > 1);
	let stripped = true;
	while (stripped && rule.length > 0) {
		stripped = false;
		for (const prefix of prefixes) {
			const head = `${prefix}:`;
			if (rule.toLowerCase().startsWith(head)) {
				rule = rule.slice(head.length).trim();
				stripped = true;
				break;
			}
		}
	}
	if (rule.length === 0) rule = "(no-rule)";
	return { tool, rule, key: `${tool}:${rule}` };
}

/** Case-insensitive rule-pattern match: `tool:*`, `tool:rule`, or a bare rule. */
function auxiliaryRuleMatches(
	identity: AuxiliaryRuleIdentity,
	pattern: string,
): boolean {
	const wanted = pattern.trim().toLowerCase();
	if (wanted.endsWith(":*")) {
		return identity.tool === wanted.slice(0, -2);
	}
	if (wanted.includes(":")) {
		return (
			identity.key.toLowerCase() === wanted ||
			identity.rule.toLowerCase() === wanted
		);
	}
	return identity.rule.toLowerCase() === wanted;
}

function matchesAnyPattern(
	identity: AuxiliaryRuleIdentity,
	patterns: readonly string[] | undefined,
): boolean {
	return (
		patterns !== undefined &&
		patterns.some((pattern) => auxiliaryRuleMatches(identity, pattern))
	);
}

/**
 * The rule filter over a post-severity population: include keeps matches,
 * exclude drops matches and wins over include. Both primary and auxiliary
 * rows pass through it.
 */
export function applyAuxiliaryRuleFilter<T extends AuxiliaryRow>(
	rows: readonly T[],
	params: ParsedAuxiliaryParams,
): { kept: T[]; filteredOutCount: number } {
	if (params.includeRules === undefined && params.excludeRules === undefined) {
		return { kept: [...rows], filteredOutCount: 0 };
	}
	const kept: T[] = [];
	for (const row of rows) {
		const identity = auxiliaryRuleIdentity(row);
		if (matchesAnyPattern(identity, params.excludeRules)) continue;
		if (
			params.includeRules !== undefined &&
			!matchesAnyPattern(identity, params.includeRules)
		)
			continue;
		kept.push(row);
	}
	return { kept, filteredOutCount: rows.length - kept.length };
}

function profileForRow(row: AuxiliaryRow): AuxiliaryLspProfile | undefined {
	if (row.serverId !== undefined && row.serverId.trim().length > 0) {
		const byServer = AUXILIARY_LSP_PROFILES.find(
			(profile) => profile.serverId === row.serverId,
		);
		if (byServer !== undefined) return byServer;
	}
	const bySource = findAuxiliaryProfileForSource(row.source);
	if (bySource !== undefined) return bySource;
	// Inline candidate spellings, never `auxiliaryToolOf` (which reads the
	// profile back through here — that pair recursed).
	for (const candidate of [row.tool, row.source, row.serverId]) {
		const tool = (candidate ?? "").trim().toLowerCase();
		if (tool.length === 0) continue;
		const byTool = AUXILIARY_LSP_PROFILES.find(
			(profile) => profile.tool.toLowerCase() === tool,
		);
		if (byTool !== undefined) return byTool;
	}
	return undefined;
}

/**
 * Primary vs auxiliary for one row (#1488): a present `serverId` asks the
 * role predicate over its registered server, falling back to the auxiliary
 * profile its `source` names; an absent one asks the auxiliary tool ids.
 */
export function isAuxiliaryRow(row: AuxiliaryRow): boolean {
	if (row.serverId !== undefined && row.serverId.trim().length > 0) {
		const server = getServerById(row.serverId);
		if (server !== undefined) return isAuxiliary(server);
		if (findAuxiliaryProfileForSource(row.source) !== undefined) return true;
	}
	if (AUXILIARY_TOOL_IDS.has(auxiliaryToolOf(row))) return true;
	const sourceTool = (row.source ?? "").trim().toLowerCase();
	return sourceTool.length > 0 && AUXILIARY_TOOL_IDS.has(sourceTool);
}

/**
 * Whether an auxiliary row promotes inline in `summary` mode: a flagged or
 * already-blocking row always does; a profile row does when its profile's
 * blocking policy (`allowBlocking(cwd)` + `semantic`) says blocking; a
 * profile-less auxiliary promotes only at error severity. This is what keeps
 * a non-blocking Opengrep `auto` error summarized on the raw-LSP surface too,
 * where no retag has downgraded it yet.
 */
export function isPromotedAuxiliaryRow(
	row: AuxiliaryRow,
	cwd: string,
): boolean {
	if (row.flagged === true) return true;
	if (row.semantic === "blocking") return true;
	const profile = profileForRow(row);
	if (profile === undefined) {
		return auxiliarySeverityName(row.severity) === "error";
	}
	const blockingAllowed = profile.allowBlocking?.(cwd) ?? false;
	const numericSeverity =
		typeof row.severity === "number"
			? row.severity
			: auxiliarySeverityName(row.severity) === "error"
				? 1
				: auxiliarySeverityName(row.severity) === "warning"
					? 2
					: auxiliarySeverityName(row.severity) === "information"
						? 3
						: 4;
	// SAFETY: profile.semantic reads only severity/code/source/serverId/range;
	// the synthetic 0:0-0:1 range and defaults above satisfy that read.
	const lspLike = {
		severity: numericSeverity,
		message: row.message ?? "",
		code: row.code ?? row.rule,
		source: row.source,
		serverId: row.serverId,
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 1 },
		},
	} as unknown as LSPDiagnostic;
	try {
		return profile.semantic(lspLike, { blockingAllowed }) === "blocking";
	} catch {
		// A throwing profile must not lose the row or crash the render: it
		// stays unpromoted (summarized), and the failure records once per
		// profile so the degradation is observable, not silent.
		recordDegradationOnce({
			kind: "auxiliary-profile-semantic-failed",
			subject: profile.serverId ?? profile.tool,
			reason:
				"auxiliary profile semantic() threw during promotion check; row treated as not promoted",
		});
		return false;
	}
}

/**
 * Split a post-rule-filter population into primary rows, promoted auxiliary
 * rows (inline in every mode except `none`), and the auxiliary remainder the
 * effective mode presents as a summary (`summary`), inline (`full`), or not
 * at all (`none`).
 */
function partitionAuxiliaryRows<T extends AuxiliaryRow>(
	rows: readonly T[],
	params: ParsedAuxiliaryParams,
	cwd: string,
): { primary: T[]; promoted: T[]; rest: T[] } {
	const primary: T[] = [];
	const promoted: T[] = [];
	const rest: T[] = [];
	for (const row of rows) {
		if (!isAuxiliaryRow(row)) {
			primary.push(row);
		} else if (
			params.effectiveMode !== "none" &&
			isPromotedAuxiliaryRow(row, cwd)
		) {
			promoted.push(row);
		} else {
			rest.push(row);
		}
	}
	return { primary, promoted, rest };
}

interface AuxiliaryRuleSummary {
	key: string;
	tool: string;
	rule: string;
	severity: AuxiliarySeverityName;
	count: number;
	files: number;
}

/**
 * Group auxiliary rows by canonical rule key. Severity is the highest seen
 * for the key; ordering is severity desc, count desc, then key asc by
 * code-unit comparison, so the page a `ruleOffset` names is deterministic.
 */
export function buildAuxiliarySummary(
	rows: readonly AuxiliaryRow[],
): AuxiliaryRuleSummary[] {
	const groups = new Map<
		string,
		AuxiliaryRuleSummary & { fileSet: Set<string> }
	>();
	for (const row of rows) {
		const identity = auxiliaryRuleIdentity(row);
		const severity = auxiliarySeverityName(row.severity);
		let group = groups.get(identity.key);
		if (group === undefined) {
			group = {
				key: identity.key,
				tool: identity.tool,
				rule: identity.rule,
				severity,
				count: 0,
				files: 0,
				fileSet: new Set<string>(),
			};
			groups.set(identity.key, group);
		}
		group.count += 1;
		if (
			auxiliarySeverityRank(severity) > auxiliarySeverityRank(group.severity)
		) {
			group.severity = severity;
		}
		if (row.file !== undefined && row.file.length > 0)
			group.fileSet.add(row.file);
	}
	const summaries: AuxiliaryRuleSummary[] = [];
	for (const group of groups.values()) {
		group.files = group.fileSet.size;
		delete (group as { fileSet?: Set<string> }).fileSet;
		summaries.push(group);
	}
	summaries.sort(
		(a, b) =>
			auxiliarySeverityRank(b.severity) - auxiliarySeverityRank(a.severity) ||
			b.count - a.count ||
			(a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
	);
	return summaries;
}

/**
 * One summary row line. The file count rides only on a first-page head
 * row (`ruleOffset === 0`, index within the top {@link TOP_SUMMARY_ROWS})
 * whose rule spans more than one file — a single-file count and a
 * later-page count carry no information (spec §2.5).
 */
export function auxiliarySummaryRowLine(
	row: AuxiliaryRuleSummary,
	absoluteIndex: number,
	ruleOffset = 0,
): string {
	const head =
		ruleOffset === 0 && absoluteIndex < TOP_SUMMARY_ROWS && row.files > 1
			? ` (${row.files} files)`
			: "";
	return `  - ${row.key} [${row.severity}] \u00d7${row.count}${head}`;
}

interface AuxiliarySummaryCounts {
	errors: number;
	warnings: number;
	information: number;
	hints: number;
	files: number;
	tools: Array<{ tool: string; count: number }>;
}

export function auxiliarySummaryCounts(
	rows: readonly AuxiliaryRow[],
	summary: readonly AuxiliaryRuleSummary[],
): AuxiliarySummaryCounts {
	const counts: AuxiliarySummaryCounts = {
		errors: 0,
		warnings: 0,
		information: 0,
		hints: 0,
		files: 0,
		tools: [],
	};
	const fileSet = new Set<string>();
	// Severity totals count INDIVIDUAL rows. A group's
	// severity is only its highest row's tier (kept for sorting and the
	// rule-summary label), so adding the whole group count at that tier
	// overstated it (1 warning + 2 hints rendered as "3 warnings").
	for (const row of rows) {
		if (row.file !== undefined && row.file.length > 0) fileSet.add(row.file);
		const severity = auxiliarySeverityName(row.severity);
		if (severity === "error") counts.errors += 1;
		else if (severity === "warning") counts.warnings += 1;
		else if (severity === "information") counts.information += 1;
		else counts.hints += 1;
	}
	counts.files = fileSet.size;
	const byTool = new Map<string, number>();
	for (const group of summary) {
		byTool.set(group.tool, (byTool.get(group.tool) ?? 0) + group.count);
	}
	counts.tools = [...byTool.entries()]
		.map(([tool, count]) => ({ tool, count }))
		.sort(
			(a, b) =>
				b.count - a.count || (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0),
		);
	return counts;
}

function severityClause(counts: AuxiliarySummaryCounts): string {
	const parts: string[] = [];
	if (counts.errors > 0)
		parts.push(`${counts.errors} error${counts.errors === 1 ? "" : "s"}`);
	if (counts.warnings > 0)
		parts.push(`${counts.warnings} warning${counts.warnings === 1 ? "" : "s"}`);
	if (counts.information > 0) parts.push(`${counts.information} information`);
	if (counts.hints > 0)
		parts.push(`${counts.hints} hint${counts.hints === 1 ? "" : "s"}`);
	return parts.length > 0 ? parts.join(", ") : "0 findings";
}

/**
 * The summary block's header lines. `remainingCount` is the number of
 * auxiliary rows the summary stands for (the promoted rows render inline
 * above it, so they are not counted again here).
 */
function auxiliarySummaryHeaderLines(
	summary: readonly AuxiliaryRuleSummary[],
	counts: AuxiliarySummaryCounts,
	remainingCount: number,
): string[] {
	const lines = [
		`Auxiliary summary (${remainingCount} remaining \u2014 ${severityClause(counts)} across ${counts.files} file${counts.files === 1 ? "" : "s"}):`,
	];
	if (counts.tools.length > 0) {
		lines.push(
			`  Tools: ${counts.tools.map((entry) => `${entry.tool}=${entry.count}`).join(", ")}`,
		);
	}
	lines.push(
		`  Rule types (${summary.length} active \u2014 all named; top ${TOP_SUMMARY_ROWS} show file counts):`,
	);
	return lines;
}

/** The inspect hint that names the way to drill into the summarized rows. */
function auxiliaryInspectLine(toolName: string | undefined): string {
	const tool = toolName ?? "the diagnostics tool";
	return `  Inspect: run ${tool} with auxiliary="full" or includeRules=["tool:rule"] (narrow with paths if truncated).`;
}

/** The `auxiliary="none"` disclosure: omitted rows are counted, never hidden. */
function auxiliaryOmittedLine(
	count: number,
	rows: readonly AuxiliaryRow[],
): string {
	const counts = { errors: 0, warnings: 0, information: 0, hints: 0 };
	for (const row of rows) {
		const severity = auxiliarySeverityName(row.severity);
		if (severity === "error") counts.errors += 1;
		else if (severity === "warning") counts.warnings += 1;
		else if (severity === "information") counts.information += 1;
		else counts.hints += 1;
	}
	return (
		`Auxiliary findings omitted (auxiliary="none"): ${count} finding${count === 1 ? "" : "s"} ` +
		`(${counts.errors} error${counts.errors === 1 ? "" : "s"}, ${counts.warnings} warning${counts.warnings === 1 ? "" : "s"}, ${counts.information} information, ${counts.hints} hint${counts.hints === 1 ? "" : "s"}). ` +
		`Pass auxiliary="summary" or auxiliary="full" to inspect.`
	);
}

/** The all-filtered-out disclosure: a filter result never reads as clean. */
function ruleFilteredOutLine(filteredOutCount: number): string {
	return `No diagnostics matched the active rule filters (${filteredOutCount} finding${filteredOutCount === 1 ? "" : "s"} excluded by includeRules/excludeRules).`;
}

/**
 * The partial-filter disclosure: some rows matched and
 * are shown, so the exclusion is counted beside them instead of hidden.
 * Reserved for the not-all-filtered case; {@link ruleFilteredOutLine} owns
 * the all-filtered wording.
 */
export function partialRuleFilteredOutLine(
	filteredOutCount: number,
	shownCount: number,
): string {
	return `${filteredOutCount} finding${filteredOutCount === 1 ? "" : "s"} excluded by the active rule filters (includeRules/excludeRules); ${shownCount} matched.`;
}

/** The out-of-range page note; it carries no `nextRuleOffset`. */
function ruleOffsetOutOfRangeLine(
	ruleOffset: number,
	summaryLength: number,
): string {
	return `Auxiliary summary: ruleOffset=${ruleOffset} exceeds ${summaryLength} auxiliary rule types (no rows shown).`;
}

interface BudgetedText {
	text: string;
	keptBlocks: string[][];
	omittedByBlock: number[];
	truncatedByChars: boolean;
}

/**
 * Assemble `before` lines, priority blocks (highest first), disclosure lines,
 * and `after` lines into text within {@link MAX_OUTPUT_CHARS} (or
 * `maxChars`): when the whole exceeds the budget, lines come off the END of
 * the lowest-priority non-empty block, one at a time, rebuilding the
 * disclosure from the exact omitted counts until the text fits. Reserved
 * lines are never dropped; if they alone exceed the budget the text is
 * returned over budget rather than truncated mid-disclosure. A block's
 * protected prefix (`protectedPrefixCounts`, clamped to the block length)
 * is reserved the same way: pops never take it, so a heading inside its
 * own block stays above its rows and renders even when every row is popped.
 */
export function assembleBudgetedText(
	parts: {
		before: readonly string[];
		blocks: string[][];
		protectedPrefixCounts?: readonly number[];
		after?: readonly string[];
	},
	disclosureFor: (
		omittedByBlock: readonly number[],
		keptBlocks: readonly string[][],
	) => string[],
	maxChars: number = MAX_OUTPUT_CHARS,
): BudgetedText {
	// Select the retained prefixes ONCE from precomputed
	// cumulative line lengths, then render the final text once. The pre-fix
	// loop re-joined every surviving line (and re-derived the disclosure)
	// after each single pop — O(N^2) in the surviving text (1,854ms at 4,000
	// summary rows on the review probe). Disclosure length is >= 0, so the
	// first fitting pop count is never below the no-disclosure crossing;
	// binary-search that crossing on prefix sums, then walk upward from it
	// (pop, re-measure with the real disclosure) to the same first fitting
	// state the sequential loop found — disclosure calls stay bounded by the
	// deficit pops, not by the number of dropped lines.
	const prefixSums = parts.blocks.map((block) => {
		const sums = [0];
		for (const line of block) sums.push(sums[sums.length - 1]! + line.length);
		return sums;
	});
	const afterLines = parts.after ?? [];
	let staticLength = 0;
	for (const line of parts.before) staticLength += line.length;
	for (const line of afterLines) staticLength += line.length;
	const staticCount = parts.before.length + afterLines.length;
	const lengthFor = (
		keptCounts: readonly number[],
		extraLines: readonly string[] = [],
	): number => {
		let sum = staticLength;
		let count = staticCount;
		for (let index = 0; index < keptCounts.length; index++) {
			sum += prefixSums[index]![keptCounts[index]!];
			count += keptCounts[index]!;
		}
		for (const line of extraLines) {
			sum += line.length;
			count += 1;
		}
		return count === 0 ? 0 : sum + count - 1;
	};
	const protectedCounts = parts.blocks.map((block, index) =>
		Math.max(
			0,
			Math.min(parts.protectedPrefixCounts?.[index] ?? 0, block.length),
		),
	);
	const keptCountsForPops = (pops: number): number[] => {
		const counts = parts.blocks.map((block) => block.length);
		let remaining = pops;
		for (let index = counts.length - 1; index >= 0 && remaining > 0; index--) {
			const capacity = counts[index]! - protectedCounts[index]!;
			const take = Math.min(remaining, capacity);
			counts[index]! -= take;
			remaining -= take;
		}
		return counts;
	};
	const totalBlockLines = parts.blocks.reduce(
		(total, block, index) => total + block.length - protectedCounts[index]!,
		0,
	);
	let low = 0;
	let high = totalBlockLines;
	while (low < high) {
		const mid = (low + high) >> 1;
		if (lengthFor(keptCountsForPops(mid)) <= maxChars) high = mid;
		else low = mid + 1;
	}
	const initialCounts = keptCountsForPops(low);
	const keptBlocks = parts.blocks.map((block, index) =>
		block.slice(0, initialCounts[index]!),
	);
	let disclosure: string[] = [];
	for (;;) {
		const omitted = parts.blocks.map(
			(block, index) => block.length - keptBlocks[index]!.length,
		);
		disclosure = omitted.some((count) => count > 0)
			? disclosureFor(omitted, keptBlocks)
			: [];
		if (
			lengthFor(
				keptBlocks.map((block) => block.length),
				disclosure,
			) <= maxChars
		)
			break;
		let popped = false;
		for (let index = keptBlocks.length - 1; index >= 0; index--) {
			if (keptBlocks[index]!.length > protectedCounts[index]!) {
				keptBlocks[index]!.pop();
				popped = true;
				break;
			}
		}
		if (!popped) break;
	}
	const text = [
		...parts.before,
		...keptBlocks.flat(),
		...disclosure,
		...afterLines,
	].join("\n");
	const omittedByBlock = parts.blocks.map(
		(block, index) => block.length - keptBlocks[index]!.length,
	);
	return {
		text,
		keptBlocks,
		omittedByBlock,
		truncatedByChars: omittedByBlock.some((count) => count > 0),
	};
}

interface AuxiliarySummaryBlock {
	headerLines: string[];
	rowLines: string[];
	outOfRangeLine: string | undefined;
	inspectLine: string;
}

/**
 * The whole summary block for one page: header lines, the row lines from
 * `ruleOffset` on (every remaining rule type named, subject only to the
 * caller's character budget), and the inspect hint. An out-of-range offset
 * yields the counts, the explicit note and no row lines.
 */
export function buildAuxiliarySummaryBlock(
	rows: readonly AuxiliaryRow[],
	summary: readonly AuxiliaryRuleSummary[],
	params: ParsedAuxiliaryParams,
	toolName: string | undefined,
): AuxiliarySummaryBlock {
	const inspectLine = auxiliaryInspectLine(toolName);
	if (summary.length === 0) {
		return {
			headerLines: [],
			rowLines: [],
			outOfRangeLine: undefined,
			inspectLine,
		};
	}
	const headerLines = auxiliarySummaryHeaderLines(
		summary,
		auxiliarySummaryCounts(rows, summary),
		rows.length,
	);
	if (params.ruleOffset >= summary.length) {
		return {
			headerLines: [],
			rowLines: [],
			// The counts stay above the note: a page past the end must not read
			// as a report without auxiliary errors (refs #6680).
			outOfRangeLine: [
				...headerLines,
				ruleOffsetOutOfRangeLine(params.ruleOffset, summary.length),
			].join("\n"),
			inspectLine,
		};
	}
	return {
		headerLines,
		rowLines: summary
			.slice(params.ruleOffset)
			.map((entry, index) =>
				auxiliarySummaryRowLine(
					entry,
					params.ruleOffset + index,
					params.ruleOffset,
				),
			),
		outOfRangeLine: undefined,
		inspectLine,
	};
}

/** The priority kind of one report block, named in its omission clause. */
type AuxiliaryReportBlockKind =
	| "primary"
	| "promoted"
	| "summary"
	| "rest"
	| "listing"
	| "fileErrors";

/**
 * One priority block of a diagnostics report: prebuilt lines (preamble such
 * as a heading, then one line per row, then optional trailing separator
 * lines) plus the rows those lines render, so the assembler can state EXACT
 * omitted counts from the final kept lines instead of each surface
 * re-deriving them from its own kept-line arithmetic.
 */
interface AuxiliaryReportBlockSpec<T = unknown> {
	kind: AuxiliaryReportBlockKind;
	lines: readonly string[];
	/** Rows `lines` renders, in order. Summary blocks pass their row lines. */
	rows: readonly T[];
	/** Leading non-row lines (a heading, a blank separator, the summary header). */
	preambleCount?: number;
	/** Leading lines the budget never pops (a heading reserved above its rows). */
	protectedPrefixCount?: number;
	isErrorRow?: (row: T) => boolean;
}

interface AuxiliaryReportResult {
	text: string;
	truncatedByChars: boolean;
	keptBlocks: string[][];
	/** Lines dropped per block, in block order. */
	omittedByBlock: number[];
	/** Rows surviving per block, derived from the final kept lines. */
	keptRowCounts: number[];
	/** Rows dropped per block, in block order. */
	omittedRowsByBlock: unknown[][];
	/** Rows surviving per block, after any error-first ranking, in block order. */
	keptRowsByBlock: unknown[][];
	/** Error rows the char budget dropped (excludes `priorOmittedErrors`). */
	charOmittedErrors: number;
	nextRuleOffset: number | undefined;
}

const REPORT_OMISSION_LABEL: Record<
	Exclude<AuxiliaryReportBlockKind, "summary">,
	string
> = {
	primary: "primary finding(s) not shown",
	promoted: "promoted auxiliary finding(s) not shown",
	rest: "auxiliary finding(s) not shown",
	listing: "listing line(s) not shown",
	fileErrors: "file error(s) not shown",
};

/** Priority tier of one listing entry. */
type AuxiliaryListingTier = 0 | 1 | 2 | 3;

/**
 * The report block kind per {@link AuxiliaryListingTier}: primary errors
 * and other primary rows both ride the `primary` omission clause, promoted
 * auxiliary the `promoted` clause, other auxiliary the `rest` clause.
 */
export const AUXILIARY_TIER_BLOCK_KINDS = [
	"primary",
	"primary",
	"promoted",
	"rest",
] as const;

interface TieredListingEntry<E> {
	line: string;
	/** 0 primary error, 1 other primary, 2 promoted auxiliary, 3 other auxiliary. */
	tier: AuxiliaryListingTier;
	entry: E;
}

interface TieredListingGroup<E> {
	header: string;
	/** Non-row lines trailing the group's first (highest-priority) tier. */
	trailerLines?: readonly string[];
	entries: readonly TieredListingEntry<E>[];
}

/**
 * Regroup a file-ordered listing into priority-tier blocks: within a
 * tier, groups keep their original order and each group repeats its
 * header once per tier it appears in; trailer lines ride
 * the group's first tier. A group with no entries (e.g. a stale-age label
 * whose rows were all summarized) keeps its header and trailer in the
 * other-primary tier instead of vanishing. Callers use this only when the
 * file-ordered listing would be char-cut, so an uncut report renders
 * byte-identical to the single-listing layout.
 */
export function buildTieredListingBlocks<E>(
	groups: readonly TieredListingGroup<E>[],
): Array<{
	lines: string[];
	entries: E[];
	/** Parallel to `lines` (`undefined` for header/trailer lines), so a
	 * block-spec `rows` array stays line-aligned and the assembler's
	 * kept-row formula counts exactly the surviving lines. */
	lineEntries: Array<E | undefined>;
}> {
	const tiers: Array<{
		lines: string[];
		entries: E[];
		lineEntries: Array<E | undefined>;
	}> = [0, 1, 2, 3].map(() => ({ lines: [], entries: [], lineEntries: [] }));
	for (const group of groups) {
		if (group.entries.length === 0) {
			const block = tiers[1]!;
			block.lines.push(group.header);
			block.lineEntries.push(undefined);
			for (const line of group.trailerLines ?? []) {
				block.lines.push(line);
				block.lineEntries.push(undefined);
			}
			continue;
		}
		let trailerPlaced = false;
		for (let tier = 0; tier < 4; tier++) {
			const inTier = group.entries.filter((entry) => entry.tier === tier);
			if (inTier.length === 0) continue;
			const block = tiers[tier]!;
			block.lines.push(group.header);
			block.lineEntries.push(undefined);
			for (const entry of inTier) {
				block.lines.push(entry.line);
				block.entries.push(entry.entry);
				block.lineEntries.push(entry.entry);
			}
			if (!trailerPlaced && group.trailerLines !== undefined) {
				for (const line of group.trailerLines) {
					block.lines.push(line);
					block.lineEntries.push(undefined);
				}
				trailerPlaced = true;
			}
		}
	}
	return tiers;
}

/**
 * The one report assembler every bulk diagnostics surface renders through
 * (`lsp_diagnostics` single/batch/directory, `lens_diagnostics` delta/all):
 * reserved `before`/`after` lines and priority blocks inside the char
 * budget, with the truncation disclosure, `nextRuleOffset`, and the
 * omitted-error total all computed from the FINAL kept lines by the single
 * kept-row formula here — preamble lines never count as rows, and a trailing
 * separator (any lines past preamble+rows) counts only when every row
 * survived. Inside the primary and promoted blocks, error rows rank
 * first (stable), so a char cut sheds warnings before the error a caller
 * placed last; tiered line-aligned blocks already carry that ranking and
 * pass through untouched. The summary block's protected prefix is its
 * preamble (header lines) plus its first rule row, so an auxiliary error
 * is always named by the header count or shown, and a cut summary always
 * offers an advancing `nextRuleOffset`. `priorOmittedErrors` is the
 * caller's pre-budget omission total
 * (the row cap), folded into the one `omittedErrors=` figure the text and
 * the details both state.
 */
export function assembleAuxiliaryReport(
	parts: {
		before: readonly string[];
		// `any` per block: one report mixes diagnostic rows with summary
		// line strings; each caller slices its own typed rows back out.
		blocks: readonly AuxiliaryReportBlockSpec<any>[];
		after?: readonly string[];
		/** The summary page offset a cut summary resumes from. */
		ruleOffset?: number;
		/** True when the summary block is the out-of-range note, not rows. */
		summaryOutOfRange?: boolean;
		priorOmittedErrors?: number;
	},
	maxChars: number = MAX_OUTPUT_CHARS,
): AuxiliaryReportResult {
	const blocks = parts.blocks.map((block) => {
		if (
			(block.kind !== "primary" && block.kind !== "promoted") ||
			block.isErrorRow === undefined ||
			block.rows.some((row) => row === undefined)
		)
			return block;
		const preambleCount = block.preambleCount ?? 0;
		if (block.lines.length - preambleCount < block.rows.length) return block;
		const pairs = block.rows.map((row, index) => ({
			row,
			line: block.lines[preambleCount + index]!,
			error: block.isErrorRow!(row),
		}));
		const ordered = [
			...pairs.filter((pair) => pair.error),
			...pairs.filter((pair) => !pair.error),
		];
		if (ordered.every((pair, index) => pair.row === block.rows[index]))
			return block;
		return {
			...block,
			rows: ordered.map((pair) => pair.row),
			lines: [
				...block.lines.slice(0, preambleCount),
				...ordered.map((pair) => pair.line),
				...block.lines.slice(preambleCount + block.rows.length),
			],
		};
	});
	// Tiered blocks carry header/trailer lines as
	// `undefined` placeholders in `rows` (line-aligned via
	// `buildTieredListingBlocks`). The line-aligned prefix count indexes
	// `rows`; the kept-row count ignores placeholders, so dropped-row
	// clauses and omitted-row lists count only real rows.
	const lineKeptCountOf = (
		block: AuxiliaryReportBlockSpec<any>,
		keptLines: readonly string[],
	): number => {
		if (keptLines.length === 0 || block.rows.length === 0) return 0;
		const available = keptLines.length - (block.preambleCount ?? 0);
		if (available <= 0) return 0;
		return Math.min(available, block.rows.length);
	};
	const keptRowCountOf = (
		block: AuxiliaryReportBlockSpec<any>,
		keptLines: readonly string[],
	): number => {
		let count = 0;
		for (const row of block.rows.slice(0, lineKeptCountOf(block, keptLines))) {
			if (row !== undefined) count += 1;
		}
		return count;
	};
	const realRowCountOf = (block: AuxiliaryReportBlockSpec<any>): number =>
		block.rows.reduce((count, row) => count + (row === undefined ? 0 : 1), 0);
	const summaryIndex = blocks.findIndex((block) => block.kind === "summary");
	// Cumulative error counts per block, so the disclosure
	// re-derived on each deficit pop reads O(1) per block instead of
	// re-scanning every omitted row.
	const errorPrefixByBlock: number[][] = blocks.map((block) => {
		const prefix = [0];
		for (const row of block.rows) {
			prefix.push(
				prefix[prefix.length - 1]! +
					(block.isErrorRow !== undefined &&
					row !== undefined &&
					block.isErrorRow(row)
						? 1
						: 0),
			);
		}
		return prefix;
	});
	const assembled = assembleBudgetedText(
		{
			before: parts.before,
			blocks: blocks.map((block) => [...block.lines]),
			protectedPrefixCounts: blocks.map((block) => {
				let count = block.protectedPrefixCount ?? 0;
				if (
					block.kind === "summary" &&
					!parts.summaryOutOfRange &&
					block.rows.some((row) => row !== undefined)
				)
					count = Math.max(count, (block.preambleCount ?? 0) + 1);
				return count;
			}),
			after: parts.after ?? [],
		},
		(omitted, kept) => {
			const keptRowCounts = blocks.map((block, index) =>
				keptRowCountOf(block, kept[index] ?? []),
			);
			const lineKeptCounts = blocks.map((block, index) =>
				lineKeptCountOf(block, kept[index] ?? []),
			);
			let charErrors = 0;
			blocks.forEach((block, index) => {
				if (block.kind === "summary" || block.isErrorRow === undefined) return;
				const prefix = errorPrefixByBlock[index]!;
				charErrors +=
					prefix[prefix.length - 1]! - prefix[lineKeptCounts[index] ?? 0]!;
			});
			const clauses: string[] = [];
			blocks.forEach((block, index) => {
				if (block.kind === "summary") return;
				const dropped = realRowCountOf(block) - (keptRowCounts[index] ?? 0);
				if (dropped > 0)
					clauses.push(`${dropped} ${REPORT_OMISSION_LABEL[block.kind]}`);
			});
			if (charErrors > 0)
				clauses.push(
					`${charErrors} error${charErrors === 1 ? "" : "s"} not shown`,
				);
			// The empty-clause fallback names what was actually
			// dropped -- summary rows only when summary rows were dropped, a
			// header/trailer-only drop (a stale-age label, say) as non-row
			// lines, never summary rows for lines that were never summary rows.
			const droppedSummaryRows =
				summaryIndex >= 0 && !parts.summaryOutOfRange
					? realRowCountOf(blocks[summaryIndex]!) -
						(keptRowCounts[summaryIndex] ?? 0)
					: 0;
			let nonRowDropped = 0;
			blocks.forEach((block, index) => {
				if (index === summaryIndex && droppedSummaryRows > 0) return;
				const rowsDropped = realRowCountOf(block) - (keptRowCounts[index] ?? 0);
				nonRowDropped += Math.max(0, (omitted[index] ?? 0) - rowsDropped);
			});
			const fallbackClauses: string[] = [];
			if (droppedSummaryRows > 0)
				fallbackClauses.push("summary rows not shown");
			if (nonRowDropped > 0) fallbackClauses.push("non-row line(s) not shown");
			const disclosedClauses =
				clauses.length > 0
					? clauses
					: fallbackClauses.length > 0
						? fallbackClauses
						: ["line(s) not shown"];
			const outLines = [
				`Truncated by the ${maxChars}-char budget (truncatedByChars=true, outputCharCap=${maxChars}, omittedErrors=${(parts.priorOmittedErrors ?? 0) + charErrors}): ${disclosedClauses.join("; ")}.`,
			];
			if (
				summaryIndex >= 0 &&
				!parts.summaryOutOfRange &&
				(omitted[summaryIndex] ?? 0) > 0
			) {
				const next =
					(parts.ruleOffset ?? 0) + (keptRowCounts[summaryIndex] ?? 0);
				if (droppedSummaryRows > 0) {
					if ((keptRowCounts[summaryIndex] ?? 0) === 0) {
						// Repeating the requested offset would
						// loop forever, so no cursor is handed back; the caller is
						// told to narrow the query instead.
						outLines.push(
							`Auxiliary summary truncated by the ${maxChars}-char budget; no summary rows shown \u2014 narrow the query (paths, severity, or includeRules) to inspect the ${droppedSummaryRows} remaining rule types.`,
						);
					} else {
						outLines.push(
							`Auxiliary summary truncated by the ${maxChars}-char budget; ${droppedSummaryRows} more active rule types \u2014 pass ruleOffset=${next} to inspect remaining rule types (nextRuleOffset=${next}).`,
						);
					}
				}
			}
			return outLines;
		},
		maxChars,
	);
	const keptRowCounts = blocks.map((block, index) =>
		keptRowCountOf(block, assembled.keptBlocks[index] ?? []),
	);
	const omittedRowsByBlock = blocks.map((block, index) =>
		block.rows
			.slice(lineKeptCountOf(block, assembled.keptBlocks[index] ?? []))
			.filter((row) => row !== undefined),
	);
	const keptRowsByBlock = blocks.map((block, index) =>
		block.rows
			.slice(0, lineKeptCountOf(block, assembled.keptBlocks[index] ?? []))
			.filter((row) => row !== undefined),
	);
	let charOmittedErrors = 0;
	blocks.forEach((block, index) => {
		if (block.kind === "summary" || block.isErrorRow === undefined) return;
		for (const row of omittedRowsByBlock[index] ?? []) {
			if (block.isErrorRow(row)) charOmittedErrors += 1;
		}
	});
	const summaryDropped =
		summaryIndex >= 0
			? realRowCountOf(blocks[summaryIndex]!) -
					(keptRowCounts[summaryIndex] ?? 0) >
				0
			: false;
	return {
		text: assembled.text,
		truncatedByChars: assembled.truncatedByChars,
		keptBlocks: assembled.keptBlocks,
		omittedByBlock: assembled.omittedByBlock,
		keptRowCounts,
		omittedRowsByBlock,
		keptRowsByBlock,
		charOmittedErrors,
		// Never return the caller's own offset unchanged —
		// with zero summary rows shown it equals the requested ruleOffset and
		// pagination cannot advance.
		nextRuleOffset:
			summaryDropped &&
			!parts.summaryOutOfRange &&
			(keptRowCounts[summaryIndex] ?? 0) > 0
				? (parts.ruleOffset ?? 0) + (keptRowCounts[summaryIndex] ?? 0)
				: undefined,
	};
}

/** The parameters a call that names none of the four gets. */
export function defaultAuxiliaryParams(): ParsedAuxiliaryParams {
	const parsed = parseAuxiliaryParams({});
	if (!parsed.ok) throw new Error("default auxiliary params must parse");
	return parsed.params;
}

const isAuxiliaryErrorRow = (row: AuxiliaryRow): boolean =>
	row.severity === "error" || row.semantic === "blocking";

interface AuxiliarySummaryBlockSpec {
	kind: "summary";
	lines: string[];
	rows: string[];
	preambleCount: number;
}

interface AuxiliaryPlan<T> {
	params: ParsedAuxiliaryParams;
	/** Rows the report lists one by one, in input order. */
	inline: T[];
	isPromoted(row: T): boolean;
	/** Auxiliary rows before the rule filters. */
	totalAuxiliary: number;
	/** Rows of any kind the rule filters kept. */
	keptCount: number;
	keptAuxiliary: number;
	inlineAuxiliary: number;
	filteredOutCount: number;
	/** Error rows the report does not list, before any char or row cap. */
	omittedErrors: number;
	summary: AuxiliaryRuleSummary[];
	summaryBlock: AuxiliarySummaryBlockSpec;
	summaryOutOfRange: boolean;
	/** The out-of-range note and inspect hint, or the inspect hint alone. */
	summaryFooter: string[];
	/** The `auxiliary="none"` disclosure. */
	omittedLine: string | undefined;
}

/**
 * The one auxiliary plan every report renders: rule filter, partition, the
 * rows listed inline, and the summary of the rest. `toolName` is the host's
 * name for the inspect hint; `listsInline` names summarized rows a surface
 * lists inline anyway.
 */
export function planAuxiliary<T extends AuxiliaryRow>(
	rows: readonly T[],
	params: ParsedAuxiliaryParams,
	cwd: string,
	toolName: string | undefined,
	listsInline: (row: T) => boolean = () => false,
): AuxiliaryPlan<T> {
	const filtered = applyAuxiliaryRuleFilter(rows, params);
	const { promoted, rest } = partitionAuxiliaryRows(filtered.kept, params, cwd);
	const promotedSet = new Set(promoted);
	const summarized = params.effectiveMode === "summary";
	const listed = new Set(summarized ? rest.filter(listsInline) : []);
	const inline =
		params.effectiveMode === "full"
			? filtered.kept
			: filtered.kept.filter(
					(row) =>
						!isAuxiliaryRow(row) || promotedSet.has(row) || listed.has(row),
				);
	const summaryRows = summarized ? rest.filter((row) => !listed.has(row)) : [];
	const summary = buildAuxiliarySummary(summaryRows);
	const block = buildAuxiliarySummaryBlock(
		summaryRows,
		summary,
		params,
		toolName,
	);
	const inlineSet = new Set(inline);
	return {
		params,
		inline,
		isPromoted: (row) => promotedSet.has(row),
		totalAuxiliary: rows.filter(isAuxiliaryRow).length,
		keptCount: filtered.kept.length,
		keptAuxiliary: filtered.kept.filter(isAuxiliaryRow).length,
		inlineAuxiliary: inline.filter(isAuxiliaryRow).length,
		filteredOutCount: filtered.filteredOutCount,
		omittedErrors: rows.filter(
			(row) => !inlineSet.has(row) && isAuxiliaryErrorRow(row),
		).length,
		summary,
		summaryBlock: {
			kind: "summary",
			lines: [...block.headerLines, ...block.rowLines],
			rows: block.rowLines,
			preambleCount: block.headerLines.length,
		},
		summaryOutOfRange: block.outOfRangeLine !== undefined,
		summaryFooter: block.outOfRangeLine
			? [block.outOfRangeLine, block.inspectLine]
			: block.rowLines.length > 0
				? [block.inspectLine]
				: [],
		omittedLine:
			params.effectiveMode === "none" && rest.length > 0
				? auxiliaryOmittedLine(rest.length, rest)
				: undefined,
	};
}

/** The summary block with a blank line above it, when it has rows. */
export function spacedSummaryBlock(
	block: AuxiliarySummaryBlockSpec,
): AuxiliarySummaryBlockSpec {
	return block.rows.length === 0
		? block
		: {
				...block,
				lines: ["", ...block.lines],
				preambleCount: block.preambleCount + 1,
			};
}

/**
 * The omitted and rule-filter disclosures of one report. `filteredOut` and
 * `matched` default to the plan's; a surface with a second filtered tier
 * passes the totals over both.
 */
export function auxiliaryDisclosures(
	plan: AuxiliaryPlan<AuxiliaryRow>,
	filteredOut = plan.filteredOutCount,
	matched = plan.keptCount,
): string[] {
	return [
		...(plan.omittedLine !== undefined ? [plan.omittedLine] : []),
		...(filteredOut === 0
			? []
			: matched === 0
				? [ruleFilteredOutLine(filteredOut)]
				: [partialRuleFilteredOutLine(filteredOut, matched)]),
	];
}

/**
 * Why a report lists fewer findings than it matched, in the report's own words:
 * its {@link auxiliaryDisclosures} and suppression line, the summary, the cut.
 */
export function unlistedReasons(
	plan: AuxiliaryPlan<AuxiliaryRow>,
	said: {
		disclosures: readonly string[];
		suppressedLine?: string | undefined;
		truncatedByChars: boolean;
	},
): string[] {
	const summary = plan.summaryOutOfRange
		? plan.summaryFooter[0]
		: plan.summaryBlock.rows.length > 0
			? plan.summaryBlock.lines.find((line) => line !== "")
			: undefined;
	return [
		...said.disclosures,
		...(said.suppressedLine ? [said.suppressedLine] : []),
		...(summary !== undefined ? [summary] : []),
		...(said.truncatedByChars
			? ["The list was cut to the output budget."]
			: []),
	];
}

/** The `auxiliary*` details fields of a report that showed `shown` auxiliary rows. */
export function auxiliaryDetails(
	plan: AuxiliaryPlan<AuxiliaryRow>,
	shown: number,
	filteredOut = plan.filteredOutCount,
) {
	return {
		auxiliaryMode: plan.params.effectiveMode,
		auxiliaryShownCount: shown,
		auxiliaryOmittedCount: plan.keptAuxiliary - shown,
		auxiliarySummary: plan.summary,
		...(filteredOut > 0 && { ruleFilteredOutCount: filteredOut }),
	};
}

/**
 * The promoted and remaining auxiliary blocks under the one heading.
 * `shown` is every row the report lists; `lead` are the lines above the
 * heading, which goes with the first of the two blocks that has rows.
 */
export function auxiliaryInlineBlocks<T extends AuxiliaryRow>(
	plan: AuxiliaryPlan<T>,
	shown: readonly T[],
	format: (row: T) => string,
	lead: readonly string[] = [],
) {
	const auxiliary = shown.filter(isAuxiliaryRow);
	const promoted = auxiliary.filter(plan.isPromoted);
	const rest = auxiliary.filter((row) => !plan.isPromoted(row));
	const heading =
		auxiliary.length > 0
			? [...lead, `Auxiliary findings (${auxiliary.length}):`]
			: [];
	const block = (kind: "promoted" | "rest", rows: T[], head: string[]) => ({
		kind,
		lines: [...head, ...rows.map(format)],
		rows,
		preambleCount: head.length,
		isErrorRow: (row: T) => row.severity === 1,
	});
	return {
		promoted: block("promoted", promoted, promoted.length > 0 ? heading : []),
		rest: block("rest", rest, promoted.length > 0 ? [] : heading),
	};
}

interface AuxiliaryListingEntry {
	line: string;
	/** The planned row the line renders; absent for a line outside the plan. */
	row?: AuxiliaryRow | undefined;
	/** Error tier of a line with no planned row. */
	error?: boolean;
	/** The caller's typed form of the line, returned when the line survives. */
	data?: unknown;
}

export interface AuxiliaryListingGroup {
	header: string;
	trailerLines: string[];
	entries: AuxiliaryListingEntry[];
}

/**
 * A per-file listing with the summary block after it, inside the budget.
 * Only a listing the budget would cut regroups into priority tiers, so an
 * early file's auxiliary rows cannot push a later file's primary row out; an
 * uncut report keeps the file order.
 */
export function assembleAuxiliaryListing<T extends AuxiliaryRow>(
	plan: AuxiliaryPlan<T>,
	groups: readonly AuxiliaryListingGroup[],
	parts: {
		before?: readonly string[];
		summary: AuxiliarySummaryBlockSpec;
		after: readonly string[];
		maxChars?: number;
	},
) {
	const maxChars = parts.maxChars ?? MAX_OUTPUT_CHARS;
	const before = parts.before ?? [];
	type Entry = {
		line: string;
		auxiliary: boolean;
		error: boolean;
		data?: unknown;
	};
	const classified = groups.map((group) => ({
		header: group.header,
		trailerLines: group.trailerLines,
		entries: group.entries.map(({ line, row, error, data }) => {
			const auxiliary = row !== undefined && isAuxiliaryRow(row);
			const isError = error ?? (row !== undefined && isAuxiliaryErrorRow(row));
			const tier: AuxiliaryListingTier = auxiliary
				? plan.isPromoted(row as T)
					? 2
					: 3
				: isError
					? 0
					: 1;
			return { line, tier, entry: { line, auxiliary, error: isError, data } };
		}),
	}));
	const other = (line: string): Entry => ({
		line,
		auxiliary: false,
		error: false,
	});
	const inOrder: Entry[] = classified.flatMap((group) => [
		other(group.header),
		...group.entries.map((entry) => entry.entry),
		...group.trailerLines.map(other),
	]);
	const lines = inOrder.map((entry) => entry.line);
	const tiered =
		[...before, ...lines, ...parts.summary.lines, ...parts.after].join("\n")
			.length > maxChars;
	const tiers = tiered ? buildTieredListingBlocks(classified) : [];
	const assembled = assembleAuxiliaryReport(
		{
			before,
			blocks: [
				...(tiered
					? tiers.map((block, tierIndex) => ({
							kind: AUXILIARY_TIER_BLOCK_KINDS[tierIndex]!,
							lines: block.lines,
							rows: block.lineEntries,
							isErrorRow: (entry: Entry | undefined) => entry?.error ?? false,
						}))
					: [
							{
								kind: "listing" as const,
								lines,
								rows: inOrder,
								isErrorRow: (entry: Entry) => entry.error,
							},
						]),
				parts.summary,
			],
			after: parts.after,
			ruleOffset: plan.params.ruleOffset,
			summaryOutOfRange: plan.summaryOutOfRange,
			priorOmittedErrors: plan.omittedErrors,
		},
		maxChars,
	);
	// Shown counts come from the lines that survived, not the pre-cut plan.
	const surviving: Array<Entry | undefined> = tiered
		? tiers.flatMap((block, tierIndex) =>
				// Line-aligned entries, sliced by surviving lines;
				// `keptRowCounts` counts real rows only.
				block.lineEntries.slice(
					0,
					assembled.keptBlocks[tierIndex]?.length ?? 0,
				),
			)
		: inOrder.slice(0, assembled.keptRowCounts[0]);
	return {
		...assembled,
		shownAuxiliary: surviving.filter((entry) => entry?.auxiliary).length,
		shownData: surviving.flatMap((entry) => entry?.data ?? []),
		omittedErrors: plan.omittedErrors + assembled.charOmittedErrors,
	};
}
