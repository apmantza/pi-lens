/**
 * #6381: no unlocked durable read-modify-write outside the store owner.
 *
 * Enumerates every function in clients/ (outside clients/durable-store.ts)
 * that reads a file and later writes a path in the same function. Built on
 * tests/support/ast-census.ts (parseNodes, walkAst, censusSourceFiles), never
 * a regex list. Admissions are line-anchored; stale admissions fail.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import {
	censusSourceFiles,
	parseNodes,
	walkAst,
} from "../support/ast-census.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const OWNER = "clients/durable-store.ts";

/** Line-anchored admissions: file + exact trimmed line text + true reason. */
const ADMITTED: ReadonlyArray<{
	file: string;
	anchor: string;
	reason: string;
}> = [
	{
		file: "clients/bounded-pid-file-lock.ts",
		anchor: "return createLegacyBoundedLock(lockPath, token);",
		reason:
			"lock acquisition reads an existing owner then creates the lock with an exclusive O_EXCL write; the lock is the ownership primitive, not a durable JSON record",
	},
	{
		file: "clients/lsp/edits.ts",
		anchor: 'await fs.writeFile(diskPath, updated, "utf-8");',
		reason:
			"applies an LSP workspace edit to a user source file, not a shared pi-lens durable record",
	},
	{
		file: "clients/lsp/edits.ts",
		anchor:
			'if (op.options?.overwrite) await fs.writeFile(diskPath, "", "utf-8");',
		reason:
			"deletes a user source file for a create/overwrite LSP workspace edit, not a shared pi-lens durable record",
	},
	{
		file: "clients/lsp/edits.ts",
		anchor: 'else await fs.writeFile(diskPath, "", { flag: "wx" });',
		reason:
			"exclusive-create user source file for an LSP workspace edit, not a shared pi-lens durable record",
	},
];

interface Hit {
	file: string;
	line: number;
	anchor: string;
	why: string;
}

const READ_NAMES = new Set(["readFileSync", "readFile"]);
const WRITE_NAMES = new Set([
	"writeFileSync",
	"writeFile",
	"writeFileAtomic",
	"writeFileAtomicAsync",
]);

function callArgs(call: SgNode): SgNode[] {
	return (call.field("arguments")?.children() ?? []).filter((c) => c.isNamed());
}

function isCall(node: SgNode): boolean {
	return String(node.kind()) === "call_expression";
}

function isFunctionNode(node: SgNode): boolean {
	return [
		"function_declaration",
		"method_definition",
		"arrow_function",
		"function_expression",
	].includes(String(node.kind()));
}

/** Local bindings and imports in one source: names that stand for read/write primitives. */
interface Bindings {
	fsNamespaces: Set<string>;
	promisesNamespaces: Set<string>;
	reads: Set<string>;
	writes: Set<string>;
}

function collectBindings(nodes: SgNode[]): Bindings {
	const b: Bindings = {
		fsNamespaces: new Set(["fs"]),
		promisesNamespaces: new Set(["fsp"]),
		reads: new Set(READ_NAMES),
		writes: new Set(WRITE_NAMES),
	};
	type Info = {
		source: string;
		names: Array<{ local: string; imported: string }>;
		namespace?: string;
		defaultName?: string;
	};
	function handleImport(info: Info): void {
		const isFs = /^(?:node:)?fs$/.test(info.source);
		const isPromises = /^(?:node:)?fs\/promises$/.test(info.source);
		if (!isFs && !isPromises) return;
		if (info.namespace) {
			if (isPromises) b.promisesNamespaces.add(info.namespace);
			else b.fsNamespaces.add(info.namespace);
		}
		if (info.defaultName) b.fsNamespaces.add(info.defaultName);
		for (const { local, imported } of info.names) {
			if (imported === "promises") b.promisesNamespaces.add(local);
			if (READ_NAMES.has(imported)) b.reads.add(local);
			if (WRITE_NAMES.has(imported)) b.writes.add(local);
		}
	}
	for (const node of nodes) {
		if (String(node.kind()) !== "import_statement") continue;
		const sourceNode = node.field("source");
		const source = sourceNode?.text().replace(/^["']|["']$/g, "") ?? "";
		const clause = node
			.children()
			.find((c) => String(c.kind()) === "import_clause");
		if (!clause) continue;
		const info: Info = { source, names: [] };
		for (const part of clause.children()) {
			const kind = String(part.kind());
			if (kind === "identifier") info.defaultName = part.text();
			if (kind === "namespace_import") {
				info.namespace = part
					.text()
					.split(/\s+as\s+/)[1]
					?.trim();
			}
			if (kind === "named_imports") {
				for (const spec of part.children()) {
					if (String(spec.kind()) !== "import_specifier") continue;
					const imported = spec.field("name")?.text() ?? "";
					const local = spec.field("alias")?.text() ?? imported;
					info.names.push({ local, imported });
				}
			}
		}
		handleImport(info);
	}
	// Local aliases: const r = fs.readFileSync; const { writeFile } = fsp;
	for (const node of nodes) {
		if (String(node.kind()) !== "variable_declarator") continue;
		const nameNode = node.field("name");
		const value = node.field("value");
		if (!nameNode || !value) continue;
		const member =
			String(value.kind()) === "member_expression"
				? value.field("property")?.text()
				: undefined;
		const root =
			String(value.kind()) === "member_expression"
				? value.field("object")?.text()
				: undefined;
		if (
			member &&
			((root && (b.fsNamespaces.has(root) || b.promisesNamespaces.has(root))) ||
				b.reads.has(root ?? "") ||
				b.writes.has(root ?? ""))
		) {
			if (String(nameNode.kind()) === "identifier") {
				const local = nameNode.text();
				if (READ_NAMES.has(member) || b.reads.has(member)) b.reads.add(local);
				if (WRITE_NAMES.has(member) || b.writes.has(member))
					b.writes.add(local);
			}
		}
		if (String(nameNode.kind()) === "object_pattern") {
			for (const part of nameNode.children()) {
				if (
					String(part.kind()) !== "shorthand_property_identifier_pattern" &&
					String(part.kind()) !== "pair_pattern"
				)
					continue;
				const imported =
					String(part.kind()) === "shorthand_property_identifier_pattern"
						? part.text()
						: (part.field("key")?.text() ?? "");
				const local =
					String(part.kind()) === "shorthand_property_identifier_pattern"
						? part.text()
						: (part.field("value")?.text() ?? imported);
				if (READ_NAMES.has(imported)) b.reads.add(local);
				if (WRITE_NAMES.has(imported)) b.writes.add(local);
			}
		}
	}
	// Single-wrapper local functions: function load(p) { return fs.readFileSync(p); }
	for (const node of nodes) {
		let name: string | undefined;
		let body: SgNode | undefined;
		const kind = String(node.kind());
		if (kind === "function_declaration") {
			name = node.field("name")?.text();
			body = node.field("body") ?? undefined;
		} else if (kind === "variable_declarator") {
			const value = node.field("value");
			if (
				value &&
				["arrow_function", "function_expression"].includes(String(value.kind()))
			) {
				name = node.field("name")?.text();
				body = value.field("body") ?? undefined;
			}
		}
		if (!name || !body) continue;
		if (!/readFile|writeFile/.test(body.text())) continue;
		let hasRead = false;
		let hasWrite = false;
		walkAst(body, (child) => {
			if (!isCall(child)) return;
			const member = child.field("function");
			const fnName =
				member && String(member.kind()) === "member_expression"
					? member.field("property")?.text()
					: undefined;
			const root =
				member && String(member.kind()) === "member_expression"
					? member.field("object")?.text()
					: undefined;
			if (
				fnName &&
				(READ_NAMES.has(fnName) || b.reads.has(fnName)) &&
				(!root ||
					b.fsNamespaces.has(root) ||
					b.promisesNamespaces.has(root) ||
					b.reads.has(root))
			)
				hasRead = true;
			if (
				fnName &&
				(WRITE_NAMES.has(fnName) || b.writes.has(fnName)) &&
				(!root ||
					b.fsNamespaces.has(root) ||
					b.promisesNamespaces.has(root) ||
					b.writes.has(root))
			)
				hasWrite = true;
		});
		if (hasRead && !hasWrite) b.reads.add(name);
		if (hasWrite && !hasRead) b.writes.add(name);
	}
	return b;
}

function pathExpr(
	call: SgNode,
	bindings: Map<string, string>,
): string | undefined {
	const first = callArgs(call)[0];
	if (!first) return undefined;
	const kind = String(first.kind());
	let text: string | undefined;
	if (kind === "identifier") {
		text = bindings.get(first.text());
		if (text === undefined) return undefined;
	} else if (kind === "string") {
		text = first.text();
	} else {
		text = first.text();
	}
	// Unwrap a simple member call like fs? no: treat complex calls as resolvable text only if stable.
	return text.replace(/\s+/g, " ");
}

function collectLocalPaths(body: SgNode): Map<string, string> {
	const map = new Map<string, string>();
	walkAst(body, (node) => {
		if (String(node.kind()) !== "variable_declarator") return;
		const name = node.field("name");
		const value = node.field("value");
		if (!name || !value || String(name.kind()) !== "identifier") return;
		if (
			[
				"string",
				"template_string",
				"identifier",
				"member_expression",
				"call_expression",
				"binary_expression",
			].includes(String(value.kind()))
		) {
			map.set(name.text(), value.text().replace(/\s+/g, " "));
		}
	});
	return map;
}

export function scanSource(rel: string, source: string): Hit[] {
	const program = parse(Lang.TypeScript, source).root();
	const nodes = parseNodes(source);
	const bindings = collectBindings(nodes);
	const hits: Hit[] = [];
	const visitFunction = (fn: SgNode): void => {
		const body = fn.field("body") ?? fn;
		const localPaths = collectLocalPaths(body);
		const events: Array<{
			kind: "read" | "write";
			line: number;
			pos: number;
			path?: string;
			why: string;
		}> = [];
		const visit = (node: SgNode, nested: boolean): void => {
			if (nested && isFunctionNode(node) && node.id() !== fn.id()) return;
			if (isCall(node)) {
				const callee = node.field("function");
				const kind = String(callee?.kind());
				const name =
					kind === "identifier"
						? callee?.text()
						: kind === "member_expression"
							? callee?.field("property")?.text()
							: undefined;
				const root =
					kind === "member_expression"
						? callee?.field("object")?.text()
						: undefined;
				const isMember = kind === "member_expression";
				const fsRoot =
					root !== undefined &&
					(bindings.fsNamespaces.has(root) ||
						bindings.promisesNamespaces.has(root));
				const read =
					name !== undefined &&
					(bindings.reads.has(name) || READ_NAMES.has(name)) &&
					(!isMember || fsRoot || bindings.reads.has(root ?? ""));
				const write =
					name !== undefined &&
					(bindings.writes.has(name) || WRITE_NAMES.has(name)) &&
					(!isMember || fsRoot || bindings.writes.has(root ?? ""));
				if (read || write) {
					events.push({
						kind: read ? "read" : "write",
						line: node.range().start.line + 1,
						pos: node.range().start.index,
						path: pathExpr(node, localPaths),
						why: `${read ? "read" : "write"} ${name ?? "?"}`,
					});
				}
			}
			for (const child of node.children()) visit(child, true);
		};
		visit(body, false);
		const reads = events.filter((e) => e.kind === "read");
		const writes = events.filter((e) => e.kind === "write");
		for (const read of reads)
			for (const write of writes) {
				if (write.pos <= read.pos) continue;
				const same =
					read.path !== undefined &&
					write.path !== undefined &&
					read.path === write.path;
				const unresolved = read.path === undefined || write.path === undefined;
				if (same || unresolved) {
					const line = write.line;
					const anchor = source.split("\n")[line - 1]?.trim() ?? "";
					if (!hits.some((h) => h.line === line && h.file === rel))
						hits.push({
							file: rel,
							line,
							anchor,
							why: `unlocked read-modify-write at line ${read.line} -> ${line}`,
						});
				}
			}
	};
	const walk = (node: SgNode): void => {
		if (isFunctionNode(node)) visitFunction(node);
		for (const child of node.children()) walk(child);
	};
	walk(program);
	return hits;
}

async function scanTree(): Promise<{ hits: Hit[]; scanned: number }> {
	const files = censusSourceFiles([path.join(root, "clients")], {
		extensions: [".ts"],
		skipTests: true,
	});
	const hits: Hit[] = [];
	for (const file of files) {
		const rel = path.relative(root, file).split(path.sep).join("/");
		if (rel === OWNER) continue;
		hits.push(...scanSource(rel, fs.readFileSync(file, "utf8")));
		// Turn the loop so `@ast-grep/napi` frees this file's trees before the
		// next parse (#4736, #3565): a synchronous walk held every tree at once,
		// 4,501 MB against the 2,048 MB per-worker budget.
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	return { hits, scanned: files.length };
}

describe("durable writer census (#6381)", () => {
	it(
		"every same-function durable read-modify-write is admitted line by line",
		async () => {
			const { hits, scanned } = await scanTree();
			expect(scanned).toBeGreaterThan(300);
			const unmatched = [...ADMITTED];
			const findings: string[] = [];
			for (const hit of hits) {
				const row = unmatched.find(
					(a) => a.file === hit.file && hit.anchor.includes(a.anchor),
				);
				if (row) {
					unmatched.splice(unmatched.indexOf(row), 1);
					continue;
				}
				findings.push(`${hit.file}:${hit.line} ${hit.anchor} (${hit.why})`);
			}
			const stale = ADMITTED.filter((a) => unmatched.includes(a)).map(
				(a) => `${a.file} stale admission ${a.anchor}`,
			);
			expect({ findings, stale }).toEqual({ findings: [], stale: [] });
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses aliased imports, promise APIs, helper indirection and renamed paths",
		() => {
			const cases: Array<[string, string]> = [
				[
					"aliased fs import",
					`import * as nodeFs from "node:fs";\nfunction f(p){ const x = nodeFs.readFileSync(p, "utf8"); nodeFs.writeFileSync(p, x); }`,
				],
				[
					"promise API",
					`import { promises as fsp } from "node:fs";\nasync function f(p){ const x = await fsp.readFile(p, "utf8"); await fsp.writeFile(p, x); }`,
				],
				[
					"helper indirection",
					`import * as fs from "node:fs";\nconst load = (p: string) => fs.readFileSync(p, "utf8");\nfunction f(q){ const x = load(q); fs.writeFileSync(q, x); }`,
				],
				[
					"renamed path variable",
					`import * as fs from "node:fs";\nfunction f(original){ const renamed = original; const x = fs.readFileSync(renamed, "utf8"); fs.writeFileSync(renamed, x); }`,
				],
				[
					"unresolvable path",
					`import * as fs from "node:fs";\nfunction f(readPath, writePath){ const x = fs.readFileSync(readPath, "utf8"); fs.writeFileSync(writePath, x); }`,
				],
			];
			for (const [name, source] of cases) {
				const hits = scanSource(`clients/plant-${name}.ts`, source);
				expect(hits.length, name).toBeGreaterThan(0);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
});
