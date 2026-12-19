/**
 * One fail-closed census seam for governance tests (slice 0 of the census
 * design, refs #6372).
 *
 * Known-good is ONLY a direct literal form a consumer names (for example a
 * decoded `process.env.NAME` read, or a call to an owner function through its
 * canonical import binding). The seam resolves no bindings, folds no
 * expressions, projects no destructuring, and walks no member chain: every
 * other form that touches a guarded root is a hit unless a line-anchored
 * admission row covers it. The seam keeps blanking, the one walk, escape
 * decoding through `cooked-literal.ts`, the guarded-root detector, admission
 * meta-guards, the vanished population record, and fail-closed verdict
 * validation.
 *
 * It is a consumer of `ast-census.ts` and adds no traversal of its own: every
 * classification reads the one `parseNodes` array and `field()` reads.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { SgNode } from "@ast-grep/napi";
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

/** The three answers a census's `knownGood` classifier may return. */
export type CensusVerdict =
	| "outside"
	| { knownGood: true; why: string }
	| { hit: true; name: string };

/** One line-anchored admission row. */
export interface CensusAdmission {
	/** Repo-relative posix path. */
	file: string;
	/** The engine-stamped hit form (`<escape:...>`, `status-branch`, ...). */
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
}

/** The seam's verdict for a population. */
export interface CensusResult {
	hits: CensusHit[];
	problems: string[];
}

/** A member or subscript access's key decoded at the site, never through a binding. */
export interface CensusProperty {
	name?: string;
	computed: boolean;
	keyNode?: SgNode;
	/** True only for a literal or substitution-free template spelled at the access site. */
	decodedAtSite: boolean;
}

/**
 * The shallow, site-only helpers the seam hands a consumer's classifier.
 * Nothing here follows a binding, a chain, a call result, or a fold.
 */
export interface CensusView {
	/** Decoded string literal or substitution-free template spelled at this node. */
	string(node: SgNode): string | undefined;
	/** Decoded property of a member/subscript access spelled with literal text at the site. */
	property(node: SgNode): CensusProperty | undefined;
	/** Argument nodes of a `call_expression`. */
	arguments(node: SgNode): readonly SgNode[];
	/** Callee node of a `call_expression`. */
	callee(node: SgNode): SgNode | undefined;
	/**
	 * True when `node` is an identifier bound by a direct `import` declaration
	 * from `specifier` to `imported`, with no other local declaration of the
	 * name in the file. The canonical import binding is the only known-good
	 * owner-call form.
	 */
	importsDirectly(
		node: SgNode | undefined,
		imported: string,
		specifier: string,
	): boolean;
}

export interface CensusHitOptions {
	roots: readonly string[];
	extensions?: readonly string[];
	strings?: CensusStringPolicy;
	isGuardedRoot: (rel: string) => CensusRootClass;
	knownGood: (node: SgNode, view: CensusView) => CensusVerdict;
	minPopulation?: number;
	admissions?: readonly CensusAdmission[];
	/** Base directory for repo-relative admission paths; defaults to cwd. */
	base?: string;
}

export interface CensusSourceOptions {
	strings?: CensusStringPolicy;
	isGuardedRoot?: (rel: string) => CensusRootClass;
	knownGood: (node: SgNode, view: CensusView) => CensusVerdict;
	admissions?: readonly CensusAdmission[];
}

/** The seam's admission reason floor, inherited from continue-on-error-census. */
export const ADMISSION_REASON_FLOOR = 40;

type Scanned = {
	hits: CensusHit[];
	normalizedLines: Set<string>;
};

type ImportBinding = {
	local: string;
	imported: string;
	specifier: string;
};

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

function createView(nodes: readonly SgNode[]): CensusView {
	const kids = new Map<number, SgNode[]>();
	const imports = new Map<string, ImportBinding>();
	const shadowing = new Set<string>();
	for (const node of nodes) {
		const parent = node.parent();
		if (parent) {
			const list = kids.get(parent.id());
			if (list) list.push(node);
			else kids.set(parent.id(), [node]);
		}
	}
	const namedKidsOf = (node: SgNode | null | undefined): SgNode[] =>
		node ? (kids.get(node.id()) ?? []).filter((item) => item.isNamed()) : [];

	const siteString = (node: SgNode): string | undefined => {
		const kind = node.kind();
		if (kind === "string") return cookedString(node.text());
		if (kind === "template_string") {
			if (
				namedKidsOf(node).some(
					(part) => part.kind() === "template_substitution",
				)
			)
				return undefined;
			return cookedString(node.text());
		}
		return undefined;
	};

	for (const node of nodes) {
		const kind = node.kind();
		if (kind === "import_statement") {
			const sourceNode = fieldNode(node, "source");
			const specifier = sourceNode
				? cookedString(sourceNode.text())
				: undefined;
			if (specifier === undefined) continue;
			for (const decl of namedKidsOf(node)) {
				if (decl.kind() !== "import_clause") continue;
				for (const clausePart of namedKidsOf(decl)) {
					if (clausePart.kind() === "identifier") {
						imports.set(cookedIdentifier(clausePart.text()), {
							local: cookedIdentifier(clausePart.text()),
							imported: "default",
							specifier,
						});
					} else if (clausePart.kind() === "named_imports") {
						for (const spec of namedKidsOf(clausePart)) {
							if (spec.kind() !== "import_specifier") continue;
							const importedNode = fieldNode(spec, "name");
							const aliasNode = fieldNode(spec, "alias");
							const imported = importedNode
								? cookedIdentifier(importedNode.text())
								: undefined;
							const local = aliasNode ?? importedNode;
							if (!imported || !local) continue;
							const localName = cookedIdentifier(local.text());
							imports.set(localName, {
								local: localName,
								imported,
								specifier,
							});
						}
					} else if (clausePart.kind() === "namespace_import") {
						const local = namedKidsOf(clausePart).find(
							(item) => item.kind() === "identifier",
						);
						if (!local) continue;
						const localName = cookedIdentifier(local.text());
						imports.set(localName, {
							local: localName,
							imported: "*",
							specifier,
						});
					}
				}
			}
			continue;
		}
		if (kind === "variable_declarator") {
			const nameNode = fieldNode(node, "name");
			if (nameNode?.kind() === "identifier")
				shadowing.add(cookedIdentifier(nameNode.text()));
			continue;
		}
		if (kind === "function_declaration" || kind === "class_declaration") {
			const nameNode = fieldNode(node, "name");
			if (nameNode) shadowing.add(cookedIdentifier(nameNode.text()));
			continue;
		}
		if (kind === "required_parameter" || kind === "optional_parameter") {
			const pattern = fieldNode(node, "pattern");
			if (pattern?.kind() === "identifier")
				shadowing.add(cookedIdentifier(pattern.text()));
		}
	}

	const propertyOf = (node: SgNode): CensusProperty | undefined => {
		const kind = node.kind();
		if (kind === "member_expression") {
			const propertyNode = fieldNode(node, "property");
			const name = propertyNode
				? cookedIdentifier(propertyNode.text())
				: undefined;
			return {
				name,
				computed: false,
				keyNode: propertyNode,
				decodedAtSite: propertyNode?.kind() === "property_identifier",
			};
		}
		if (kind === "subscript_expression") {
			const indexNode = fieldNode(node, "index");
			if (!indexNode) return { computed: true, decodedAtSite: false };
			const atSite = siteString(indexNode);
			if (atSite !== undefined)
				return {
					name: atSite,
					computed: true,
					keyNode: indexNode,
					decodedAtSite: true,
				};
			return {
				name: undefined,
				computed: true,
				keyNode: indexNode,
				decodedAtSite: false,
			};
		}
		return undefined;
	};

	return {
		string: siteString,
		property: propertyOf,
		arguments: (node) => {
			if (node.kind() !== "call_expression") return [];
			return namedKidsOf(fieldNode(node, "arguments"));
		},
		callee: (node) =>
			node.kind() === "call_expression"
				? fieldNode(node, "function")
				: undefined,
		importsDirectly: (node, imported, specifier) => {
			if (!node || node.kind() !== "identifier") return false;
			const local = cookedIdentifier(node.text());
			const binding = imports.get(local);
			return (
				binding !== undefined &&
				!shadowing.has(local) &&
				binding.imported === imported &&
				binding.specifier === specifier
			);
		},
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

function scanSource(
	source: string,
	file: string,
	strings: CensusStringPolicy,
	knownGood: (node: SgNode, view: CensusView) => CensusVerdict,
): Scanned {
	const blanked = stripSource(source, { strings });
	const originalLines = source.split("\n");
	const blankedLines = blanked.split("\n");
	const normalizedLines = anchorLines(source, strings);
	const nodes = parseNodes(source);
	const view = createView(nodes);
	const hits: CensusHit[] = [];
	for (const node of nodes) {
		const classification = classifyVerdict(knownGood(node, view));
		if (classification.kind === "outside") continue;
		const lineIndex = node.range().start.line;
		const line = lineIndex + 1;
		const normalizedLine = normalizeText(blankedLines[lineIndex] ?? "");
		const owner = enclosingDeclarationName(node);
		const anchor = owner ? `${owner} :: ${normalizedLine}` : normalizedLine;
		hits.push({
			file,
			line,
			name: classification.name,
			anchor,
			text: (originalLines[lineIndex] ?? "").trim(),
		});
	}
	return { hits, normalizedLines };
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
	const scanned = scanSource(source, file, strings, options.knownGood);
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
	return { hits: audited.hits, problems: audited.problems };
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
		const scanned = scanSource(source, rel, strings, options.knownGood);
		scannedFiles += 1;
		live.push(...scanned.hits);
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
