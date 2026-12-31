/**
 * Normalize a rule id to the form a user typically writes in a
 * `pi-lens-ignore` comment, an inline suppression, or a project-level
 * `disable`/`select` list. Strips the LSP source prefixes (`ast-grep:`;
 * `shuck:` for the shuck LSP's native `C/S/P/X/K` codes, #3968; `Pyright:` and
 * `basedpyright:` for the Pyright language servers, whose analyzer the
 * `pyright` CLI runner also runs, #4629) and the language suffix used by the
 * rule catalogs.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledAstGrepRuleSources } from "../sgconfig.js";
import type { Diagnostic } from "./types.js";

/** Derive language tags from shipped rule filenames, rather than a list. */
export function deriveRuleIdLanguageSuffixes(ruleRoot: string): Set<string> {
	const suffixes = new Set<string>();
	const visit = (dir: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);
			if (entry.isDirectory()) visit(entryPath);
			else {
				const match = /-([a-z0-9]+)\.ya?ml$/i.exec(entry.name);
				if (match) suffixes.add(match[1].toLowerCase());
			}
		}
	};
	visit(ruleRoot);
	return suffixes;
}

const bundledCodeRabbitRules = getBundledAstGrepRuleSources().find(
	(source) =>
		source.exists && source.origin === "bundled" && source.tier === "secondary",
);
const RULE_ID_LANGUAGE_SUFFIXES = new Set(["js"]);
if (bundledCodeRabbitRules) {
	for (const suffix of deriveRuleIdLanguageSuffixes(
		bundledCodeRabbitRules.dir,
	)) {
		RULE_ID_LANGUAGE_SUFFIXES.add(suffix);
	}
}

/**
 * LSP diagnostic source prefixes that a user's suppressed spelling omits.
 * LSP-sourced diagnostics render `rule` as `"<source>:<code>"`
 * (`clients/dispatch/utils/lsp-diagnostics.ts`), but the user lists the BARE
 * code in `pi-lens-ignore` comments and `rules.<id>.disable` — so those
 * namespaces (plus `shuck`'s native `C/S/P/X/K` codes, whose diagnostics the
 * shuck LSP sources as `shuck:C001`; #3968) strip the prefix before the
 * policy, inline-suppression and matcher comparisons run. Anchored at the
 * start (only the rendered `<source>:` form), so a code that merely CONTAINS
 * the token keeps matching raw.
 *
 * The list is closed, and each entry is spelled as its server publishes it
 * (`pyright-langserver`: `source: "Pyright"`; `basedpyright-langserver`:
 * `source: "basedpyright"`). A server not on it keeps its prefix: another
 * analyzer's same-named code is another finding, and stripping every
 * `<source>:` would merge them (#4629).
 */
const LSP_SOURCE_PREFIXES = [
	"ast-grep:",
	"shuck:",
	"Pyright:",
	"basedpyright:",
];

export function normalizeRuleId(ruleId: string): string {
	let normalized = ruleId;
	for (const prefix of LSP_SOURCE_PREFIXES) {
		if (normalized.startsWith(prefix)) {
			normalized = normalized.slice(prefix.length);
			break;
		}
	}
	for (const suffix of RULE_ID_LANGUAGE_SUFFIXES) {
		if (normalized.endsWith(`-${suffix}`)) {
			normalized = normalized.slice(0, -(suffix.length + 1));
		}
	}
	return normalized;
}

/**
 * Cross-tool finding classes (#5416): the issues several linters name with
 * their own rule ids. `const unused = 1;` is oxlint `no-unused-vars` (a
 * warning), biome `noUnusedVariables` (an error) and ruff `F841`; one
 * undefined name is ruff `F821` and pyright `reportUndefinedVariable`. A
 * class gives its members one key (`findingClassKey`) and one severity
 * (`withClassSeverity`), both read by the dispatcher's class merge after the
 * per-copy filters, the delta and the pre-edit seed; the blocker record's merge
 * reads the key too. So the verdict no longer depends on which tool of a
 * fallback chain answered, and a tool that runs beside another reports the
 * finding once.
 *
 * The table is closed and keyed by the EMITTED `tool` and the rule exactly as
 * that tool spells it. A pair not listed is no member: it keeps its own key and
 * its own severity, so another analyzer's same-named rule is never merged
 * (the `LSP_SOURCE_PREFIXES` rule, #4629). A language server's rule reads
 * `<source>:<code>`; only the two Pyright servers' spellings are members.
 */
export type FindingClass =
	| "unused-variable"
	| "unused-import"
	| "undefined-name";

const FINDING_CLASS_RULES: ReadonlyMap<
	string,
	ReadonlyMap<string, FindingClass>
> = new Map([
	[
		"eslint",
		new Map<string, FindingClass>([
			["no-unused-vars", "unused-variable"],
			["@typescript-eslint/no-unused-vars", "unused-variable"],
			["no-undef", "undefined-name"],
		]),
	],
	[
		"oxlint",
		new Map<string, FindingClass>([
			["no-unused-vars", "unused-variable"],
			["no-undef", "undefined-name"],
		]),
	],
	[
		"biome",
		new Map<string, FindingClass>([
			["lint/correctness/noUnusedVariables", "unused-variable"],
			["lint/correctness/noUnusedImports", "unused-import"],
			["lint/correctness/noUndeclaredVariables", "undefined-name"],
		]),
	],
	[
		"ruff",
		new Map<string, FindingClass>([
			["F841", "unused-variable"],
			["F401", "unused-import"],
			["F821", "undefined-name"],
		]),
	],
	[
		"pyright",
		new Map<string, FindingClass>([
			["reportUnusedVariable", "unused-variable"],
			["reportUnusedImport", "unused-import"],
			["reportUndefinedVariable", "undefined-name"],
		]),
	],
	["mypy", new Map<string, FindingClass>([["name-defined", "undefined-name"]])],
]);

/** The two servers whose analyzer the `pyright` CLI runner also runs. */
const PYRIGHT_LSP_SOURCE = /^(?:Pyright|basedpyright):(.+)$/;

/** The class a finding belongs to, or `undefined` for any pair not listed. */
export function findingClassOf(
	d: Pick<Diagnostic, "tool" | "rule">,
): FindingClass | undefined {
	const rule = d.rule;
	if (!rule) return undefined;
	const tool = d.tool;
	if (tool === "lsp") {
		const code = PYRIGHT_LSP_SOURCE.exec(rule)?.[1];
		return code === undefined
			? undefined
			: FINDING_CLASS_RULES.get("pyright")?.get(code);
	}
	return FINDING_CLASS_RULES.get(tool)?.get(rule);
}

/**
 * The dedupe key of a class member at one place, or `undefined` for a finding
 * outside every class. The tool and the rule are not part of it: that is what
 * makes two tools' copies one finding.
 */
export function findingClassKey(
	d: Pick<Diagnostic, "tool" | "rule" | "filePath" | "line" | "column">,
): string | undefined {
	const cls = findingClassOf(d);
	return cls === undefined
		? undefined
		: `${d.filePath}:${d.line ?? 1}:${d.column ?? 1}:class:${cls}`;
}

/**
 * A class member at a non-blocking tier, raised to the class's one severity:
 * `error`, a blocker. The delta already blocks a new unused value whatever its
 * tool says, with its note (`promoteDeltaFindingsToBlockers`, which runs first);
 * this makes the first dispatch of a file, and `--no-delta`, answer the same
 * way for every tool. A blocker, a runner fault and any other tier (`fixed`,
 * `silent`) pass unchanged, as the same object.
 */
export function withClassSeverity<T extends Diagnostic>(d: T): T {
	if (d.runnerFault === true) return d;
	if (d.semantic !== "warning" && d.semantic !== "none") return d;
	if (findingClassOf(d) === undefined) return d;
	return { ...d, severity: "error", semantic: "blocking" };
}

/**
 * #6590: when one finding may stand for another on its line. Two findings on a
 * line are one problem only if a table below says so; any pair not listed is
 * two findings, so both show. A missing entry costs a second row, a wrong one
 * hides a finding.
 */
type Problem =
	| FindingClass
	| "unreachable-code"
	| "duplicate-key"
	| "const-assign"
	| "redeclare"
	| "unused-label"
	| "unused-private-member";

/**
 * TypeScript codes, as the TypeScript, Vue/Svelte (`ts`) and Deno servers
 * publish them. The codes that report every name of a statement at once
 * (6192, 6198, 6199) are left out: a linter may report only some of them.
 */
const TS_CODES: ReadonlyMap<string, readonly Problem[]> = new Map([
	["1117", ["duplicate-key"]],
	["2304", ["undefined-name"]],
	["2451", ["redeclare"]],
	["2552", ["undefined-name"]],
	["2588", ["const-assign"]],
	["6133", ["unused-variable", "unused-import", "unused-private-member"]],
	["6138", ["unused-private-member"]],
	["6196", ["unused-variable", "unused-import"]],
	["7027", ["unreachable-code"]],
	["7028", ["unused-label"]],
]);
const TS_SOURCES = ["typescript", "ts", "deno-ts"];

/** Lint rules beside `FINDING_CLASS_RULES` that a TypeScript code restates. */
const LINT_PROBLEMS: ReadonlyMap<string, Problem> = new Map([
	...["eslint", "oxlint"].flatMap((tool): [string, Problem][] => [
		[`${tool} no-unreachable`, "unreachable-code"],
		[`${tool} no-dupe-keys`, "duplicate-key"],
		[`${tool} no-const-assign`, "const-assign"],
		[`${tool} no-redeclare`, "redeclare"],
		[`${tool} no-unused-labels`, "unused-label"],
		[`${tool} no-unused-private-class-members`, "unused-private-member"],
	]),
	[
		"eslint @typescript-eslint/no-unused-private-class-members",
		"unused-private-member",
	],
	[
		"biome lint/correctness/noUnusedPrivateClassMembers",
		"unused-private-member",
	],
	["biome lint/correctness/noUnusedFunctionParameters", "unused-variable"],
	["biome lint/correctness/noUnreachable", "unreachable-code"],
	["biome lint/suspicious/noDuplicateObjectKeys", "duplicate-key"],
	["biome lint/correctness/noConstAssign", "const-assign"],
	["biome lint/suspicious/noRedeclare", "redeclare"],
	["biome lint/correctness/noUnusedLabels", "unused-label"],
]);

/** The server's spelling of a rule whose analyzer the lint runner also runs. */
function sameAnalyzerRule(tool: string, rule: string): string | undefined {
	if (tool === "shellcheck") return `shellcheck:${rule}`;
	if (tool === "rubocop") return `RuboCop:${rule}`;
	if (tool !== "rust-clippy") return undefined;
	return rule.startsWith("clippy::")
		? `clippy:${rule.slice("clippy::".length)}`
		: `rustc:${rule}`;
}

/** hadolint's rule for a `trivy config` Dockerfile check, by check number. */
const TRIVY_HADOLINT: ReadonlyArray<[number: string, hadolint: string]> = [
	["001", "DL3006"],
	["001", "DL3007"],
	["002", "DL3002"],
	["005", "DL3020"],
	["007", "DL4004"],
	["009", "DL3000"],
	["010", "DL3004"],
	["016", "DL4003"],
	["021", "DL3014"],
	["022", "DL4000"],
	["024", "DL3005"],
	["025", "DL3019"],
	["029", "DL3015"],
];
/** Both spellings trivy has published a check id in. */
const TRIVY_HADOLINT_PAIRS: ReadonlySet<string> = new Set(
	TRIVY_HADOLINT.flatMap(([n, dl]) => [`DS${n} ${dl}`, `DS-0${n} ${dl}`]),
);

/**
 * Whether two rows, from two tools, state one problem, whichever of them stands.
 * The delta and the recorded-blocker carry ask this (#6603). One tool's two rows
 * of a class are two problems: their messages name them.
 */
export function reportsSameProblem(a: Diagnostic, b: Diagnostic): boolean {
	const key = findingClassKey(a);
	return (
		(key !== undefined && a.tool !== b.tool && key === findingClassKey(b)) ||
		restatesFinding(a, b) ||
		restatesFinding(b, a)
	);
}

/** The tool of the tables above that a server's or runner's id stands for. */
const SERVER_TOOLS: ReadonlyMap<string, string> = new Map([
	["typescript", "ts"],
	["vue", "ts"],
	["svelte", "ts"],
	["deno", "ts"],
	["python", "pyright"],
	["bash", "shellcheck"],
	["ruby", "rubocop"],
	["rust", "rust-clippy"],
]);
const RUNNER_TOOLS: ReadonlyMap<string, string> = new Map([
	["biome-check-json", "biome"],
	["ruff-lint", "ruff"],
]);
/** The lint runner whose analyzer a server's `<source>:` prefix names. */
const ANALYZER_SOURCES: ReadonlyMap<string, string> = new Map([
	["shellcheck", "shellcheck"],
	["RuboCop", "rubocop"],
	["clippy", "rust-clippy"],
	["rustc", "rust-clippy"],
]);

/**
 * Whether the server or runner `sourceId` could report `row`'s problem, by the
 * row's rule alone: some row of that source would pass
 * {@link reportsSameProblem}. `lsp`, the runner, speaks for every server.
 */
export function mayRestate(
	row: Pick<Diagnostic, "tool" | "rule">,
	sourceId: string,
): boolean {
	const { tool, rule } = row;
	if (!rule) return false;
	if (sourceId === "lsp")
		return [...SERVER_TOOLS.keys()].some((id) => mayRestate(row, id));
	const fromServer = SERVER_TOOLS.has(sourceId);
	if (tool === "lsp" && fromServer) return false;
	const other =
		SERVER_TOOLS.get(sourceId) ?? RUNNER_TOOLS.get(sourceId) ?? sourceId;
	if (other === tool && !fromServer) return false;
	const [source = "", code = ""] = rule.split(":");
	if (tool === "lsp" && ANALYZER_SOURCES.has(source))
		return ANALYZER_SOURCES.get(source) === other;
	if (fromServer && sameAnalyzerRule(tool, rule) !== undefined)
		return other === tool;
	if (tool === "hadolint" || tool === "trivy-config")
		return [...TRIVY_HADOLINT_PAIRS].some((pair) => {
			const [check, dl] = pair.split(" ");
			return tool === "hadolint"
				? other === "trivy-config" && dl === rule
				: other === "hadolint" && check === rule;
		});
	const cls = findingClassOf(row);
	const lint = cls ?? LINT_PROBLEMS.get(`${tool} ${rule}`);
	if (other === "ts")
		return (
			lint !== undefined &&
			[...TS_CODES.values()].some((problems) => problems.includes(lint))
		);
	const classes = [...(FINDING_CLASS_RULES.get(other)?.values() ?? [])];
	if (cls !== undefined) return classes.includes(cls);
	const stated =
		tool === "lsp" && TS_SOURCES.includes(source) ? TS_CODES.get(code) : [];
	return (stated ?? []).some(
		(problem) =>
			classes.some((c) => c === problem) ||
			[...LINT_PROBLEMS].some(
				([key, p]) => p === problem && key.startsWith(`${other} `),
			),
	);
}

/**
 * True when `standing` (a language server's finding, or hadolint's) states the
 * problem `copy` states, on the same line of the same file. Severity is the
 * caller's decision.
 */
export function restatesFinding(
	standing: Diagnostic,
	copy: Diagnostic,
): boolean {
	if (standing.filePath !== copy.filePath) return false;
	if ((standing.line ?? 1) !== (copy.line ?? 1)) return false;
	const { tool, rule } = copy;
	if (!rule || !standing.rule) return false;
	if (tool === "trivy-config")
		return (
			standing.tool === "hadolint" &&
			TRIVY_HADOLINT_PAIRS.has(`${rule} ${standing.rule}`)
		);
	if (standing.tool !== "lsp") return false;
	if (standing.rule === sameAnalyzerRule(tool, rule)) return true;
	const [source = "", code = ""] = standing.rule.split(":");
	const problems = TS_SOURCES.includes(source) ? TS_CODES.get(code) : undefined;
	const problem = findingClassOf(copy) ?? LINT_PROBLEMS.get(`${tool} ${rule}`);
	if (!problem || !problems?.includes(problem)) return false;
	// TypeScript puts an unused import declaration at its first column, a
	// linter at the name. A class member is never that import.
	return (
		standing.column === copy.column ||
		(code === "6133" &&
			standing.column === 1 &&
			problem !== "unused-private-member")
	);
}
