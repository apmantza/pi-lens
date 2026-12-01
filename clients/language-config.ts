/**
 * `languages`: the opt-in, per-language tool policy (#195). Docs:
 * `docs/languages.md`.
 *
 * NO DEFAULT CHANGE. A file no entry governs, and any domain or field an
 * entry leaves out, takes the default path. Every accessor below answers
 * `undefined` for "not configured".
 *
 * MATCHING. `files` patterns first, then the file's language key, most
 * specific first (`zsh`, then `shell`; `clients/language-key.ts`). Unknown
 * keys and fields drop with `PILENS_CFG_0005`. `files` is our addition to
 * #195: paths like `.zshrc` that no registry rule can place. A pattern with
 * a `/` is relative to the directory of the config file that declared it
 * (`$HOME` for the global tier), like `rules.<id>.ignorePaths`; a bare name
 * matches the file name anywhere.
 *
 * MERGE. Field by field (#195); lists take the core's `replace`.
 *
 * APPLY (#5840). Each domain's tool choice (`lsp.server`, `lint.tools`,
 * `format.formatter`, `autofix.tools`) either always applies or applies
 * only when the project has not chosen for itself (`apply: "unconfigured"`).
 * Unset, it follows the tier that set the tool choice: `unconfigured` for
 * the global file (a personal default), `always` for a project file (the
 * project choosing). `enabled: false` never yields: a turn-off is not a
 * tool choice. Each consumer owns its own "did the project choose?" probe
 * and asks {@link yieldsToProject}.
 *
 * TRUST. Policies name existing ids only, so a project may set them
 * untrusted. Each domain's consumer validates its own ids: this module
 * cannot import their registries without a `no-client-cycles` cycle.
 */

import * as os from "node:os";
import { basename, dirname } from "node:path";
import type {
	ConfigDocument,
	PiLensConfigResolution,
} from "./config-resolve.js";
import {
	boundedKeyLabel,
	type MigrationRecord,
	migrationSubject,
} from "./config-core/records.js";
import type { Provenance } from "./config-core/provenance.js";
import { minimatch } from "./deps/minimatch.js";
import { realpathOrResolve, relativeInside } from "./path-utils.js";
import {
	type ParsedLanguageKey,
	parseLanguageKey,
	resolveFileLanguage,
	type ResolvedLanguageKey,
	resolveLanguageKey,
} from "./language-key.js";

/** The top-level config key (#195). */
export const LANGUAGES_NAMESPACE_KEY = "languages";

/** The domains a policy configures, in the order a view renders them. */
export const LANGUAGE_DOMAINS = ["lsp", "lint", "format", "autofix"] as const;
export type LanguageDomain = (typeof LANGUAGE_DOMAINS)[number];

/**
 * Whether a domain's tool choice applies over the project's own tool
 * config (#5840): `always` does, `unconfigured` steps aside for it.
 */
export type ApplyMode = "always" | "unconfigured";
export const APPLY_MODES: readonly ApplyMode[] = ["always", "unconfigured"];

/**
 * The project's own choice a domain stepped aside for: the tool, and the
 * config file that shows the project chose it.
 */
export interface ProjectChoice {
	readonly tool: string;
	readonly file?: string;
}

/** The fields every domain shares. */
interface DomainPolicy {
	readonly enabled?: boolean;
	/**
	 * Resolved: the declared value, else the default for the tier that set
	 * the domain's tool choice. Undefined when the domain makes no tool
	 * choice (only `enabled` or `mode`), which has nothing to yield.
	 */
	readonly apply?: ApplyMode;
}

/** `languages.<id>.lsp`: the language's primary server. */
export interface LspPolicy extends DomainPolicy {
	/** `false` = no language server for the language's files. */
	readonly enabled?: boolean;
	/** The one primary language server, by id. */
	readonly server?: string;
	/**
	 * Set by the LSP registry compiler when `server` names no registered
	 * language server. The policy then attaches none, never a fallback.
	 */
	readonly unusable?: true;
}

/**
 * How several `lint.tools` run (#195): `all` runs every available listed
 * linter; `fallback` runs the first listed linter that is available.
 */
export type LintMode = "all" | "fallback";

/** `languages.<id>.lint`: the language's linters. */
export interface LintPolicy extends DomainPolicy {
	/** `false` = no linters for the language's files. */
	readonly enabled?: boolean;
	/** The linters, by dispatch runner id, in order of preference. */
	readonly tools?: readonly string[];
	readonly mode?: LintMode;
}

/** `languages.<id>.format`: the language's formatter. */
export interface FormatPolicy extends DomainPolicy {
	/** `false` = no formatting for the language's files. */
	readonly enabled?: boolean;
	/** The one formatter, by name. */
	readonly formatter?: string;
}

/** `languages.<id>.autofix`: the language's safe fixers. */
export interface AutofixPolicy extends DomainPolicy {
	/**
	 * `false` = no autofix for the language's files. `true` cannot turn on
	 * autofix the global `autofix.enabled` or `--no-autofix` turned off: that
	 * gate runs before any policy is read (narrow only).
	 */
	readonly enabled?: boolean;
	/** The fixers, by autofix tool name, in the order they run. */
	readonly tools?: readonly string[];
}

/** One language key's declared policy. An absent field = the default path. */
export interface LanguagePolicy {
	readonly key: string;
	readonly parsed: ParsedLanguageKey;
	readonly files?: readonly string[];
	/**
	 * The directory `files` patterns with a `/` are relative to: the declaring
	 * config file's directory, or `$HOME` for the global tier. Undefined when
	 * the resolution carries no provenance; such patterns then match nothing.
	 */
	readonly filesBase?: string;
	readonly lsp?: LspPolicy;
	readonly lint?: LintPolicy;
	readonly format?: FormatPolicy;
	readonly autofix?: AutofixPolicy;
}

/** A resolution's validated language policies. */
export interface LanguageConfig {
	/**
	 * Entries in the order `files` patterns are tried: the nearer config
	 * document's entry first (a nested file over the project's over the
	 * global one), config order within one document.
	 */
	readonly entries: ReadonlyMap<string, LanguagePolicy>;
}

/** How a file reached the policy that governs it. */
export type LanguageMatch = "files" | "language";

/** The policy governing one file, and how it was reached. */
export interface FileLanguagePolicy {
	readonly policy: LanguagePolicy;
	readonly via: LanguageMatch;
	/**
	 * The file's resolved language key, when one was needed to decide. A
	 * `files` match decides without it.
	 */
	readonly language?: ResolvedLanguageKey;
}

/** The policies of one resolution, plus records for what was dropped. */
export interface LanguageConfigResolution {
	/** Undefined when nothing is declared: the hot path for most projects. */
	readonly config: LanguageConfig | undefined;
	readonly records: readonly MigrationRecord[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** The JSON pointer of a policy field (`~` and `/` escaped, RFC 6901). */
export function languagePointer(key: string, ...fields: string[]): string {
	const escaped = key.replaceAll("~", "~0").replaceAll("/", "~1");
	return [`/${LANGUAGES_NAMESPACE_KEY}/${escaped}`, ...fields].join("/");
}

/** True when `root` holds a value at every segment of a pointer. */
function holdsPath(root: unknown, segments: readonly string[]): boolean {
	let node = root;
	for (const segment of segments) {
		const fields = asRecord(node);
		if (!fields || !Object.hasOwn(fields, segment)) return false;
		node = fields[segment];
	}
	return true;
}

/**
 * The nearest document that holds `pointer` (RFC 6901, so `~1` is `/`). A
 * dropped key or unknown field has no provenance leaf, so this finds the
 * file that wrote it.
 */
function documentHolding(
	resolution: PiLensConfigResolution,
	pointer: string,
): ConfigDocument | undefined {
	const segments = pointer
		.split("/")
		.slice(1)
		.map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
	for (let index = resolution.documents.length - 1; index >= 0; index -= 1) {
		const document = resolution.documents[index];
		if (document && holdsPath(document.value, segments)) return document;
	}
	return undefined;
}

function recordFor(
	resolution: PiLensConfigResolution,
	pointer: string,
	reason: string,
): MigrationRecord {
	const decidedBy: Provenance | undefined = resolution.provenance.get(pointer);
	// A value the merge dropped has no provenance: the document that holds it
	// names the file and the tier, so the record reaches one subsystem.
	const holder = decidedBy ? undefined : documentHolding(resolution, pointer);
	const file =
		decidedBy?.file ?? holder?.file ?? resolution.documents.at(-1)?.file ?? "";
	const tier = decidedBy?.tier ?? holder?.tier;
	return {
		code: "PILENS_CFG_0005",
		file,
		key: pointer,
		subject: migrationSubject(file, pointer),
		reason,
		...(tier ? { tier } : {}),
	};
}

/** A de-duplicated string list in first-seen order, or undefined. */
function stringList(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const member of value) {
		if (typeof member !== "string" || seen.has(member)) continue;
		seen.add(member);
		out.push(member);
	}
	return out;
}

/**
 * One domain's fields: `enabled` (boolean), the named string fields, and
 * the named list fields. Undefined when the domain sets none, so an empty
 * domain stays on the default path.
 */
function domainOf(
	value: unknown,
	strings: readonly string[],
	lists: readonly string[] = [],
): Record<string, unknown> | undefined {
	const body = asRecord(value);
	if (!body) return undefined;
	const out: Record<string, unknown> = {};
	if (typeof body.enabled === "boolean") out.enabled = body.enabled;
	for (const key of strings)
		if (typeof body[key] === "string") out[key] = body[key];
	for (const key of lists) {
		const list = stringList(body[key]);
		if (list !== undefined) out[key] = list;
	}
	return Object.keys(out).length === 0 ? undefined : out;
}

function lintPolicyOf(value: unknown): LintPolicy | undefined {
	const lint = domainOf(value, ["mode"], ["tools"]);
	if (lint && lint.mode !== "all" && lint.mode !== "fallback") {
		delete lint.mode;
		if (Object.keys(lint).length === 0) return undefined;
	}
	return lint as LintPolicy | undefined;
}

/**
 * #195: "lint.mode is explicit when multiple tools are named". A policy that
 * names several tools without a mode gets one record and runs as `all`, the
 * reading that drops no linter the operator listed.
 */
function lintModeRecord(
	resolution: PiLensConfigResolution,
	key: string,
	lint: LintPolicy | undefined,
): MigrationRecord | undefined {
	if (!lint?.tools || lint.tools.length < 2 || lint.mode !== undefined)
		return undefined;
	return recordFor(
		resolution,
		languagePointer(key, "lint", "tools"),
		`languages.${boundedKeyLabel(key)}.lint names several tools without a ` +
			'mode; running them all (set mode to "all" or "fallback")',
	);
}

/** Every setting a `languages.<id>` entry accepts, by domain. */
const KNOWN_FIELDS: Readonly<Record<string, readonly string[] | null>> = {
	files: null,
	lsp: ["enabled", "server", "apply"],
	lint: ["enabled", "tools", "mode", "apply"],
	format: ["enabled", "formatter", "apply"],
	autofix: ["enabled", "tools", "apply"],
};

/** `PILENS_CFG_0005` records for settings an entry names that do not exist. */
function unknownFieldRecords(
	resolution: PiLensConfigResolution,
	key: string,
	body: Record<string, unknown>,
): MigrationRecord[] {
	const records: MigrationRecord[] = [];
	const unknown = (pointer: string, label: string) =>
		records.push(
			recordFor(
				resolution,
				pointer,
				`languages.${boundedKeyLabel(key)}.${label} is not a known setting; ignored`,
			),
		);
	for (const [field, value] of Object.entries(body)) {
		// Own properties only: `toString` is an unknown field, not a method.
		if (!Object.hasOwn(KNOWN_FIELDS, field)) {
			unknown(languagePointer(key, field), boundedKeyLabel(field));
			continue;
		}
		const subfields = KNOWN_FIELDS[field];
		const domain = asRecord(value);
		if (!subfields || !domain) continue;
		for (const sub of Object.keys(domain))
			if (!subfields.includes(sub))
				unknown(
					languagePointer(key, field, sub),
					`${field}.${boundedKeyLabel(sub)}`,
				);
	}
	return records;
}

/** Each domain's tool-choice field: the one `apply` governs. */
export const TOOL_CHOICE_FIELD: Readonly<Record<LanguageDomain, string>> = {
	lsp: "server",
	lint: "tools",
	format: "formatter",
	autofix: "tools",
};

/**
 * A domain with its `apply` resolved (#5840): the declared value, else the
 * default for the tier that set the tool choice. A domain with no tool
 * choice carries none. The schema's enum already dropped an unknown value,
 * with its own `PILENS_CFG_0005` record, so one never reaches here.
 */
function withApply<T extends Record<string, unknown>>(
	resolution: PiLensConfigResolution,
	key: string,
	domain: LanguageDomain,
	parsed: T | undefined,
	raw: unknown,
): T | undefined {
	const declared = asRecord(raw)?.apply;
	const valid = APPLY_MODES.find((mode) => mode === declared);
	if (!parsed) return undefined;
	const field = TOOL_CHOICE_FIELD[domain];
	if (parsed[field] === undefined) return parsed;
	const tier = resolution.provenance.get(
		languagePointer(key, domain, field),
	)?.tier;
	const apply: ApplyMode =
		valid ?? (tier === "global" ? "unconfigured" : "always");
	return { ...parsed, apply };
}

/**
 * The project's own choice a domain steps aside for (#5840), or undefined
 * when the domain's policy applies. Only an `unconfigured` tool choice
 * yields, and only when `probe` finds the project's own config; the probe
 * runs only then. `enabled: false` never yields.
 */
export function yieldsToProject(
	domain: DomainPolicy | undefined,
	probe: () => ProjectChoice | undefined,
): ProjectChoice | undefined {
	if (!domain || domain.enabled === false) return undefined;
	if (domain.apply !== "unconfigured") return undefined;
	return probe();
}

/**
 * The directory `files` patterns are relative to, from the provenance of the
 * `files` list: the declaring file's directory, or `$HOME` for the global
 * tier.
 */
function filesBaseOf(
	resolution: PiLensConfigResolution,
	key: string,
): string | undefined {
	const provenance = resolution.provenance.get(languagePointer(key, "files"));
	// Canonical, as the resolver records a project file (#5838 r4 F9): with
	// `$HOME` a link, the real spelling of a file would otherwise miss it.
	if (provenance?.tier === "global") return realpathOrResolve(os.homedir());
	return provenance?.file === undefined ? undefined : dirname(provenance.file);
}

/**
 * How near the document that declared an entry's `files` is (its index in the
 * resolution's documents, which are listed lowest precedence first), and the
 * entry's place in that document's own `languages` order: the tie-break, since
 * the merged key order keeps a key both tiers name in its farther slot. An
 * entry with no `files` (or no provenance) ranks lowest; it is never tried.
 */
function filesRankOf(
	resolution: PiLensConfigResolution,
	key: string,
): { rank: number; order: number } {
	const file = resolution.provenance.get(languagePointer(key, "files"))?.file;
	if (file === undefined) return { rank: -1, order: 0 };
	for (let index = resolution.documents.length - 1; index >= 0; index -= 1) {
		const document = resolution.documents[index];
		if (document?.file !== file) continue;
		const section = asRecord(
			asRecord(document.value)?.[LANGUAGES_NAMESPACE_KEY],
		);
		return {
			rank: index,
			order: section === undefined ? 0 : Object.keys(section).indexOf(key),
		};
	}
	return { rank: -1, order: 0 };
}

/**
 * The validated language policies of one resolution. Pure: reads the
 * resolution and writes nothing; the caller reports the records.
 */
export function languageConfigOf(
	resolution: PiLensConfigResolution,
): LanguageConfigResolution {
	const section = asRecord(resolution.value[LANGUAGES_NAMESPACE_KEY]);
	if (!section) return { config: undefined, records: [] };
	const ranked: { policy: LanguagePolicy; rank: number; order: number }[] = [];
	const records: MigrationRecord[] = [];
	for (const [key, raw] of Object.entries(section)) {
		const parsed = parseLanguageKey(key);
		if (!parsed) {
			records.push(
				recordFor(
					resolution,
					languagePointer(key),
					`languages key "${boundedKeyLabel(key)}" is not a known ` +
						"language id or shell dialect; dropped",
				),
			);
			continue;
		}
		const body = asRecord(raw);
		if (!body) continue;
		records.push(...unknownFieldRecords(resolution, key, body));
		const files = stringList(body.files);
		const filesBase =
			files === undefined ? undefined : filesBaseOf(resolution, key);
		const lsp = withApply(
			resolution,
			key,
			"lsp",
			domainOf(body.lsp, ["server"]),
			body.lsp,
		) as LspPolicy | undefined;
		const lint = withApply(
			resolution,
			key,
			"lint",
			lintPolicyOf(body.lint) as Record<string, unknown> | undefined,
			body.lint,
		) as LintPolicy | undefined;
		const format = withApply(
			resolution,
			key,
			"format",
			domainOf(body.format, ["formatter"]),
			body.format,
		) as FormatPolicy | undefined;
		const autofix = withApply(
			resolution,
			key,
			"autofix",
			domainOf(body.autofix, [], ["tools"]),
			body.autofix,
		) as AutofixPolicy | undefined;
		const modeRecord = lintModeRecord(resolution, key, lint);
		if (modeRecord) records.push(modeRecord);
		ranked.push({
			...(files === undefined
				? { rank: -1, order: 0 }
				: filesRankOf(resolution, key)),
			policy: {
				key,
				parsed,
				...(files === undefined ? {} : { files }),
				...(filesBase === undefined ? {} : { filesBase }),
				...(lsp === undefined ? {} : { lsp }),
				...(lint === undefined ? {} : { lint }),
				...(format === undefined ? {} : { format }),
				...(autofix === undefined ? {} : { autofix }),
			},
		});
	}
	// Nearest document first. The merged key order is farthest first (a key
	// both tiers name keeps its global slot), so a global entry would beat a
	// nearer project entry for a file both name. Within one document the
	// document's own key order decides, as docs/languages.md states.
	ranked.sort((a, b) => b.rank - a.rank || a.order - b.order);
	const entries = new Map(ranked.map(({ policy }) => [policy.key, policy]));
	return {
		config: entries.size === 0 ? undefined : { entries },
		records,
	};
}

const PATTERN_OPTIONS = { dot: true, nocomment: true, nonegate: true };

function normalizedPath(filePath: string): string {
	return filePath.replaceAll("\\", "/");
}

/**
 * True when one `files` pattern matches the file. A bare name matches the
 * file name anywhere; a pattern with a `/` matches the path relative to
 * `base` (a leading `/` roots it there too), and nothing outside `base`.
 */
export function languageFilePatternMatches(
	pattern: string,
	filePath: string,
	base?: string,
): boolean {
	if (pattern.length === 0) return false;
	if (!pattern.includes("/"))
		return minimatch(
			basename(normalizedPath(filePath)),
			pattern,
			PATTERN_OPTIONS,
		);
	if (base === undefined) return false;
	const rel = insideBase(base, filePath);
	if (rel === undefined) return false;
	return minimatch(
		normalizedPath(rel),
		pattern.replace(/^\/+/, ""),
		PATTERN_OPTIONS,
	);
}

/**
 * `filePath` relative to `base` (the path-utils seam), also through
 * symlinks: the resolver records the declaring file by its real path
 * (`/private/tmp/...`) while a caller may name a file through a link
 * (`/tmp/...`), so a path that seems to escape is retried by its real path.
 */
function insideBase(base: string, filePath: string): string | undefined {
	const direct = relativeInside(base, filePath);
	if (direct !== undefined) return direct === "" ? undefined : direct;
	const real = realpathOrResolve(filePath);
	if (real === filePath) return undefined;
	const viaReal = relativeInside(base, real);
	return viaReal === "" ? undefined : viaReal;
}

/**
 * The policy that governs `filePath`, or undefined for the default path.
 * The dialect (a read of the file's head) is resolved only when some entry
 * names a dialect of the file's language.
 */
export function languagePolicyForFile(
	config: LanguageConfig | undefined,
	filePath: string,
): FileLanguagePolicy | undefined {
	if (!config) return undefined;
	for (const policy of config.entries.values()) {
		if (
			policy.files?.some((pattern) =>
				languageFilePatternMatches(pattern, filePath, policy.filesBase),
			)
		)
			return { policy, via: "files" };
	}
	const resolved = resolveFileLanguage(filePath);
	if (resolved === undefined) return undefined;
	const id = resolved.entry.id;
	const wantsDialect = [...config.entries.values()].some(
		(policy) =>
			policy.parsed.language === id && policy.parsed.dialect !== undefined,
	);
	if (!wantsDialect) {
		const policy = config.entries.get(id);
		return policy
			? {
					policy,
					via: "language",
					language: {
						language: id,
						...(resolved.entry.kind === undefined
							? {}
							: { kind: resolved.entry.kind }),
						languageSource: resolved.source,
						candidates: [id],
					},
				}
			: undefined;
	}
	const language = resolveLanguageKey(filePath);
	for (const candidate of language.candidates) {
		const policy = config.entries.get(candidate);
		if (policy) return { policy, via: "language", language };
	}
	return undefined;
}

/**
 * The `lsp` choice for `filePath`: `[server]`, `[]` for `enabled: false`
 * (which wins over a merged-in `server`), `[]` for an unusable server, or
 * undefined for the default path.
 */
export function configuredLspServers(
	config: LanguageConfig | undefined,
	filePath: string,
):
	| { readonly ids: readonly string[]; readonly match: FileLanguagePolicy }
	| undefined {
	const match = languagePolicyForFile(config, filePath);
	const lsp = match?.policy.lsp;
	if (!match || !lsp) return undefined;
	if (lsp.enabled === false) return { ids: [], match };
	// An unusable server (unknown, auxiliary, or refused) names nothing: the
	// language gets no primary, and an auxiliary keeps its own matching.
	if (lsp.server !== undefined)
		return { ids: lsp.unusable ? [] : [lsp.server], match };
	return undefined;
}

/** The linters a `lint` policy chooses, and how they run. */
export interface ConfiguredLint {
	readonly tools: readonly string[];
	readonly mode: LintMode;
}

/**
 * The `lint` choice: `tools` and `mode` (default `all`), `[]` for
 * `enabled: false`, or undefined for the default path.
 */
export function configuredLintOf(
	policy: LanguagePolicy | undefined,
): ConfiguredLint | undefined {
	const lint = policy?.lint;
	if (!lint) return undefined;
	if (lint.enabled === false) return { tools: [], mode: lint.mode ?? "all" };
	if (lint.tools !== undefined)
		return { tools: lint.tools, mode: lint.mode ?? "all" };
	return undefined;
}

/**
 * The `format` choice: the formatter, `null` for `enabled: false`, or
 * undefined for the default path.
 */
export function configuredFormatterOf(
	policy: LanguagePolicy | undefined,
): string | null | undefined {
	const format = policy?.format;
	if (!format) return undefined;
	if (format.enabled === false) return null;
	return format.formatter;
}

/**
 * The autofix choice, before `getAutofixPolicyForFile` maps and validates
 * the names: the policy's own `autofix.tools`, else its `lint.tools` (so
 * choosing oxlint never leaves `eslint --fix` running), `[]` for
 * `autofix.enabled: false`, or undefined for the default path.
 */
export function configuredAutofixOf(
	policy: LanguagePolicy | undefined,
):
	| { readonly from: "autofix" | "lint"; readonly tools: readonly string[] }
	| undefined {
	const autofix = policy?.autofix;
	if (autofix?.enabled === false) return { from: "autofix", tools: [] };
	if (autofix?.tools !== undefined)
		return { from: "autofix", tools: autofix.tools };
	const lint = configuredLintOf(policy);
	if (lint !== undefined) return { from: "lint", tools: lint.tools };
	return undefined;
}
