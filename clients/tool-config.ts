/** Shared resolver for model-facing tool availability (#2800). */

import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";

import type { ConfigDiagnosticCode } from "./config-diagnostic-codes.js";
import { readFlagConfigValue } from "./lens-flag-registry.js";
import { escapeRegExp } from "./string-utils.js";

/** The complete model-facing tool population on pi and MCP. */
export const TOOL_REGISTRY = [
	{
		name: "ast_grep_search",
		piName: "ast_grep_search",
		mcpName: "pilens_ast_grep_search",
		situational: true,
		summary:
			"AST-aware structural code search across ~40 languages (ast-grep patterns).",
		disableable: true,
	},
	{
		name: "ast_grep_replace",
		piName: "ast_grep_replace",
		mcpName: "pilens_ast_grep_replace",
		situational: true,
		summary: "AST-aware structural code rewrite/refactor (ast-grep patterns).",
		disableable: true,
	},
	{
		name: "ast_grep_outline",
		piName: "ast_grep_outline",
		mcpName: undefined,
		situational: true,
		summary:
			"Syntax-only file/dir structure (symbols/imports/exports/members) via ast-grep outline — no index/LSP.",
		disableable: true,
	},
	{
		name: "lsp_navigation",
		piName: "lsp_navigation",
		mcpName: "pilens_lsp_navigation",
		situational: true,
		summary:
			"IDE-style LSP navigation: definition, references, implementation, rename, call hierarchy.",
		disableable: true,
	},
	{
		name: "lens_diagnostics",
		piName: "lens_diagnostics",
		mcpName: "pilens_diagnostics",
		disableable: true,
	},
	{
		name: "lens_diagnostic_mark",
		piName: "lens_diagnostic_mark",
		mcpName: undefined,
		situational: true,
		summary:
			"Record a disposition for a diagnostic: false-positive / suppress (inline ignore comment) / defer (this session) / flagged (to fix).",
		disableable: true,
	},
	{
		name: "symbol_search",
		piName: "symbol_search",
		mcpName: "pilens_symbol_search",
		disableable: true,
	},
	{
		name: "module_report",
		piName: "module_report",
		mcpName: "pilens_module_report",
		disableable: true,
	},
	{
		name: "project_report",
		piName: "project_report",
		mcpName: "pilens_project_report",
		situational: true,
		summary:
			"Project orientation from the review graph: ranked hubs, entry points, subsystems.",
		disableable: true,
	},
	{
		name: "read_symbol",
		piName: "read_symbol",
		mcpName: "pilens_read_symbol",
		disableable: true,
	},
	{
		name: "read_enclosing",
		piName: "read_enclosing",
		mcpName: "pilens_read_enclosing",
		disableable: true,
	},
	{
		name: "effective_config",
		piName: "effective_config",
		mcpName: "pilens_effective_config",
		situational: true,
		summary:
			"Resolved configuration with provenance; why a file gets its LSP server and runners.",
		disableable: true,
	},
	{
		name: "pi_lens_activate_tools",
		piName: "pi_lens_activate_tools",
		mcpName: undefined,
		disableable: false,
	},
	{
		name: "analyze",
		piName: undefined,
		mcpName: "pilens_analyze",
		disableable: true,
	},
	{
		name: "health",
		piName: undefined,
		mcpName: "pilens_health",
		disableable: true,
		defaultEnabled: false,
	},
	{
		name: "latency",
		piName: undefined,
		mcpName: "pilens_latency",
		disableable: true,
		defaultEnabled: false,
	},
	{
		name: "project_scan",
		piName: undefined,
		mcpName: "pilens_project_scan",
		disableable: true,
	},
	{
		name: "rebuild",
		piName: undefined,
		mcpName: "pilens_rebuild",
		disableable: true,
		defaultEnabled: false,
	},
	{
		name: "session_start",
		piName: undefined,
		mcpName: "pilens_session_start",
		disableable: false,
	},
	{
		name: "turn_end",
		piName: undefined,
		mcpName: "pilens_turn_end",
		disableable: false,
	},
	{
		name: "session_end",
		piName: undefined,
		mcpName: "pilens_session_end",
		disableable: false,
	},
] as const;

export const LENS_TOOL_NAMES = TOOL_REGISTRY.map(
	(tool) => tool.name,
) as readonly string[];

/** Tool names registered on pi, excluding MCP-only registry entries. */
export const PI_LENS_TOOL_NAMES = TOOL_REGISTRY.flatMap((tool) =>
	tool.piName === undefined ? [] : [tool.piName],
) as readonly string[];

/** A literal tool name of one member of pi's typed `tool_call` union. */
type LiteralToolName<E> = E extends { toolName: infer N extends string }
	? string extends N
		? never
		: N
	: never;

/**
 * #4732: what each of pi's built-in tools can write. Typed against the host's
 * own `ToolCallEvent` union, so a pi release that adds a built-in tool fails to
 * compile here until the tool is placed, and a name pi drops fails too.
 *
 * - `opaque`: a shell, which writes whatever its command does.
 * - `named`: a structured writer; the classified chain records the one path
 *   it names (`classifyMutatingTool`).
 * - `none`: read-only.
 */
const PI_BUILTIN_TOOL_WRITES = {
	bash: "opaque",
	powershell: "opaque",
	write: "named",
	edit: "named",
	read: "none",
	grep: "none",
	find: "none",
	ls: "none",
} as const satisfies Record<
	LiteralToolName<ToolCallEvent>,
	"opaque" | "named" | "none"
>;

/**
 * What pi or pi-lens already decides a tool writes; `undefined` for a tool
 * nobody declares, the only kind pi-lens may learn by watching (#4139, #6721).
 * `pi-lens`: a tool pi-lens registers on pi, which is read-only or records its
 * writes through the mutation bridge.
 */
export function declaredToolWrites(
	toolName: string,
): "opaque" | "named" | "none" | "pi-lens" | undefined {
	if (PI_LENS_TOOL_NAMES.includes(toolName)) return "pi-lens";
	// Own keys only: `constructor` is a tool name like any other.
	return Object.hasOwn(PI_BUILTIN_TOOL_WRITES, toolName)
		? PI_BUILTIN_TOOL_WRITES[toolName as keyof typeof PI_BUILTIN_TOOL_WRITES]
		: undefined;
}

/**
 * #4483: the arguments with which a call of a pi-lens tool changes no file. One
 * whose value decides is not here (`READING_VALUES`).
 */
const READING_ARGUMENTS: Readonly<Record<string, string>> = {
	ast_grep_search:
		"dump pattern lang paths selector context nodeKind insideKind hasKind hasDescendantKind follows precedes rule skip maxMatches groupByFile strictness validateOnly",
	ast_grep_replace:
		"pattern rewrite lang paths insideKind hasKind hasDescendantKind follows precedes strictness",
	ast_grep_outline: "paths lang items view type match pubMembers globs",
	lsp_navigation:
		"operation path file filePath line character symbol endLine endCharacter newName newFilePath command commandArguments query kinds exactMatch topLevelOnly maxResults callHierarchyItem view",
	lens_diagnostics:
		"source scope mode path file filePath concurrency waitMs serverScope refreshRunners maxProjectFiles maxLspFiles includeGenerated analysisRoot severity auxiliary includeRules excludeRules ruleOffset paths",
	lens_diagnostic_mark: "path filePath line message rule tool reason",
	symbol_search: "query limit paths lang",
	module_report:
		"path maxRefsPerSymbol focus view blastRadius blastRadiusDepth callGraph maxCallGraphEntries",
	project_report: "limit focus view",
	read_symbol: "path symbol kind",
	read_enclosing: "path line kinds maxLines onOversize aroundLine",
	effective_config: "path",
	pi_lens_activate_tools: "tools",
};
const READING_VALUES: Readonly<Record<string, readonly unknown[]>> = {
	"ast_grep_replace.apply": [false],
	"lsp_navigation.apply": [false],
	"lens_diagnostic_mark.disposition": ["false-positive", "defer", "flagged"],
};

/**
 * Whether this call of a pi-lens tool changes no file. A tool or an argument
 * that the tables above do not know counts as one that writes.
 */
export function piLensCallReads(
	toolName: string,
	input: Readonly<Record<string, unknown>> = {},
): boolean {
	const known = Object.hasOwn(READING_ARGUMENTS, toolName)
		? READING_ARGUMENTS[toolName]?.split(" ")
		: undefined;
	return (
		known !== undefined &&
		Object.entries(input).every(
			([name, value]) =>
				value === undefined ||
				known.includes(name) ||
				READING_VALUES[`${toolName}.${name}`]?.includes(value),
		)
	);
}

export type ToolRegistryEntry = (typeof TOOL_REGISTRY)[number];

export type LensToolHost = "pi" | "mcp";

/**
 * Registry tools with a pi name but no MCP name are pi-only BY DECLARATION
 * here, never by omission (#2535 F3). A missing entry used to degrade
 * silently into the pi name on MCP, sending the agent to a dead call — the
 * guard in tests/clients/adapter-aware-tool-names.test.ts fails on any
 * pi-only row absent from this map, and `resolveLensToolName` resolves a
 * known-but-unmapped host to `undefined` so callers omit instead of naming.
 */
export const PI_ONLY_TOOL_REASONS: Record<string, string> = {
	ast_grep_outline:
		"pi situational tool with no MCP mirror; MCP parity deferred like read_enclosing was.",
	lens_diagnostic_mark:
		"pi-lens-internal disposition tool; MCP has no equivalent surface (needs its own engine seam and tool route).",
	pi_lens_activate_tools:
		"pi dynamic-tooling loader; MCP lists every tool statically, so there is nothing to activate.",
};

/**
 * Resolve the name an agent can call on the delivery host. Unknown names
 * pass through unchanged (no registry identity). A known tool WITHOUT a
 * mapping on the requested host resolves to `undefined` — the caller must
 * omit or rephrase, never print a name the host cannot resolve.
 */
export function resolveLensToolName(
	name: string,
	host: LensToolHost = "pi",
): string | undefined {
	const entry = TOOL_REGISTRY.find(
		(tool) =>
			tool.name === name || tool.piName === name || tool.mcpName === name,
	);
	if (!entry) return name;
	if (host === "mcp") return entry.mcpName;
	return entry.piName;
}

/**
 * Render already-written advisory text for the delivery host (#2535). The pi
 * host reads it back unchanged. For MCP, every whole-word pi tool name with
 * an MCP mapping becomes its callable MCP name (driven by TOOL_REGISTRY,
 * longest first — never a hand-maintained second map), and the pi-only
 * activation clause is rephrased since MCP lists every tool statically.
 * A pi-only name with no MCP surface never survives translation: it is
 * either rephrased here or caught by the adapter-aware guard.
 */
export function translateGuidanceToolNames(
	content: string,
	host: LensToolHost,
): string {
	if (host === "pi") return content;
	let text = content;
	// #4682 (maintainer decision 2026-10-24, #2535 F3): the situational bullet
	// names only MCP-callable tools. A pi-only row (no mcpName) is dropped from
	// its list, and the bullet goes when none of its names survives. Derived
	// from the registry's mcpName field, never a hand list.
	const piOnly: string[] = [];
	for (const entry of TOOL_REGISTRY) {
		if (typeof entry.piName === "string" && typeof entry.mcpName !== "string") {
			piOnly.push(entry.piName);
		}
	}
	text = text.replace(
		/\n?• Situational \(([^)]*)\): ([^.]*)\.( Use [^\n]*)?/,
		(_match, clause: string, list: string, hint: string | undefined) => {
			const kept: string[] = [];
			for (const name of list.split(", ")) {
				if (!piOnly.includes(name)) kept.push(name);
			}
			if (kept.length === 0) return "";
			return `\n• Situational (${clause}): ${kept.join(", ")}.${hint ?? ""}`;
		},
	);
	const byLength = [...TOOL_REGISTRY].sort(
		(a, b) => (b.piName?.length ?? 0) - (a.piName?.length ?? 0),
	);
	for (const entry of byLength) {
		if (typeof entry.piName !== "string" || typeof entry.mcpName !== "string") {
			continue;
		}
		text = text.replace(
			new RegExp(`\\b${escapeRegExp(entry.piName)}\\b`, "g"),
			entry.mcpName,
		);
	}
	// #4682 (PR #4730 F1): the longer qualified clause first, so MCP never
	// renders a condition it cannot satisfy ("if unlisted" with every tool listed).
	return text
		.replace("activate via pi_lens_activate_tools if unlisted", "call directly")
		.replace("activate via pi_lens_activate_tools", "call directly");
}

export function toolRegistryEntryForPi(
	name: string,
): ToolRegistryEntry | undefined {
	return TOOL_REGISTRY.find((tool) => tool.piName === name);
}

export function toolRegistryEntryForMcp(
	name: string,
): ToolRegistryEntry | undefined {
	return TOOL_REGISTRY.find((tool) => tool.mcpName === name);
}

/** Which tier said so; `default` is the registry row's own `defaultEnabled`. */
export interface LensToolDecision {
	enabled: boolean;
	decidedBy: "required" | "cli" | "project" | "global" | "default";
}

/** Decide one tool. CLI names are comma-separated to support repeatable flags. */
export function decideLensTool(
	name: string,
	globalConfig: unknown,
	projectConfig: unknown,
	cliNoTools?: string | readonly string[],
): LensToolDecision {
	const entry = TOOL_REGISTRY.find((tool) => tool.name === name);
	if (entry?.disableable === false)
		return { enabled: true, decidedBy: "required" };
	const cliNames = Array.isArray(cliNoTools)
		? cliNoTools
		: typeof cliNoTools === "string"
			? cliNoTools.split(",")
			: [];
	if (cliNames.some((entry) => entry.trim() === name))
		return { enabled: false, decidedBy: "cli" };
	const project = readFlagConfigValue(projectConfig, `tools.${name}.enabled`);
	if (project !== undefined) return { enabled: project, decidedBy: "project" };
	const global = readFlagConfigValue(globalConfig, `tools.${name}.enabled`);
	if (global !== undefined) return { enabled: global, decidedBy: "global" };
	// #4835: off unless a config turns it on.
	const enabled = !(
		entry &&
		"defaultEnabled" in entry &&
		!entry.defaultEnabled
	);
	return { enabled, decidedBy: "default" };
}

export function resolveLensToolEnabled(
	name: string,
	globalConfig: unknown,
	projectConfig: unknown,
	cliNoTools?: string | readonly string[],
): boolean {
	return decideLensTool(name, globalConfig, projectConfig, cliNoTools).enabled;
}

/** Copy and validate the known per-tool leaves from one config document. */
export function readToolConfig(
	raw: unknown,
	warnInvalid: (reason: string, code: ConfigDiagnosticCode) => void,
): Record<string, { enabled?: boolean }> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const section = (raw as Record<string, unknown>).tools;
	if (!section || typeof section !== "object" || Array.isArray(section))
		return undefined;
	const result: Record<string, { enabled?: boolean }> = {};
	for (const [name, value] of Object.entries(section)) {
		if (name === "lazy" || name === "exposure") continue;
		const entry = TOOL_REGISTRY.find((tool) => tool.name === name);
		if (!entry) {
			warnInvalid(
				`unknown key "tools.${name}.enabled" is not a recognized pi-lens tool`,
				"PILENS_CFG_0009",
			);
			continue;
		}
		if (!entry.disableable) {
			warnInvalid(
				`key "tools.${name}.enabled" cannot be disabled because it is required for the ${entry.mcpName ? "MCP session" : "pi tool activation"} contract`,
				"PILENS_CFG_0009",
			);
			continue;
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			warnInvalid(
				`tools.${name} must be an object with enabled`,
				"PILENS_CFG_0005",
			);
			continue;
		}
		const enabled = (value as Record<string, unknown>).enabled;
		if (enabled !== undefined && typeof enabled !== "boolean") {
			warnInvalid(`tools.${name}.enabled must be a boolean`, "PILENS_CFG_0005");
			continue;
		}
		result[name] = enabled === undefined ? {} : { enabled };
	}
	return Object.keys(result).length > 0 ? result : undefined;
}
