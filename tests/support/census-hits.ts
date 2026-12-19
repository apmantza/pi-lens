/**
 * One fail-closed census seam for governance tests (slice 0 of the census
 * design, refs #6372).
 *
 * The seam owns candidate discovery: every decoded guarded lexical atom (any
 * named leaf node whose decoded text equals a guarded name, whatever its kind,
 * plus imported/quoted string tokens, decoded string/template literals, and
 * each guarded decoded literal run of an interpolated template) and
 * every declared structural candidate (unknown computed key, computed callee,
 * layout construction, dynamic import) is a hit by default. A consumer supplies
 * domain data and a positive `knownGood` proof; returning `"outside"` from that
 * proof cannot discard a discovered candidate. Only complete local syntax
 * proves known-good, and a line-anchored admission may cover an admittable hit.
 * The seam resolves no bindings, imports, scopes, producers or values, and it
 * keeps blanking, the one walk, cooked-literal decoding, admission meta-guards,
 * the vanished population record, root deduplication and fail-closed verdict
 * validation.
 *
 * It is a consumer of `ast-census.ts` and adds no traversal of its own: every
 * classification reads the one `parseNodes` array and parent index.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { SgNode } from "@ast-grep/napi";
import { parseSync } from "oxc-parser";
import { censusSourceFiles, parseNodes } from "./ast-census.js";
import { cookedIdentifier, cookedString } from "./cooked-literal.js";
import {
	assertNonEmptyScan,
	readWalkedFile,
	relativePosix,
	stripSource,
} from "./sweep-kit.js";

/** A census's per-file scope: owner module, guarded population, or ignored. */
export type CensusRootClass = "owner" | "population" | "outside";

/** What `stripSource` does with string and template literal contents. */
export type CensusStringPolicy = "keep" | "blank";

/** The three answers a census classifier or positive proof may return. */
export type CensusVerdict =
	| "outside"
	| { knownGood: true; why: string }
	| { hit: true; name: string };

/** One line-anchored admission row. */
export interface CensusAdmission {
	/** Repo-relative posix path. */
	file: string;
	/** The engine-stamped hit form (`<computed:...>`, `status`, ...). */
	name: string;
	/** `enclosingDeclaration :: whitespace-collapsed blanked line`. */
	anchor: string;
	/** Sites sharing this anchor; defaults to 1. */
	count?: number;
	/** Why the reach is admitted; at least 40 characters. */
	reason: string;
}

/** One live, unadmitted hit. */
export interface CensusHit {
	file: string;
	line: number;
	name: string;
	anchor: string;
	/** The raw source line, trimmed, for the failure message. */
	text: string;
	/** A test-only env name no admission may cover. */
	unadmittable?: boolean;
}

/** The seam's verdict for a population. */
export interface CensusResult {
	hits: CensusHit[];
	problems: string[];
}

/** A member or subscript access's key decoded at the site, never through a binding. */
export interface CensusProperty {
	name?: string;
	keyNode?: SgNode;
	/** True only for a literal or substitution-free template spelled at the access site. */
	decodedAtSite: boolean;
}

/** The shallow, site-only helpers the seam hands a consumer's positive proof. */
export interface CensusView {
	/** Decoded string literal or substitution-free template spelled at this node. */
	string(node: SgNode): string | undefined;
	/** Decoded property of a member/subscript access spelled with literal text at the site. */
	property(node: SgNode): CensusProperty | undefined;
	/** First named child of a node, from the seam's parent index. */
	firstNamed(node: SgNode): SgNode | undefined;
	/** True when a template string carries a substitution. */
	interpolated(node: SgNode): boolean;
}

/** The domain data and positive local-syntax proof a consumer supplies. */
export interface CensusDomain {
	/** True when a decoded lexical atom belongs to this census's guarded vocabulary. */
	guarded(value: string): boolean;
	/** True for a guarded atom no admission may cover (an env test-only name). */
	forbidden?(value: string): boolean;
	/**
	 * Positive local-syntax proof for a discovered candidate. Only a well-formed
	 * `{ knownGood: true, why }` consumes it; `"outside"` means not proved and
	 * leaves the default hit. A malformed return is an `<unresolved>` hit.
	 */
	knownGood?(node: SgNode, view: CensusView): CensusVerdict;
	/** Unknown computed keys: always hit, hit only in a guarded local expression, or never. */
	computedKeys?: "always" | "guarded" | "never";
	/** A `call_expression.function` that is a subscript expression hits. */
	computedCallee?: boolean;
	/** Interpolated templates and non-numeric `+` expressions hit. */
	construction?: boolean;
	/** Dynamic `import(...)` expressions hit. */
	dynamicImport?: boolean;
}

export interface CensusHitOptions {
	roots: readonly string[];
	extensions?: readonly string[];
	strings?: CensusStringPolicy;
	isGuardedRoot: (rel: string) => CensusRootClass;
	domain: CensusDomain;
	minPopulation?: number;
	admissions?: readonly CensusAdmission[];
	/** Base directory for repo-relative admission paths; defaults to cwd. */
	base?: string;
}

export interface CensusSourceOptions {
	strings?: CensusStringPolicy;
	isGuardedRoot?: (rel: string) => CensusRootClass;
	domain: CensusDomain;
	admissions?: readonly CensusAdmission[];
}

/** The seam's admission reason floor, inherited from continue-on-error-census. */
export const ADMISSION_REASON_FLOOR = 40;

type Scanned = {
	hits: CensusHit[];
	problems: string[];
	normalizedLines: Set<string>;
};

/**
 * Named leaf kinds whose decoded text is never a guarded lexical atom.
 * Comments are outside the lexical population; string and template interiors
 * are decoded once at their parent literal (a whole literal, or each literal
 * run of an interpolated template); regex text is not an identifier occurrence.
 */
const INERT_LEAF_KINDS = new Set([
	"comment",
	"escape_sequence",
	"regex_pattern",
	"regex_flags",
]);

/** Identifier-shaped tokens, including unicode-escaped identifiers. */
const IDENTIFIER_TOKEN =
	/(?:\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4})|[A-Za-z_$])(?:[A-Za-z0-9_$]|\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4}))*/g;

/** Decoded guarded identifier tokens in already comment/string-blanked text. */
function guardedTokens(text: string, domain: CensusDomain): string[] {
	const found = new Set<string>();
	for (const match of text.matchAll(IDENTIFIER_TOKEN)) {
		const decoded = cookedIdentifier(match[0]);
		if (domain.guarded(decoded)) found.add(decoded);
	}
	return [...found];
}

/** Literal runs of a template carrying substitutions, in source order. */
function templateLiteralRuns(
	node: SgNode,
	kids: ReadonlyMap<number, SgNode[]>,
): string[] {
	const runs: string[] = [];
	let raw = "";
	for (const child of kids.get(node.id()) ?? []) {
		if (!child.isNamed()) continue;
		if (child.kind() === "template_substitution") {
			runs.push(raw);
			raw = "";
		} else raw += child.text();
	}
	runs.push(raw);
	return runs;
}

/** Guarded names contained in one decoded literal run of a template. */
function guardedRunNames(value: string, domain: CensusDomain): string[] {
	const found = new Set<string>(guardedTokens(value, domain));
	if (domain.guarded(value)) found.add(value);
	return [...found];
}

function normalizeText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Nearest enclosing named declaration, so same-text lines stay distinct. */
function enclosingDeclarationName(node: SgNode): string {
	let parent = node.parent();
	while (parent) {
		const kind = parent.kind();
		if (
			kind === "function_declaration" ||
			kind === "method_definition" ||
			kind === "class_declaration"
		) {
			const name = parent.field("name" as never) as SgNode | null;
			if (name) return name.text();
		}
		parent = parent.parent();
	}
	return "";
}

function fieldNode(node: SgNode, name: string): SgNode | undefined {
	const value = node.field(name as never) as SgNode | null | undefined;
	return value ?? undefined;
}

function childIndex(nodes: readonly SgNode[]): Map<number, SgNode[]> {
	const kids = new Map<number, SgNode[]>();
	for (const node of nodes) {
		const parent = node.parent();
		if (!parent) continue;
		const list = kids.get(parent.id());
		if (list) list.push(node);
		else kids.set(parent.id(), [node]);
	}
	return kids;
}

function createView(kids: ReadonlyMap<number, SgNode[]>): CensusView {
	const namedKidsOf = (node: SgNode | null | undefined): SgNode[] =>
		node ? (kids.get(node.id()) ?? []).filter((item) => item.isNamed()) : [];
	const interpolated = (node: SgNode): boolean =>
		node.kind() === "template_string" &&
		namedKidsOf(node).some((part) => part.kind() === "template_substitution");
	const siteString = (node: SgNode): string | undefined => {
		const kind = node.kind();
		if (kind !== "string" && kind !== "template_string") return undefined;
		if (kind === "template_string" && interpolated(node)) return undefined;
		return cookedString(node.text());
	};
	const propertyOf = (node: SgNode): CensusProperty | undefined => {
		const kind = node.kind();
		if (kind === "member_expression") {
			const propertyNode = fieldNode(node, "property");
			return {
				name: propertyNode ? cookedIdentifier(propertyNode.text()) : undefined,
				keyNode: propertyNode,
				decodedAtSite: propertyNode?.kind() === "property_identifier",
			};
		}
		if (kind !== "subscript_expression") return undefined;
		const indexNode = fieldNode(node, "index");
		const atSite = indexNode ? siteString(indexNode) : undefined;
		return {
			name: atSite,
			keyNode: indexNode,
			decodedAtSite: atSite !== undefined,
		};
	};
	return {
		string: siteString,
		property: propertyOf,
		firstNamed: (node) => namedKidsOf(node)[0],
		interpolated,
	};
}

/**
 * Normalized lines that carry code outside comments and strings. Anchors use
 * the chosen string policy, but a comment or a string line (inside a
 * multi-line template included) can never satisfy one.
 */
function anchorLines(source: string, strings: CensusStringPolicy): Set<string> {
	const anchorSource = stripSource(source, { strings });
	const codeSource =
		strings === "blank"
			? anchorSource
			: stripSource(source, { strings: "blank" });
	const anchorLines = anchorSource.split("\n");
	const codeLines = codeSource.split("\n");
	const lines = new Set<string>();
	for (let index = 0; index < anchorLines.length; index++) {
		if (!normalizeText(codeLines[index] ?? "")) continue;
		const line = normalizeText(anchorLines[index] ?? "");
		if (line) lines.add(line);
	}
	return lines;
}

/** Fail closed: every return that is not a well-formed verdict is a hit. */
function classifyVerdict(
	verdict: CensusVerdict | unknown,
): { kind: "outside" } | { kind: "hit"; name: string } {
	if (verdict === "outside") return { kind: "outside" };
	if (verdict && typeof verdict === "object" && !Array.isArray(verdict)) {
		const candidate = verdict as Record<string, unknown>;
		const knownGoodKeys = Object.keys(candidate).every(
			(key) => key === "knownGood" || key === "why",
		);
		if (
			candidate.knownGood === true &&
			knownGoodKeys &&
			typeof candidate.why === "string" &&
			candidate.why.trim().length > 0
		)
			return { kind: "outside" };
		const hitKeys = Object.keys(candidate).every(
			(key) => key === "hit" || key === "name",
		);
		if (
			candidate.hit === true &&
			hitKeys &&
			typeof candidate.name === "string" &&
			candidate.name.length > 0
		)
			return { kind: "hit", name: candidate.name };
	}
	return { kind: "hit", name: "<unresolved>" };
}

function isQuotedString(node: SgNode): boolean {
	const raw = node.text();
	return (
		raw.length > 1 && (raw[0] === '"' || raw[0] === "'") && raw.endsWith(raw[0])
	);
}

type Atom = { skip: true } | { unresolved: true } | { value: string };

function decodeAtom(node: SgNode, view: CensusView): Atom {
	const kind = node.kind();
	if (kind === "string") {
		if (!isQuotedString(node)) return { skip: true };
		const value = cookedString(node.text());
		return value === undefined ? { unresolved: true } : { value };
	}
	if (kind === "template_string") {
		if (view.interpolated(node)) return { skip: true };
		const value = cookedString(node.text());
		return value === undefined ? { unresolved: true } : { value };
	}
	if (kind === "string_fragment") {
		// Decoded by the owning template literal: the whole literal, or each
		// literal run of an interpolated template, so an escape sequence split
		// across sibling nodes (`\u0070` + `rocess`) decodes as one atom.
		return { skip: true };
	}
	if (!node.isNamedLeaf() || INERT_LEAF_KINDS.has(String(kind)))
		return { skip: true };
	const raw = node.text();
	const value = cookedIdentifier(raw);
	if (raw.includes("\\") && value.includes("\\")) return { unresolved: true };
	return { value };
}

function computedLiteral(node: SgNode, view: CensusView): boolean {
	const child = view.firstNamed(node);
	return child !== undefined && view.string(child) !== undefined;
}

const LOCAL_EXPRESSION_BOUNDARIES = new Set([
	"program",
	"statement_block",
	"variable_declarator",
	"expression_statement",
	"return_statement",
	"assignment_expression",
	"call_expression",
]);

function localExpressionRoot(node: SgNode): SgNode {
	let current: SgNode = node;
	while (current.parent()) {
		const parentKind = current.parent()!.kind();
		if (LOCAL_EXPRESSION_BOUNDARIES.has(String(parentKind))) break;
		current = current.parent()!;
	}
	return current;
}

function scanSource(
	source: string,
	file: string,
	strings: CensusStringPolicy,
	domain: CensusDomain,
): Scanned {
	const blanked = stripSource(source, { strings });
	const originalLines = source.split("\n");
	const blankedLines = blanked.split("\n");
	const normalizedLines = anchorLines(source, strings);
	const nodes = parseNodes(source);
	const kids = childIndex(nodes);
	const view = createView(kids);
	const hits: CensusHit[] = [];
	const problems: string[] = [];
	let syntaxValid = false;
	try {
		syntaxValid = parseSync(file, source).errors.length === 0;
	} catch {
		syntaxValid = false;
	}
	const errorRanges = syntaxValid
		? nodes
				.filter((node) => node.kind() === "ERROR")
				.map((node) => node.range())
		: [];
	const insideError = (node: SgNode): boolean => {
		if (errorRanges.length === 0) return false;
		const range = node.range();
		return errorRanges.some(
			(region) =>
				range.start.index >= region.start.index &&
				range.end.index <= region.end.index,
		);
	};
	if (!syntaxValid) problems.push(`parse error in ${file}`);
	const pushHit = (node: SgNode, name: string, unadmittable = false): void => {
		const lineIndex = node.range().start.line;
		const line = lineIndex + 1;
		const normalizedLine = normalizeText(blankedLines[lineIndex] ?? "");
		const owner = enclosingDeclarationName(node);
		const anchor = owner ? `${owner} :: ${normalizedLine}` : normalizedLine;
		hits.push({
			file,
			line,
			name,
			anchor,
			text: (originalLines[lineIndex] ?? "").trim(),
			...(unadmittable ? { unadmittable: true } : {}),
		});
	};
	const atomById = new Map<number, Atom>();
	const guardedAtomNodes: SgNode[] = [];
	for (const node of nodes) {
		if (node.kind() === "comment") continue;
		if (syntaxValid && insideError(node)) continue;
		const atom = decodeAtom(node, view);
		atomById.set(node.id(), atom);
		if ("unresolved" in atom || ("value" in atom && domain.guarded(atom.value)))
			guardedAtomNodes.push(node);
		if (node.kind() === "template_string" && view.interpolated(node)) {
			for (const raw of templateLiteralRuns(node, kids)) {
				const value = cookedString(`\`${raw}\``);
				if (value === undefined) {
					pushHit(node, "<unresolved>");
					guardedAtomNodes.push(node);
					continue;
				}
				const names = guardedRunNames(value, domain);
				for (const name of names) pushHit(node, name);
				if (names.length > 0) guardedAtomNodes.push(node);
			}
		}
	}
	if (syntaxValid) {
		for (const node of nodes) {
			const kind = node.kind();
			const zeroWidthLeaf =
				kind !== "program" &&
				node.isLeaf() &&
				node.range().start.index === node.range().end.index;
			if (kind !== "ERROR" && !zeroWidthLeaf) continue;
			const raw = node.text();
			if (raw.length === 0) continue;
			const blanked = stripSource(raw, { strings: "blank" });
			const names = guardedTokens(blanked, domain);
			for (const name of names) pushHit(node, name);
			if (names.length > 0) guardedAtomNodes.push(node);
		}
	}
	const guardedLocal = (rootNode: SgNode): boolean => {
		const rootRange = rootNode.range();
		return guardedAtomNodes.some((node) => {
			const range = node.range();
			return (
				range.start.index >= rootRange.start.index &&
				range.end.index <= rootRange.end.index
			);
		});
	};
	const computedKeys = domain.computedKeys ?? "never";
	for (const node of nodes) {
		const kind = node.kind();
		if (kind === "comment") continue;
		if (syntaxValid && insideError(node)) continue;
		const atom = atomById.get(node.id()) ?? { skip: true };
		if ("unresolved" in atom) {
			pushHit(node, "<unresolved>");
		} else if ("value" in atom && domain.guarded(atom.value)) {
			const forbidden = domain.forbidden?.(atom.value) ?? false;
			if (forbidden) {
				pushHit(node, atom.value, true);
			} else {
				const proof = domain.knownGood?.(node, view);
				const verdict = classifyVerdict(proof);
				if (verdict.kind === "hit") pushHit(node, verdict.name);
				else if (proof === "outside") pushHit(node, atom.value);
			}
		}
		if (
			kind === "subscript_expression" &&
			computedKeys !== "never" &&
			view.property(node)?.decodedAtSite === false
		) {
			const index = fieldNode(node, "index");
			const allowed = computedKeys === "always" || guardedLocal(node);
			if (allowed)
				pushHit(node, `<computed:${normalizeText(index?.text() ?? "")}>`);
		}
		if (
			kind === "computed_property_name" &&
			computedKeys !== "never" &&
			!computedLiteral(node, view)
		) {
			const key = view.firstNamed(node);
			const allowed =
				computedKeys === "always" || guardedLocal(localExpressionRoot(node));
			if (allowed)
				pushHit(node, `<computed:${normalizeText(key?.text() ?? "")}>`);
		}
		const callee =
			kind === "call_expression" ? fieldNode(node, "function") : undefined;
		if (
			callee?.kind() === "subscript_expression" &&
			domain.computedCallee === true
		)
			pushHit(node, "<computed-callee>");
		if (callee?.kind() === "import" && domain.dynamicImport === true)
			pushHit(node, "<dynamic-import>");
		if (domain.construction === true) {
			if (kind === "template_string" && view.interpolated(node))
				pushHit(node, "<construction>");
			if (kind === "binary_expression") {
				const operator = fieldNode(node, "operator")?.text();
				const left = fieldNode(node, "left");
				const right = fieldNode(node, "right");
				const numeric = left?.kind() === "number" && right?.kind() === "number";
				if (operator === "+" && !numeric) pushHit(node, "<construction>");
			}
		}
	}
	return { hits, problems, normalizedLines };
}

function describeKey(row: CensusAdmission): string {
	return `${row.file} :: ${row.name} :: ${row.anchor}`;
}

/** True when the anchor's whole text or its `owner :: ` line suffix is a code line. */
function anchorMatches(anchor: string, lines: ReadonlySet<string>): boolean {
	if (lines.has(normalizeText(anchor))) return true;
	const separator = anchor.indexOf(" :: ");
	if (separator < 0) return false;
	return lines.has(normalizeText(anchor.slice(separator + 4)));
}

function auditAdmissions(
	liveHits: readonly CensusHit[],
	rows: readonly CensusAdmission[],
	fileLines: ReadonlyMap<string, Set<string>>,
	base: string,
	strings: CensusStringPolicy,
): { hits: CensusHit[]; problems: string[] } {
	const problems: string[] = [];
	const rowByKey = new Map<string, CensusAdmission>();
	const uniqueRows: CensusAdmission[] = [];
	for (const row of rows) {
		const key = `${row.file}\u0000${row.name}\u0000${row.anchor}`;
		if (rowByKey.has(key)) {
			problems.push(`duplicate admission: ${describeKey(row)}`);
			continue;
		}
		rowByKey.set(key, row);
		uniqueRows.push(row);
		if (row.reason.trim().length < ADMISSION_REASON_FLOOR)
			problems.push(
				`short admission reason (${row.reason.trim().length} < ${ADMISSION_REASON_FLOOR}): ${describeKey(row)}`,
			);
		const count = row.count ?? 1;
		if (!Number.isInteger(count) || count < 1)
			problems.push(
				`invalid admission count ${String(row.count)}: ${describeKey(row)}`,
			);
	}

	const linesFor = (file: string): Set<string> => {
		const known = fileLines.get(file);
		if (known) return known;
		const source = readWalkedFile(path.join(base, file));
		if (source === undefined) return new Set();
		return anchorLines(source, strings);
	};

	const drifted = new Set<string>();
	for (const row of uniqueRows) {
		const key = `${row.file}\u0000${row.name}\u0000${row.anchor}`;
		if (!anchorMatches(row.anchor, linesFor(row.file))) {
			problems.push(`anchor drift: ${describeKey(row)}`);
			drifted.add(key);
		}
	}

	const liveByKey = new Map<string, CensusHit[]>();
	for (const hit of liveHits) {
		const key = `${hit.file}\u0000${hit.name}\u0000${hit.anchor}`;
		const group = liveByKey.get(key);
		if (group) group.push(hit);
		else liveByKey.set(key, [hit]);
	}

	const hits: CensusHit[] = [];
	const matchedRows = new Set<string>();
	for (const [key, group] of liveByKey) {
		const row = rowByKey.get(key);
		if (!row) {
			hits.push(...group);
			continue;
		}
		matchedRows.add(key);
		if (group.some((hit) => hit.unadmittable)) {
			problems.push(`cannot admit test-only name: ${describeKey(row)}`);
			hits.push(...group);
			continue;
		}
		const count = row.count ?? 1;
		if (group.length > 1 && group.length !== count)
			problems.push(
				`ambiguous admission: ${describeKey(row)} (${group.length} live hits, row admits ${count})`,
			);
		if (group.length > count) hits.push(...group.slice(count));
		if (group.length < count)
			problems.push(
				`stale admission: ${describeKey(row)} (row admits ${count}, ${group.length} live)`,
			);
	}

	for (const row of uniqueRows) {
		const key = `${row.file}\u0000${row.name}\u0000${row.anchor}`;
		if (matchedRows.has(key) || drifted.has(key)) continue;
		if (!liveByKey.has(key))
			problems.push(`stale admission: ${describeKey(row)}`);
	}

	return { hits, problems };
}

/** Run the seam over one source text through the same classifier as `censusHits`. */
export function censusHitsSource(
	source: string,
	file: string,
	options: CensusSourceOptions,
): CensusResult {
	const strings = options.strings ?? "blank";
	const rootClass = options.isGuardedRoot?.(file) ?? "population";
	if (rootClass !== "population") return { hits: [], problems: [] };
	const scanned = scanSource(source, file, strings, options.domain);
	const fileLines = new Map<string, Set<string>>([
		[file, scanned.normalizedLines],
	]);
	const audited = auditAdmissions(
		scanned.hits,
		options.admissions ?? [],
		fileLines,
		process.cwd(),
		strings,
	);
	return {
		hits: audited.hits,
		problems: [...scanned.problems, ...audited.problems],
	};
}

/** Run the seam over a rooted population. */
export function censusHits(options: CensusHitOptions): CensusResult {
	const strings = options.strings ?? "blank";
	const base = options.base ?? process.cwd();
	const extensions = options.extensions ?? [".ts"];
	const problems: string[] = [];
	const live: CensusHit[] = [];
	const fileLines = new Map<string, Set<string>>();
	let scannedFiles = 0;
	for (const root of options.roots)
		if (!fs.existsSync(root)) problems.push(`missing census root: ${root}`);
	const files = censusSourceFiles(options.roots, { extensions });
	const seen = new Set<string>();
	for (const absolute of files) {
		// Overlapping roots list one file twice; scan and count it once.
		const identity = path.resolve(absolute);
		if (seen.has(identity)) continue;
		seen.add(identity);
		const rel = relativePosix(base, absolute);
		const rootClass = options.isGuardedRoot(rel);
		if (rootClass !== "population") continue;
		const source = readWalkedFile(absolute);
		if (source === undefined) {
			problems.push(`vanished population member: ${rel}`);
			continue;
		}
		const scanned = scanSource(source, rel, strings, options.domain);
		scannedFiles += 1;
		live.push(...scanned.hits);
		problems.push(...scanned.problems);
		fileLines.set(rel, scanned.normalizedLines);
	}
	if (options.minPopulation !== undefined)
		assertNonEmptyScan("censusHits", scannedFiles, options.minPopulation);
	const audited = auditAdmissions(
		live,
		options.admissions ?? [],
		fileLines,
		base,
		strings,
	);
	return { hits: audited.hits, problems: [...problems, ...audited.problems] };
}
