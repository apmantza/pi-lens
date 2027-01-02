/**
 * ast_grep_search tool definition
 *
 * Extracted from index.ts for maintainability.
 */

import { Type } from "../clients/deps/typebox.js";
import { showPath, toolBaseDir } from "../clients/path-types.js";
import { resolveHostToolPath } from "../clients/host-tool-path.js";
import { normalizeMapKey, toDisplayPath } from "../clients/path-utils.js";
import { matchSnippet, type SgFileReport } from "../clients/sg-runner.js";
import * as fs from "node:fs";
import {
	type AstGrepClient,
	extractRuleLanguage,
} from "../clients/ast-grep-client.js";
import type { AstGrepMatch } from "../clients/ast-grep-types.js";
import {
	astGrepRemediationHint,
	classifyAstGrepError,
	logAstGrepToolEvent,
	type AstGrepToolOutcome,
} from "../clients/ast-grep-tool-logger.js";
import {
	hasStructuralIntent,
	synthesizeRule,
} from "../clients/ast-grep-yaml-synth.js";
import type { SearchReadLocation } from "../clients/search-read-registration.js";
import {
	type LensToolHost,
	translateGuidanceToolNames,
} from "../clients/tool-config.js";
import { compactRenderResult } from "./render-compact.js";
import { combineAbortSignals } from "../clients/deadline-utils.js";
import {
	withSgconfigNotice,
	astGrepSharedParams,
	defaultedCwdHomeRefusal,
	readAstGrepLang,
	MAX_PATHS_ENTRIES,
	PATHS_GLOB_CLAUSE,
	presentTargets,
	readPathsArgument,
} from "./shared.js";
import {
	answeredData,
	failedData,
	type NotChecked,
	type ToolData,
	toolDataSchema,
} from "./tool-data.js";

/**
 * Build the agent-facing error text, appending a remediation hint derived from
 * the same classification we log. The two curated spawn errors return null from
 * the hint map (their message already carries guidance), so this never doubles
 * up — it only adds value for the raw-stderr categories (#ast-grep tool errors).
 */
function errorTextWithHint(raw: string, host: LensToolHost): string {
	const hint = astGrepRemediationHint(classifyAstGrepError(raw));
	// The hint names this tool family (“use ast_grep_search with dump=true”), so it
	// goes through the host translation; the raw stderr stays byte-identical
	// because it can quote the caller's own pattern (#4809 F3).
	return hint
		? `Error: ${raw}\n\n${translateGuidanceToolNames(hint, host)}`
		: `Error: ${raw}`;
}

export function _telemetryErrorForTest(
	raw: string | undefined,
): string | undefined {
	if (!raw) return undefined;
	return raw.replace(/\0/g, "\\0").slice(0, 2_000);
}

export function _telemetryClassificationErrorForTest(
	raw: string | undefined,
): string | undefined {
	return raw?.replace(/\0/g, "");
}

/** Map matches to the 1-based line spans shown, for read-guard registration (#169). */
function toSearchReads(matches: AstGrepMatch[]): SearchReadLocation[] {
	const out: SearchReadLocation[] = [];
	for (const m of matches) {
		const span = toLineSpan(m);
		if (!span) continue;
		out.push({
			file: span.file,
			startLine: span.startLine,
			endLine: span.endLine,
		});
	}
	return out;
}

// Default and ceilings for agent-facing search inputs. `maxMatches` lets a caller
// trade volume for completeness within these bounds (the default preserves the
// historical page size). Explicit path lists are capped like the other bounded
// multi-file tools, while a single directory path remains a valid project scope.
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const AST_GREP_SEARCH_TIMEOUT_MS = 30_000;

/**
 * Compact, file-grouped rendering for high-volume searches (refs #345). Instead
 * of each match's full body, emit one line per file with its 1-based
 * `L<line>:<col>` locations — a distribution view that drills in via the read
 * slices already surfaced in `details.matchLocations`/`searchReads`.
 */
function formatGroupedByFile(matches: AstGrepMatch[]): string {
	const byFile = new Map<string, AstGrepMatch[]>();
	for (const m of matches) {
		if (!m.file) continue;
		const list = byFile.get(m.file);
		if (list) list.push(m);
		else byFile.set(m.file, [m]);
	}
	const total = matches.length;
	const fileCount = byFile.size;
	const lines = [
		`${fileCount} file${fileCount === 1 ? "" : "s"}, ${total} match${total === 1 ? "" : "es"}:`,
	];
	for (const [file, group] of byFile) {
		const locs = group
			.map((m) => {
				const line = (m.range?.start?.line ?? 0) + 1;
				const col = (m.range?.start?.column ?? 0) + 1;
				return `L${line}:${col}`;
			})
			.join(", ");
		lines.push(`${toDisplayPath(file)} (${group.length}): ${locs}`);
	}
	return lines.join("\n");
}

/** The typed rows of one page, each spelled and cut as in its line of text. */
function toData(
	page: AstGrepMatch[],
	grouped: boolean,
	skip: number,
	total: number,
	hasMore: boolean,
	notChecked: NotChecked[],
): ToolData {
	const items = page.map((m) => ({
		file: grouped ? toDisplayPath(m.file) : m.file,
		line: (m.range?.start?.line ?? 0) + 1,
		col: (m.range?.start?.column ?? 0) + 1,
		message: matchSnippet(m.text ?? ""),
	}));
	const next = hasMore ? skip + page.length : undefined;
	return answeredData(
		items,
		notChecked,
		skip > 0 || hasMore ? { returned: items.length, total, next } : undefined,
	);
}

/** ast-grep reads the scripts and styles inside an HTML file. */
const INJECTED_IN_HTML = new Set(["javascript", "typescript", "css"]);

/**
 * What ast-grep did not look at (refs #6776), from its own report: each named
 * file it did not read as the searched language, and one row for the files it
 * could not read inside folders. A file with a match was looked at.
 */
function notReadRows(
	reports: SgFileReport[],
	targets: string[],
	matches: AstGrepMatch[],
	lang: string,
	cwd: string,
): NotChecked[] {
	const base = toolBaseDir(cwd);
	const key = (file: string) => normalizeMapKey(resolveHostToolPath(file, cwd));
	const shown = (file: string) => showPath(base, file).toString();
	const named = new Map(
		targets
			.filter((target) =>
				fs.statSync(target, { throwIfNoEntry: false })?.isFile(),
			)
			.map((target) => [key(target), target]),
	);
	const searched = lang.toLowerCase();
	const read = reports.flatMap((report) => report.read);
	const unread = new Map(
		reports
			.flatMap((report) => report.unread)
			.map((entry) => [key(entry.file), entry]),
	);
	const looked = new Set([
		...matches.map((match) => key(match.file)),
		...read
			.filter(({ language, rules }) => {
				if (rules !== undefined) return rules > 0;
				const as = language.toLowerCase();
				return (
					as === searched || (as === "html" && INJECTED_IN_HTML.has(searched))
				);
			})
			.map((entry) => key(entry.file)),
	]);
	const judged = reports.length > 0 && !reports.some((r) => r.namesLost);
	const rows: NotChecked[] = [];
	for (const [id, target] of judged ? named : []) {
		const why = unread.get(id)?.reason;
		// An empty file holds nothing to search.
		if (looked.has(id) || why === "emptyFile") continue;
		const ofLanguage = read.some(
			(e) => key(e.file) === id && e.language.toLowerCase() === searched,
		);
		rows.push({
			what: shown(target),
			reason: why
				? `could not be read (${why})`
				: ofLanguage
					? "the rule does not apply to it"
					: `not a ${lang} file`,
		});
	}
	const inFolders = [...unread].filter(([id]) => !named.has(id));
	const names = inFolders
		.filter(([, entry]) => entry.reason !== "emptyFile")
		.map(([, entry]) => shown(entry.file))
		.sort();
	const notCounted = [...unread].length - names.length;
	const count = Math.max(
		names.length,
		reports.reduce((sum, report) => sum + report.skipped, 0) - notCounted,
	);
	if (count > 0) {
		const some = names.slice(0, 3).concat(count > 3 ? ["..."] : []);
		rows.push({
			what: `${count} file${count === 1 ? "" : "s"}${some.length ? ` (${some.join(", ")})` : ""}`,
			reason: "could not be read",
		});
	}
	return rows;
}

/** The text lines of {@link notReadRows}, in the words of the data. */
function notReadLines(rows: NotChecked[]): string {
	const byReason = new Map<string, string[]>();
	for (const { what, reason } of rows)
		byReason.set(reason, [...(byReason.get(reason) ?? []), what]);
	return [...byReason]
		.map(([reason, files]) => `\n\n⚠ Skipped, ${reason}: ${files.join(", ")}`)
		.join("");
}

type MatchLocation = {
	file: string;
	line: number;
	endLine: number;
	readSlice: { path: string; offset: number; limit: number };
};

const DEFAULT_READ_SLICE_MARGIN = 3;
const MAX_READ_SLICE_MARGIN = 20;
const MAX_RAW_RULE_CHARS = 100_000;

function rawRuleValidationError(rule: string | undefined): string | null {
	if (rule === undefined) return null;
	if (rule.includes("\0")) return "rule contains a NUL byte";
	if (rule.length > MAX_RAW_RULE_CHARS) return "rule is too long";
	return null;
}

function patternValidationError(pattern: string): string | null {
	if (pattern.includes("\0")) return "pattern contains a NUL byte";
	if (pattern.length > 4_000) return "pattern is too long";
	return null;
}

function toLineSpan(
	match: AstGrepMatch,
): { file: string; startLine: number; endLine: number } | null {
	const start = match.range?.start?.line; // ast-grep ranges are 0-based
	if (!match.file || typeof start !== "number") return null;
	const end = match.range?.end?.line;
	return {
		file: match.file,
		startLine: start + 1,
		endLine: (typeof end === "number" ? end : start) + 1,
	};
}

function toMatchLocations(
	matches: AstGrepMatch[],
	contextLines: number | undefined,
): MatchLocation[] {
	const margin =
		typeof contextLines === "number" && Number.isFinite(contextLines)
			? Math.min(MAX_READ_SLICE_MARGIN, Math.max(0, Math.floor(contextLines)))
			: DEFAULT_READ_SLICE_MARGIN;
	const out: MatchLocation[] = [];
	for (const match of matches) {
		const span = toLineSpan(match);
		if (!span) continue;
		const offset = Math.max(1, span.startLine - margin);
		out.push({
			file: span.file,
			line: span.startLine,
			endLine: span.endLine,
			readSlice: {
				path: span.file,
				offset,
				limit: span.endLine - offset + 1 + margin,
			},
		});
	}
	return out;
}

function suggestedDump(lang: string): {
	tool: "ast_grep_search";
	mode: "dump";
	lang: string;
	note: string;
} {
	return {
		tool: "ast_grep_search",
		mode: "dump",
		lang,
		note: "Run ast_grep_search with dump=true on a small representative source snippet (not a whole file) to inspect AST node kinds before retrying the search.",
	};
}

function lineCount(value: string): number {
	if (!value) return 0;
	let lines = 1;
	for (let i = 0; i < value.length; i++) {
		if (value.charCodeAt(i) === 10) lines++;
	}
	return lines;
}

/** A rule-file key at the start of a line: the pattern is YAML, not code. */
const RULE_KEY_AT_LINE_START =
	/(^|\n)\s*(id|language|rule|rules|kind|pattern|message|severity)\s*:/; // NOSONAR S8786: the pattern argument of the agent's tool call, bounded only by the call payload; quadratic on a long line-break run (#6253)

function looksLikeRuleYamlOrPlainText(pattern: string): boolean {
	const text = pattern.trim();
	if (!text) return true;

	const lower = text.toLowerCase();
	if (RULE_KEY_AT_LINE_START.test(lower)) {
		return true;
	}

	if (
		/\b(id|language|rule|rules|kind|pattern|message|severity)\s*:\s*[a-z0-9_-]+/i.test(
			text,
		)
	) {
		return true;
	}

	if (/^[-*]\s+/.test(text)) return true;

	const hasAstSignals = /[$(){}[\].;:'"`]/.test(text);
	const hasWhitespace = /\s/.test(text);
	if (hasWhitespace && !hasAstSignals) return true;

	return false;
}

/**
 * Detect common mistakes in ast-grep patterns and return a hint.
 * Helps the LLM self-correct when a search returns zero matches.
 */
function getPatternHint(
	pattern: string,
	lang: string,
	selector?: string,
): string | null {
	const src = pattern.trim();

	if (selector) {
		return `Hint: selector=${JSON.stringify(selector)} narrows the AST node kind searched; it does not extract fields from matches. Retry once without selector, or use a selector that is the outer node kind you want to match.`;
	}

	// --- regex misuse ---
	if (/\\[wWdDsSbB]/.test(src)) {
		return 'Hint: "\\w", "\\d", "\\s", "\\b" are regex escapes. ast-grep matches AST nodes, not text — use $VAR for identifiers, $$$ for node lists, or switch to grep for text search.';
	}
	if (/\[[a-zA-Z0-9]-[a-zA-Z0-9]\]/.test(src)) {
		return 'Hint: "[a-z]" and similar character classes are regex, not AST. Use $VAR to match any identifier, or switch to grep for text search.';
	}
	if (!src.includes("$") && /\w\.[*+]/.test(src)) {
		return 'Hint: ".*" and ".+" are regex wildcards. In ast-grep use $$$ for multiple AST nodes and $VAR for a single node. For text patterns, switch to grep.';
	}
	if (/^[-\w.*]+\|[-\w.*|]+$/.test(src)) {
		return 'Hint: "|" is regex alternation and does NOT work in ast-grep patterns. Options: (a) fire one ast_grep_search per alternative, or (b) switch to grep with a regex pattern like "foo|bar".';
	}

	// --- language-specific mistakes ---
	if (lang === "python") {
		if (
			(src.startsWith("def ") || src.startsWith("async def ")) &&
			src.endsWith(":")
		) {
			return `Hint: Remove trailing colon from Python patterns. Try: "${src.slice(0, -1)}"`;
		}
		if (src.startsWith("class ") && src.endsWith(":")) {
			return `Hint: Remove trailing colon from class patterns. Try: "${src.slice(0, -1)}"`;
		}
	}
	if (["javascript", "typescript", "tsx"].includes(lang)) {
		if (/^(export\s+)?(async\s+)?function\s+\$[A-Z_]+\s*$/i.test(src)) {
			return 'Hint: Function patterns need params and body. Try "function $NAME($$$) { $$$ }"';
		}
	}
	if (lang === "go") {
		if (/^func\s+\$[A-Z_]+\s*$/i.test(src)) {
			return 'Hint: Go function patterns need params and body. Try "func $NAME($$$) { $$$ }"';
		}
	}
	if (lang === "rust") {
		if (/^fn\s+\$[A-Z_]+\s*$/i.test(src)) {
			return 'Hint: Rust fn patterns need params and body. Try "fn $NAME($$$) { $$$ }"';
		}
	}

	return "Hint: No matches. Retry once with a smaller valid AST pattern scoped to the same paths (for example a call like `foo($$$ARGS)`, an import statement, or `function $NAME($$$ARGS) { $$$BODY }`). If you're actually looking for a name/usage rather than a structural pattern, prefer symbol_search (ranked identifier search) or module_report (file outline) over another AST retry; lsp_navigation findReferences finds exact call sites once you have a definition. If that also fails, use grep for text search, or ast_grep_search with dump=true on a small representative snippet to inspect node kinds.";
}

/** One-session response for callers holding a pre-fold tool name. */
export function astGrepDumpCompatibilityResult(
	params: Record<string, unknown>,
	surface: "pi" | "mcp",
) {
	return {
		content: [
			{
				type: "text" as const,
				text: `The ast_grep_dump tool was retired. Call ${surface === "mcp" ? "pilens_" : ""}ast_grep_search with dump=true and put the snippet in pattern instead.`,
			},
		],
		isError: true,
		details: {
			compatibility: "ast_grep_dump -> ast_grep_search",
			call: {
				tool: surface === "mcp" ? "pilens_ast_grep_search" : "ast_grep_search",
				arguments: {
					dump: true,
					pattern: params.source,
					lang: params.lang,
				},
			},
		},
	};
}

/**
 * Give every failed call its data, and give MCP none: its wire carries the text
 * only, and a client may show `structuredContent` in place of it.
 */
function withSearchData<
	A extends unknown[],
	R extends {
		content: Array<{ type: "text"; text: string }>;
		isError?: boolean;
		structuredContent?: ToolData;
	},
>(execute: (...args: A) => Promise<R>) {
	return async (...args: A) => {
		const result = await execute(...args);
		if ((args[4] as { host?: LensToolHost }).host === "mcp") {
			const { structuredContent: _, ...textOnly } = result;
			return textOnly as R;
		}
		if (!result.isError || result.structuredContent) return result;
		const reason = result.content[0]?.text ?? "failed";
		return { ...result, structuredContent: failedData("error", reason) };
	};
}

export function createAstGrepSearchTool(astGrepClient: AstGrepClient) {
	const shared = astGrepSharedParams();
	const tool = withSgconfigNotice({
		name: "ast_grep_search" as const,
		outputSchema: toolDataSchema,
		label: "AST Search",
		description:
			"Search source by AST structure rather than text. Example: find calls with `console.log($MSG)`.",
		promptSnippet: "Search source by AST structure",
		renderResult: compactRenderResult<{
			matchCount?: number;
			totalMatches?: number;
			truncated?: boolean;
			valid?: boolean;
			validateOnly?: boolean;
			mode?: string;
			dump?: boolean;
			includeAnonymous?: boolean;
			applied?: boolean;
		}>(({ details, isError, text }) => {
			if (details?.validateOnly) {
				const mode = details.mode ?? "pattern";
				return details.valid
					? `ast_grep_search — valid ${mode}`
					: `ast_grep_search — invalid ${mode}`;
			}
			if (isError) {
				return `ast_grep_search — ${text.split("\n")[0] ?? "error"}`;
			}
			const count = details?.matchCount ?? 0;
			const total = details?.totalMatches;
			const ofTotal =
				typeof total === "number" && total > count ? ` of ${total}` : "";
			const applied = details?.applied ? " (applied)" : "";
			return `ast_grep_search — ${count}${ofTotal} match${count === 1 && !ofTotal ? "" : "es"}${applied}`;
		}),
		parameters: Type.Object({
			dump: Type.Optional(Type.Boolean()),
			pattern: Type.Optional(Type.String({ description: "AST pattern." })),
			lang: shared.lang,
			paths: Type.Optional(
				Type.Array(Type.String(), {
					maxItems: MAX_PATHS_ENTRIES,
					description: `Files or directories to search. ${PATHS_GLOB_CLAUSE}`,
				}),
			),
			selector: Type.Optional(
				Type.String({
					description: "AST node kind filter.",
				}),
			),
			context: Type.Optional(
				Type.Number({
					description: "Context lines around matches.",
				}),
			),
			nodeKind: Type.Optional(
				Type.String({
					description: "AST node kind without a pattern.",
				}),
			),
			...shared.relational,
			rule: Type.Optional(
				Type.String({
					description: "Raw ast-grep YAML rule.",
				}),
			),
			skip: Type.Optional(
				Type.Number({
					description: "Matches to skip for pagination.",
				}),
			),
			maxMatches: Type.Optional(
				Type.Number({
					description: "Maximum matches to return.",
				}),
			),
			groupByFile: Type.Optional(
				Type.Boolean({
					description: "Group matches by file.",
				}),
			),
			strictness: shared.strictness,
			validateOnly: Type.Optional(
				Type.Boolean({
					description: "Validate without scanning.",
				}),
			),
		}),
		async execute(
			_toolCallId: string,
			params: Record<string, unknown>,
			_signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: { cwd?: string; signal?: AbortSignal; host?: LensToolHost },
		) {
			// Escape aborts the turn via ctx.signal; the positional signal is the
			// tool-call one. Honor both so a broad search cancels on Escape.
			const host: LensToolHost = ctx.host ?? "pi";
			const abortSignal = combineAbortSignals(_signal, ctx.signal);
			const startedAt = Date.now();
			const deadlineAt = startedAt + AST_GREP_SEARCH_TIMEOUT_MS;
			const {
				paths,
				nodeKind,
				selector,
				context,
				skip,
				maxMatches,
				groupByFile,
				strictness,
				rule,
				insideKind,
				hasKind,
				hasDescendantKind,
				follows,
				precedes,
				validateOnly,
				dump,
			} = params as {
				dump?: boolean;
				pattern?: string;
				lang?: string;
				paths?: string[];
				nodeKind?: string;
				selector?: string;
				context?: number;
				skip?: number;
				maxMatches?: number;
				groupByFile?: boolean;
				strictness?: string;
				rule?: string;
				insideKind?: string;
				hasKind?: string;
				hasDescendantKind?: string;
				follows?: string;
				precedes?: string;
				validateOnly?: boolean;
			};
			const pattern = typeof params.pattern === "string" ? params.pattern : "";
			const normalizedNodeKind =
				typeof nodeKind === "string" ? nodeKind.trim() : "";
			const skipOffset = Math.max(0, Math.floor(skip ?? 0));
			const { lang, refusal: langError } = readAstGrepLang(params.lang, true);
			const searchPathsCount = paths?.length ?? 1;
			const executionOptions = { signal: abortSignal, deadlineAt };
			const dumpMode = dump === true;

			function logOutcome(
				outcome: AstGrepToolOutcome,
				details: {
					matchCount?: number;
					truncated?: boolean;
					errorRaw?: string;
				} = {},
			): void {
				try {
					const errorRaw = _telemetryErrorForTest(details.errorRaw);
					const classificationError = _telemetryClassificationErrorForTest(
						details.errorRaw,
					);
					logAstGrepToolEvent({
						tool: "ast_grep_search",
						lang,
						pattern,
						patternLineCount: lineCount(pattern),
						pathsCount: searchPathsCount,
						outcome,
						errorKind:
							outcome === "error"
								? classifyAstGrepError(classificationError)
								: undefined,
						errorRaw,
						matchCount: details.matchCount ?? 0,
						truncated: details.truncated ?? false,
						durationMs: Date.now() - startedAt,
					});
				} catch (err) {
					// Telemetry must never break the tool path. Surface failures through
					// Node's warning channel instead of console output.
					try {
						process.emitWarning(`ast_grep_search telemetry failed: ${err}`, {
							code: "PI_LENS_AST_GREP_SEARCH_TELEMETRY_FAILED",
						});
					} catch {
						void err;
					}
				}
			}

			function abortError() {
				logOutcome("error", { errorRaw: "operation aborted" });
				return {
					content: [
						{ type: "text" as const, text: "Error: operation aborted" },
					],
					structuredContent: failedData("unavailable", "operation aborted"),
					isError: true,
					details: {},
				};
			}

			try {
				const rawRule = typeof rule === "string" ? rule : undefined;
				const hasRawRule = Boolean(rawRule?.trim());
				const hasPattern = Boolean(pattern.trim());
				const hasNodeKind = normalizedNodeKind.length > 0;
				const rawPaths = params.paths;
				// #5041: one reader owns the `paths` entry rules for every tool.
				const pathsRead = await readPathsArgument(rawPaths, {
					cwd: ctx.cwd,
					absent: "cwd",
					signal: abortSignal,
				});
				if (pathsRead.refusal) {
					const errorRaw = pathsRead.refusal;
					logOutcome("error", { errorRaw });
					return {
						content: [{ type: "text" as const, text: `Error: ${errorRaw}` }],
						isError: true,
						details: {},
					};
				}
				const rawRuleError = rawRuleValidationError(rawRule);
				if (rawRuleError) {
					logOutcome("error", { errorRaw: rawRuleError });
					return {
						content: [
							{ type: "text" as const, text: `Error: ${rawRuleError}` },
						],
						isError: true,
						details: {},
					};
				}

				if (!dumpMode && !hasPattern && !hasRawRule && !hasNodeKind) {
					logOutcome("error", {
						errorRaw: "pattern is required unless rule or nodeKind is provided",
					});
					return {
						content: [
							{
								type: "text" as const,
								text: "Error: pattern is required unless rule or nodeKind is provided",
							},
						],
						isError: true,
						details: {},
					};
				}
				const patternError = patternValidationError(pattern);
				if (pattern.trim() && patternError) {
					logOutcome("error", { errorRaw: patternError });
					return {
						content: [
							{ type: "text" as const, text: `Error: ${patternError}` },
						],
						isError: true,
						details: {},
					};
				}

				if (langError) {
					logOutcome("error", { errorRaw: langError });
					return {
						content: [{ type: "text" as const, text: `Error: ${langError}` }],
						isError: true,
						details: {},
					};
				}

				if (abortSignal?.aborted) return abortError();

				if (!(await astGrepClient.ensureAvailable())) {
					logOutcome("error", {
						errorRaw: "ast-grep CLI not found",
					});
					return {
						content: [
							{
								type: "text" as const,
								text: "ast-grep CLI not found. Install: npm i -D @ast-grep/cli",
							},
						],
						structuredContent: failedData(
							"unavailable",
							"ast-grep CLI not found",
						),
						isError: true,
						details: {},
					};
				}
				if (abortSignal?.aborted) return abortError();

				if (dumpMode) {
					if (!pattern.trim()) {
						const errorRaw = "source is required when dump is true";
						logOutcome("error", { errorRaw });
						return {
							content: [{ type: "text" as const, text: `Error: ${errorRaw}` }],
							isError: true,
							details: { mode: "dump", lang },
						};
					}
					const result = await astGrepClient.dumpAst(pattern, lang);
					if (result.error) {
						logOutcome("error", { errorRaw: result.error });
						return {
							content: [
								{ type: "text" as const, text: `Error: ${result.error}` },
							],
							isError: true,
							details: { mode: "dump", lang },
						};
					}
					const output = result.output ?? "";
					logOutcome("success", { matchCount: lineCount(output) });
					return {
						content: [{ type: "text" as const, text: output }],
						details: {
							mode: "dump",
							lang,
							matchCount: lineCount(output),
							totalMatches: lineCount(output),
							truncated: false,
						},
					};
				}

				if (
					!hasRawRule &&
					hasPattern &&
					looksLikeRuleYamlOrPlainText(pattern)
				) {
					logOutcome("error", {
						errorRaw:
							"pattern looks like rule YAML or plain text (rejected pre-spawn)",
					});
					return {
						content: [
							{
								type: "text" as const,
								text: "Error: ast_grep_search expects a valid AST code pattern, not plain text/rule YAML. Use patterns like `function $NAME($$$ARGS) { $$$BODY }` or use grep/read for plain text diagnostics.",
							},
						],
						isError: true,
						details: {},
					};
				}

				// #747/#250, lifted to `defaultedCwdHomeRefusal` by #5039: only the
				// DEFAULTED-cwd case is guarded. Explicit `paths` are what the user asked
				// to search — never second-guessed. But when no paths are given we fall
				// back to `ctx.cwd`, and if that resolves at or above $HOME a full
				// structural scan of the entire home tree would be spawned. Refuse and
				// tell the caller how to scope it. Runs after the `paths` reader: an
				// empty list is the reader's refusal even at home, and the guard keys
				// on the raw argument because `absent: "cwd"` always fills the entries.
				const homeRefusal = defaultedCwdHomeRefusal(paths, ctx.cwd);
				if (homeRefusal) {
					logOutcome("error", { errorRaw: homeRefusal.reason });
					return {
						content: [{ type: "text" as const, text: homeRefusal.text }],
						isError: true,
						details: {},
					};
				}
				if (hasNodeKind && hasPattern) {
					const errorRaw = "nodeKind cannot be combined with pattern";
					logOutcome("error", { errorRaw });
					return {
						content: [{ type: "text" as const, text: `Error: ${errorRaw}` }],
						isError: true,
						details: {},
					};
				}
				if (hasNodeKind && hasRawRule) {
					const errorRaw = "nodeKind cannot be combined with rule";
					logOutcome("error", { errorRaw });
					return {
						content: [{ type: "text" as const, text: `Error: ${errorRaw}` }],
						isError: true,
						details: {},
					};
				}
				const present = presentTargets(pathsRead, ctx.cwd);
				const searchPaths = present.targets;
				const base = toolBaseDir(ctx.cwd || ".");
				const skipped: NotChecked[] = (pathsRead.missing ?? []).map((file) => ({
					what: showPath(base, file).toString(),
					reason: "not found on disk",
				}));
				const PAGE_SIZE = Math.max(
					1,
					Math.min(
						MAX_PAGE_SIZE,
						Number.isFinite(maxMatches as number)
							? Math.floor(maxMatches as number)
							: DEFAULT_PAGE_SIZE,
					),
				);

				// Phase 3: synthesize YAML from structural-intent params
				let effectiveRule = hasRawRule ? rawRule : undefined;
				if (
					!effectiveRule &&
					(hasNodeKind ||
						hasStructuralIntent({
							nodeKind: normalizedNodeKind,
							insideKind,
							hasKind,
							hasDescendantKind,
							follows,
							precedes,
						}))
				) {
					try {
						effectiveRule = synthesizeRule({
							pattern: hasPattern ? pattern : undefined,
							nodeKind: hasNodeKind ? normalizedNodeKind : undefined,
							lang,
							insideKind,
							hasKind,
							hasDescendantKind,
							follows,
							precedes,
						});
					} catch (err) {
						logOutcome("error", { errorRaw: String(err) });
						return {
							content: [
								{
									type: "text" as const,
									text: `Error synthesizing rule: ${err}`,
								},
							],
							isError: true,
							details: {},
						};
					}
				}

				if (validateOnly) {
					const validation: Awaited<
						ReturnType<typeof astGrepClient.validatePattern>
					> = effectiveRule?.trim()
						? await astGrepClient.validateRule(effectiveRule, executionOptions)
						: await astGrepClient.validatePattern(pattern, lang, {
								selector,
								strictness,
								...executionOptions,
							});
					if (!validation.valid) {
						logOutcome("error", { errorRaw: validation.error });
						return {
							content: [
								{
									type: "text" as const,
									text: `Invalid ast-grep ${effectiveRule ? "rule" : "pattern"}: ${validation.error ?? "unknown error"}`,
								},
							],
							isError: true,
							details: { valid: false, validateOnly: true },
						};
					}
					logOutcome("success", { matchCount: 0 });
					const warning =
						"warning" in validation ? validation.warning : undefined;
					return {
						content: [
							{
								type: "text" as const,
								text: `Valid ast-grep ${effectiveRule ? "rule" : "pattern"}.${warning ? ` Warning: ${warning}` : ""}`,
							},
						],
						details: {
							valid: true,
							validateOnly: true,
							mode: effectiveRule ? "rule" : "pattern",
							...(warning ? { warning } : {}),
						},
					};
				}

				// #6883: dump and validateOnly above read no path.
				if (present.refusal) {
					logOutcome("error", { errorRaw: present.refusal });
					return {
						content: [
							{ type: "text" as const, text: `Error: ${present.refusal}` },
						],
						isError: true,
						details: {},
					};
				}

				const notSearched = (
					reports: SgFileReport[] | undefined,
					matches: AstGrepMatch[],
					searched: string,
				) => {
					const rows = notReadRows(
						reports ?? [],
						searchPaths,
						matches,
						searched,
						ctx.cwd || ".",
					);
					skipped.push(...rows);
					return notReadLines(rows);
				};

				// Phase 4: raw YAML rule passthrough — routes through sg scan --config
				if (effectiveRule && effectiveRule.trim().length > 0) {
					if (abortSignal?.aborted) return abortError();
					const ruleResult = await astGrepClient.searchWithRule(
						effectiveRule,
						searchPaths,
						executionOptions,
					);
					if (abortSignal?.aborted) return abortError();
					if (ruleResult.error) {
						logOutcome("error", { errorRaw: ruleResult.error });
						return {
							content: [
								{
									type: "text" as const,
									text: errorTextWithHint(ruleResult.error, host),
								},
							],
							isError: true,
							details: {},
						};
					}
					const afterSkip = ruleResult.matches.slice(skipOffset);
					const page = afterSkip.slice(0, PAGE_SIZE);
					const hasMore = afterSkip.length > PAGE_SIZE;
					const output = groupByFile
						? formatGroupedByFile(page)
						: astGrepClient.formatMatches(page, false, false, PAGE_SIZE);
					const paginationNote =
						hasMore && page.length > 0
							? `\n\n(Showing ${page.length} of ${ruleResult.matches.length - skipOffset} remaining matches. Use skip=${skipOffset + PAGE_SIZE} for the next page.)`
							: "";
					logOutcome(page.length === 0 ? "no_matches" : "success", {
						matchCount: page.length,
						truncated: hasMore,
					});
					const leftOut = notSearched(
						ruleResult.files,
						ruleResult.matches,
						extractRuleLanguage(effectiveRule) ?? lang,
					);
					const matchLocations = toMatchLocations(page, context);
					return {
						content: [
							{
								type: "text" as const,
								text: `${output}${paginationNote}${leftOut}${present.note}`,
							},
						],
						structuredContent: toData(
							page,
							groupByFile === true,
							skipOffset,
							ruleResult.matches.length,
							hasMore,
							skipped,
						),
						details: {
							matchCount: page.length,
							totalMatches: ruleResult.totalMatches,
							truncated: hasMore,
							hasMore,
							skip: skipOffset,
							groupByFile: groupByFile === true,
							// Lines shown to the agent — the read-guard registers these so a
							// follow-up edit to a match isn't blocked (#169). 1-based.
							searchReads: toSearchReads(page),
							// Agent-facing follow-up handles for bounded context reads.
							matchLocations,
							suggestedDump:
								page.length === 0 ? suggestedDump(lang) : undefined,
						},
					};
				}

				if (abortSignal?.aborted) return abortError();
				const result = await astGrepClient.search(pattern, lang, searchPaths, {
					selector,
					context,
					strictness,
					...executionOptions,
				});
				if (abortSignal?.aborted) return abortError();

				if (result.error) {
					logOutcome("error", { errorRaw: result.error });
					return {
						content: [
							{
								type: "text" as const,
								text: errorTextWithHint(result.error, host),
							},
						],
						isError: true,
						details: {},
					};
				}

				// Apply skip-based pagination over the full in-memory match list.
				const afterSkip = result.matches.slice(skipOffset);
				const page = afterSkip.slice(0, PAGE_SIZE);
				const hasMore = afterSkip.length > PAGE_SIZE || result.truncated;

				const output = groupByFile
					? formatGroupedByFile(page)
					: astGrepClient.formatMatches(page, false, false, PAGE_SIZE);
				// #4682 shape 84 (F3): the no-match hint recommends sibling tools, so it
				// follows the delivery host. Only the hint is translated, never the match
				// text: a match can quote source that spells a tool name.
				const rawHint =
					page.length === 0 && !result.error
						? getPatternHint(pattern, lang, selector)
						: undefined;
				const hint = rawHint
					? translateGuidanceToolNames(rawHint, host)
					: undefined;
				const paginationNote =
					hasMore && page.length > 0
						? `\n\n(Showing ${page.length} of ${result.matches.length - skipOffset} remaining matches. Use skip=${skipOffset + PAGE_SIZE} for the next page.)`
						: "";
				const finalOutput = hint
					? `${output}\n\n${hint}`
					: `${output}${paginationNote}`;
				logOutcome(page.length === 0 ? "no_matches" : "success", {
					matchCount: page.length,
					truncated: hasMore,
				});
				const leftOut = notSearched(result.files, result.matches, lang);
				const matchLocations = toMatchLocations(page, context);
				return {
					content: [
						{
							type: "text" as const,
							text: `${finalOutput}${leftOut}${present.note}`,
						},
					],
					structuredContent: toData(
						page,
						groupByFile === true,
						skipOffset,
						result.matches.length,
						hasMore,
						skipped,
					),
					details: {
						matchCount: page.length,
						totalMatches: result.matches.length,
						truncated: hasMore,
						hasMore,
						skip: skipOffset,
						groupByFile: groupByFile === true,
						// Lines shown to the agent — registered as reads by the read-guard
						// so a follow-up edit to a match isn't blocked (#169). 1-based.
						searchReads: toSearchReads(page),
						// Agent-facing follow-up handles for bounded context reads.
						matchLocations,
						suggestedDump: page.length === 0 ? suggestedDump(lang) : undefined,
					},
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				logOutcome("error", { errorRaw: message });
				return {
					content: [{ type: "text" as const, text: `Error: ${message}` }],
					isError: true,
					details: {},
				};
			}
		},
	});
	return { ...tool, execute: withSearchData(tool.execute) };
}
