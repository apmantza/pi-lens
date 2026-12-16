/**
 * The matcher of the `project-root` row of the kernel registry
 * (`tests/support/kernel-registry.ts`, #6086, #6001).
 *
 * Question: where does code outside `clients/tool-cwd.ts` climb from a file
 * to a project root? The seam audit of 2026-12-09 counted ten nearest-marker
 * finders over seven marker lists, and each new one was a new answer to "which
 * directory is this file's project" that the agreement grid
 * (`tests/clients/project-root-agreement-6086.test.ts`) never sees.
 *
 * Every climb reaches the walk kernel `walkUpDirs` or one of the finders
 * built on it, so the rule is a name rule, not a call rule (AGENTS.md shape
 * 69: a call rule lists the spellings it understands and passes the next
 * one). The source is parsed (`@ast-grep/napi`), so a comment is never code
 * and a string counts only by its cooked value. A site is:
 *
 * - any name whose cooked text is a climb name: an identifier (a call, a
 *   reference, a declaration, an import or export specifier), a property
 *   (`ns.walkUpDirs`), a shorthand or destructured key;
 * - any string literal, or template without a substitution, whose cooked
 *   value is a climb name (`ns["walkUpDirs"]`), read as sloppy-mode
 *   JavaScript reads it (`"\walkUpDirs"` is `walkUpDirs`);
 * - a string literal that cannot be cooked at all: it may hold a climb name, so
 *   it counts as a site until it is pinned (fail closed).
 *
 * Every other form is no site, and the registry refuses every site its row
 * does not pin, so an alias, an indirect call and a value reached through a
 * namespace each red at the name they had to spell once.
 *
 * KNOWN MISSED SHAPES (accepted floor):
 * - a climb name built at runtime (`ns["walk" + "UpDirs"]`, a template with a
 *   substitution), or re-exported under another name from a module outside
 *   the scanned tree;
 * - a climb written with no climb name: a hand-rolled `dirname` loop is the
 *   `path-identity` row's `hand-rolled-upward-walk` site, and its named
 *   residuals (a `reduce`, a regex or split climb) are this row's too;
 *
 * The row's second primitive, `marker-list` ({@link scanMarkerListSites}),
 * asks where code outside the owner holds a list of root marker names, the
 * vocabulary a root rule is made of (#6086 slice 2: every subject's rule is a
 * row of `ROOT_RULES`). A site is an array literal with an element that is a
 * string, or a template without a substitution, whose cooked value is a
 * marker name, or that cannot be cooked (fail closed); one site per array.
 * Named misses: a list built at runtime, a list of names no row has held (a
 * new language's manifest; it reds as a `root-climb` once it feeds a climb),
 * and markers passed as separate arguments rather than in an array.
 */

import { Lang, parse } from "@ast-grep/napi";
import { cookedIdentifier, cookedString, lenient } from "./cooked-literal.js";

/** The walk kernel and every nearest-marker finder built on it. */
export const CLIMB_NAMES: ReadonlySet<string> = new Set([
	"walkUpDirs",
	"findNearestContaining",
	"findNearestMarkerRoot",
	"findNearestMarkerRootDetailed",
	"findNearestDirWithMarker",
	"findNearestDirWithAnyBasename",
	"NearestRoot",
	"createRootDetector",
	"PriorityRoot",
	"WorkspacePriorityRoot",
	"findAncestorFile",
	"findAncestorFileAmong",
	"findUp",
	"nearestProjectRoot",
	"findNearestProjectRoot",
	"findRepoRoot",
]);

const NAME_KINDS = [
	"identifier",
	"property_identifier",
	"shorthand_property_identifier",
	"shorthand_property_identifier_pattern",
] as const;

export interface RootClimbSite {
	/** 0-based line. */
	readonly line: number;
	readonly form: string;
}

/** Every climb site in one TypeScript source, in source order. */
export function scanRootClimbSites(source: string): RootClimbSite[] {
	const root = parse(Lang.TypeScript, source).root();
	const sites: RootClimbSite[] = [];
	for (const node of root.findAll({
		rule: { any: NAME_KINDS.map((kind) => ({ kind })) },
	}))
		if (CLIMB_NAMES.has(cookedIdentifier(node.text())))
			sites.push({
				line: node.range().start.line,
				form: `name ${node.kind()}`,
			});
	for (const node of root.findAll({
		rule: { any: [{ kind: "string" }, { kind: "template_string" }] },
	})) {
		if (
			node.kind() === "template_string" &&
			node.children().some((child) => child.kind() === "template_substitution")
		)
			continue;
		const text = node.text();
		// The sloppy-mode reading too: `"\walkUpDirs"` holds `walkUpDirs`.
		const cooked = cookedString(text) ?? cookedString(lenient(text));
		if (cooked === undefined)
			sites.push({
				line: node.range().start.line,
				form: "uncookable string",
			});
		else if (CLIMB_NAMES.has(cooked))
			sites.push({ line: node.range().start.line, form: "string value" });
	}
	return sites.sort((a, b) => a.line - b.line);
}

/**
 * Every array literal in one TypeScript source that holds a name of
 * `markers` (or a string that cannot be cooked), in source order.
 */
export function scanMarkerListSites(
	source: string,
	markers: ReadonlySet<string>,
): RootClimbSite[] {
	const root = parse(Lang.TypeScript, source).root();
	const sites: RootClimbSite[] = [];
	for (const array of root.findAll({ rule: { kind: "array" } })) {
		const holds = array.children().some((element) => {
			const kind = element.kind();
			if (kind !== "string" && kind !== "template_string") return false;
			if (
				kind === "template_string" &&
				element
					.children()
					.some((child) => child.kind() === "template_substitution")
			)
				return false;
			const text = element.text();
			const cooked = cookedString(text) ?? cookedString(lenient(text));
			return cooked === undefined || markers.has(cooked);
		});
		if (holds)
			sites.push({ line: array.range().start.line, form: "marker list" });
	}
	return sites.sort((a, b) => a.line - b.line);
}
