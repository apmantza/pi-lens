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
export const TOP_SUMMARY_ROWS = 8;

export type AuxiliaryMode = "summary" | "full" | "none";

export interface ParsedAuxiliaryParams {
	/** The mode the caller named, when they named one. */
	explicitMode: AuxiliaryMode | undefined;
	/** Explicit mode wins; else a non-empty include list drills down to full. */
	effectiveMode: AuxiliaryMode;
	includeRules: readonly string[] | undefined;
	excludeRules: readonly string[] | undefined;
	ruleOffset: number;
}

export type AuxiliaryParamsResult =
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

export function auxiliarySeverityRank(severity: AuxiliarySeverityName): number {
	return SEVERITY_RANK[severity];
}

/**
 * Tool ids whose findings are auxiliary when no LSP server row answers the
 * question: the auxiliary LSP profiles' tools plus the in-process auxiliary
 * runners. Compilers, type-checkers, project linters, and heavyweight
 * analyzers are deliberately absent, so they stay primary.
 */
export const AUXILIARY_TOOL_IDS: ReadonlySet<string> = new Set([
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
				`Unknown auxiliary mode "${String(params.auxiliary)}". Accepted modes: ${AUXILIARY_MODES.join(", ")}.`,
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
				`ruleOffset must be an integer >= 0; received ${String(params.ruleOffset)}.`,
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
export function auxiliaryToolOf(row: AuxiliaryRow): string {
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

export interface AuxiliaryRuleIdentity {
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
export function auxiliaryRuleMatches(
	identity: AuxiliaryRuleIdentity,
	pattern: string,
): boolean {
	const wanted = pattern.trim().toLowerCase();
	if (wanted.endsWith(":*")) {
		return identity.tool === wanted.slice(0, -2);
	}
	if (wanted.includes(":")) {
		return identity.key.toLowerCase() === wanted;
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
export function partitionAuxiliaryRows<T extends AuxiliaryRow>(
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

export interface AuxiliaryRuleSummary {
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

export interface AuxiliarySummaryCounts {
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
	for (const row of rows) {
		if (row.file !== undefined && row.file.length > 0) fileSet.add(row.file);
	}
	counts.files = fileSet.size;
	const byTool = new Map<string, number>();
	for (const group of summary) {
		if (group.severity === "error") counts.errors += group.count;
		else if (group.severity === "warning") counts.warnings += group.count;
		else if (group.severity === "information")
			counts.information += group.count;
		else counts.hints += group.count;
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
export function auxiliarySummaryHeaderLines(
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
export function auxiliaryInspectLine(toolName: string | undefined): string {
	const tool = toolName ?? "the diagnostics tool";
	return `  Inspect: run ${tool} with auxiliary="full" or includeRules=["tool:rule"] (narrow with paths if truncated).`;
}

/** The `auxiliary="none"` disclosure: omitted rows are counted, never hidden. */
export function auxiliaryOmittedLine(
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
export function ruleFilteredOutLine(filteredOutCount: number): string {
	return `No diagnostics matched the active rule filters (${filteredOutCount} finding${filteredOutCount === 1 ? "" : "s"} excluded by includeRules/excludeRules).`;
}

/** The out-of-range page note; it carries no `nextRuleOffset`. */
export function ruleOffsetOutOfRangeLine(
	ruleOffset: number,
	summaryLength: number,
): string {
	return `Auxiliary summary: ruleOffset=${ruleOffset} exceeds ${summaryLength} auxiliary rule types (no rows shown).`;
}

export interface BudgetedText {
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
 * returned over budget rather than truncated mid-disclosure.
 */
export function assembleBudgetedText(
	parts: {
		before: readonly string[];
		blocks: string[][];
		after?: readonly string[];
	},
	disclosureFor: (
		omittedByBlock: readonly number[],
		keptBlocks: readonly string[][],
	) => string[],
	maxChars: number = MAX_OUTPUT_CHARS,
): BudgetedText {
	const keptBlocks = parts.blocks.map((block) => [...block]);
	const render = (): string => {
		const omitted = parts.blocks.map(
			(block, index) => block.length - keptBlocks[index]!.length,
		);
		const disclosure = omitted.some((count) => count > 0)
			? disclosureFor(omitted, keptBlocks)
			: [];
		return [
			...parts.before,
			...keptBlocks.flat(),
			...disclosure,
			...(parts.after ?? []),
		].join("\n");
	};
	let text = render();
	while (text.length > maxChars) {
		let popped = false;
		for (let index = keptBlocks.length - 1; index >= 0; index--) {
			if (keptBlocks[index]!.length > 0) {
				keptBlocks[index]!.pop();
				popped = true;
				break;
			}
		}
		if (!popped) break;
		text = render();
	}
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

export interface AuxiliarySummaryBlock {
	headerLines: string[];
	rowLines: string[];
	outOfRangeLine: string | undefined;
	inspectLine: string;
}

/**
 * The whole summary block for one page: header lines, the row lines from
 * `ruleOffset` on (every remaining rule type named, subject only to the
 * caller's character budget), and the inspect hint. An out-of-range offset
 * yields the explicit note and no row lines.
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
	if (params.ruleOffset >= summary.length) {
		return {
			headerLines: [],
			rowLines: [],
			outOfRangeLine: ruleOffsetOutOfRangeLine(
				params.ruleOffset,
				summary.length,
			),
			inspectLine,
		};
	}
	return {
		headerLines: auxiliarySummaryHeaderLines(
			summary,
			auxiliarySummaryCounts(rows, summary),
			rows.length,
		),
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
export type AuxiliaryReportBlockKind =
	| "primary"
	| "promoted"
	| "summary"
	| "rest"
	| "listing";

/**
 * One priority block of a diagnostics report: prebuilt lines (preamble such
 * as a heading, then one line per row, then optional trailing separator
 * lines) plus the rows those lines render, so the assembler can state EXACT
 * omitted counts from the final kept lines instead of each surface
 * re-deriving them from its own kept-line arithmetic.
 */
export interface AuxiliaryReportBlockSpec<T = unknown> {
	kind: AuxiliaryReportBlockKind;
	lines: readonly string[];
	/** Rows `lines` renders, in order. Summary blocks pass their row lines. */
	rows: readonly T[];
	/** Leading non-row lines (a heading, a blank separator, the summary header). */
	preambleCount?: number;
	isErrorRow?: (row: T) => boolean;
}

export interface AuxiliaryReportResult {
	text: string;
	truncatedByChars: boolean;
	keptBlocks: string[][];
	/** Lines dropped per block, in block order. */
	omittedByBlock: number[];
	/** Rows surviving per block, derived from the final kept lines. */
	keptRowCounts: number[];
	/** Rows dropped per block, in block order. */
	omittedRowsByBlock: unknown[][];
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
};

/**
 * The one report assembler every bulk diagnostics surface renders through
 * (`lsp_diagnostics` single/batch/directory, `lens_diagnostics` delta/all):
 * reserved `before`/`after` lines and priority blocks inside the char
 * budget, with the truncation disclosure, `nextRuleOffset`, and the
 * omitted-error total all computed from the FINAL kept lines by the single
 * kept-row formula here — preamble lines never count as rows, and a trailing
 * separator (any lines past preamble+rows) counts only when every row
 * survived. `priorOmittedErrors` is the caller's pre-budget omission total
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
	const keptRowCountOf = (
		block: AuxiliaryReportBlockSpec<any>,
		keptLines: readonly string[],
	): number => {
		if (keptLines.length === 0 || block.rows.length === 0) return 0;
		const available = keptLines.length - (block.preambleCount ?? 0);
		if (available <= 0) return 0;
		return Math.min(available, block.rows.length);
	};
	const summaryIndex = parts.blocks.findIndex(
		(block) => block.kind === "summary",
	);
	const assembled = assembleBudgetedText(
		{
			before: parts.before,
			blocks: parts.blocks.map((block) => [...block.lines]),
			after: parts.after ?? [],
		},
		(omitted, kept) => {
			const keptRowCounts = parts.blocks.map((block, index) =>
				keptRowCountOf(block, kept[index] ?? []),
			);
			let charErrors = 0;
			parts.blocks.forEach((block, index) => {
				if (block.kind === "summary" || block.isErrorRow === undefined) return;
				for (const row of block.rows.slice(keptRowCounts[index])) {
					if (block.isErrorRow(row)) charErrors += 1;
				}
			});
			const clauses: string[] = [];
			parts.blocks.forEach((block, index) => {
				if (block.kind === "summary") return;
				const dropped = block.rows.length - (keptRowCounts[index] ?? 0);
				if (dropped > 0)
					clauses.push(`${dropped} ${REPORT_OMISSION_LABEL[block.kind]}`);
			});
			if (charErrors > 0)
				clauses.push(
					`${charErrors} error${charErrors === 1 ? "" : "s"} not shown`,
				);
			const outLines = [
				`Truncated by the ${maxChars}-char budget (truncatedByChars=true, outputCharCap=${maxChars}, omittedErrors=${(parts.priorOmittedErrors ?? 0) + charErrors}): ${clauses.length > 0 ? clauses.join("; ") : "summary rows not shown"}.`,
			];
			if (
				summaryIndex >= 0 &&
				!parts.summaryOutOfRange &&
				(omitted[summaryIndex] ?? 0) > 0
			) {
				const summaryBlock = parts.blocks[summaryIndex]!;
				const droppedSummaryRows =
					summaryBlock.rows.length - (keptRowCounts[summaryIndex] ?? 0);
				const next =
					(parts.ruleOffset ?? 0) + (keptRowCounts[summaryIndex] ?? 0);
				if (droppedSummaryRows > 0) {
					outLines.push(
						`Auxiliary summary truncated by the ${maxChars}-char budget; ${droppedSummaryRows} more active rule types \u2014 pass ruleOffset=${next} to inspect remaining rule types (nextRuleOffset=${next}).`,
					);
				}
			}
			return outLines;
		},
		maxChars,
	);
	const keptRowCounts = parts.blocks.map((block, index) =>
		keptRowCountOf(block, assembled.keptBlocks[index] ?? []),
	);
	const omittedRowsByBlock = parts.blocks.map((block, index) =>
		block.rows.slice(keptRowCounts[index]),
	);
	let charOmittedErrors = 0;
	parts.blocks.forEach((block, index) => {
		if (block.kind === "summary" || block.isErrorRow === undefined) return;
		for (const row of omittedRowsByBlock[index] ?? []) {
			if (block.isErrorRow(row)) charOmittedErrors += 1;
		}
	});
	const summaryDropped =
		summaryIndex >= 0
			? parts.blocks[summaryIndex]!.rows.length -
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
		charOmittedErrors,
		nextRuleOffset:
			summaryDropped && !parts.summaryOutOfRange
				? (parts.ruleOffset ?? 0) + (keptRowCounts[summaryIndex] ?? 0)
				: undefined,
	};
}
