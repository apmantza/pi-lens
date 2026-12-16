/**
 * #6234: the field list of `DiagnosticEvidence`, read from its declaration in
 * clients/lsp/diagnostic-evidence.ts, so the write census and the clear table
 * cover a new field the day it is declared rather than from a copied list.
 */
import { Lang, parse } from "@ast-grep/napi";

export interface EvidenceFields {
	readonly all: ReadonlySet<string>;
	/** Fields whose type is not a Map, Set, WeakMap, WeakSet or array. */
	readonly scalars: ReadonlySet<string>;
}

/** A type annotation that holds a container rather than a scalar. */
const CONTAINER_TYPE = /^(?:Readonly)?(?:Map|Set|WeakMap|WeakSet)\b|\[\]$/;

/** The field names `DiagnosticEvidence` declares, and which are scalars. */
export function evidenceFields(ownerSource: string): EvidenceFields {
	const program = parse(Lang.TypeScript, ownerSource).root();
	const iface = program.find({
		rule: {
			kind: "interface_declaration",
			has: { field: "name", regex: "^DiagnosticEvidence$" },
		},
	});
	const all = new Set<string>();
	const scalars = new Set<string>();
	for (const member of iface?.field("body")?.children() ?? []) {
		if (String(member.kind()) !== "property_signature") continue;
		const name = member.field("name")?.text() ?? "";
		all.add(name);
		const type = (member.field("type")?.text() ?? "")
			.replace(/^:\s*/, "")
			.trim();
		if (!CONTAINER_TYPE.test(type)) scalars.add(name);
	}
	return { all, scalars };
}
