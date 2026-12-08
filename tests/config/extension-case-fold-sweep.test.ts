/**
 * Shape: a source file's extension compared case-sensitively.
 *
 * The registry seam reads an extension case-folded (`A.TS` is TypeScript), so
 * every lookup that keys a table, a regex or a grammar on `path.extname(file)`
 * must fold it too, or `A.PY` answers differently from `a.py` (measured on
 * master 5fef67182: the project scan, `lsp_diagnostics`' directory walk and the
 * test-runner pairing read `UP.PY` as a file with no language; see
 * `tests/clients/extension-case-fold.test.ts`).
 *
 * The detector admits known-good forms and refuses every other spelling:
 *
 *   - `extname(...)` (any receiver) followed by `.toLowerCase()` or
 *     `.toLocaleLowerCase()`: folded, admitted.
 *   - a plain `extname` import specifier: not a use, admitted.
 *   - a raw `extname(...)` call: admitted only as an EXEMPT row (the file and
 *     the call's own line), with the reason the unfolded extension is
 *     harmless there (a stem strip, a display label, a presence test).
 *   - every other occurrence of the word `extname` (an alias import, a
 *     destructure, a bare reference, `.bind`) and every string that is
 *     exactly `"extname"` (a computed member, `Reflect.get`) is an
 *     unclassified spelling and reds, never a skip.
 *
 * Scope, stated so no reader takes it for more: this reads the `extname`
 * spelling only. An extension-anchored regex literal (`/\.(py|go)$/`) or an
 * `endsWith(".py")` reaches the same defect through another spelling; those
 * are enforced for the registered fact rules, providers and policy lookups by
 * the case-fold cell of `tests/config/language-alias-constancy.test.ts`, which
 * asks the live code, and are not scanned for the walkers outside the
 * registry.
 *
 * Comments are blanked, so a comment quoting a call neither counts nor
 * excuses one.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	assertNonEmptyScan,
	listSourceFiles,
	matchingCloseIndex,
	readWalkedFile,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

type Occurrence =
	| { kind: "folded"; line: number }
	| { kind: "raw"; line: number }
	| { kind: "unclassified"; line: number; why: string };

/** Classify every spelling of `extname` in one source text. */
function classifyExtname(source: string): Occurrence[] {
	const code = stripSource(source, { strings: "blank" });
	const kept = stripSource(source, { strings: "keep" });
	const lineOf = (index: number): number =>
		source.slice(0, index).split("\n").length;
	const found: Occurrence[] = [];

	// A plain `import { extname } from ...` specifier is not a use; an aliased
	// one is a spelling the call scan below cannot follow.
	const admitted: Array<[number, number]> = [];
	for (const match of code.matchAll(/\bimport\s*(?:type\s+)?\{([^}]*)\}/g)) {
		const start = match.index ?? 0;
		const end = start + match[0].length;
		for (const specifier of match[1].split(",")) {
			const text = specifier.trim();
			if (!/\bextname\b/.test(text)) continue;
			if (text === "extname") admitted.push([start, end]);
			else
				found.push({
					kind: "unclassified",
					line: lineOf(start),
					why: `import specifier "${text}" renames or re-binds extname`,
				});
		}
	}

	for (const match of code.matchAll(/\bextname\b/g)) {
		const index = match.index ?? 0;
		if (admitted.some(([from, to]) => index >= from && index < to)) continue;
		if (
			found.some(
				(f) => f.kind === "unclassified" && f.line === lineOf(index),
			) &&
			/\bimport\b/.test(source.split("\n")[lineOf(index) - 1] ?? "")
		) {
			continue;
		}
		let open = index + match[0].length;
		while (/\s/.test(code[open] ?? "")) open++;
		if (code[open] !== "(") {
			found.push({
				kind: "unclassified",
				line: lineOf(index),
				why: "extname is not called here (alias, destructure, bare reference or bind)",
			});
			continue;
		}
		const close = matchingCloseIndex(code, open, "(", ")");
		const after = code.slice(close + 1);
		found.push(
			/^\s*\.\s*(?:toLowerCase|toLocaleLowerCase)\s*\(\s*\)/.test(after)
				? { kind: "folded", line: lineOf(index) }
				: { kind: "raw", line: lineOf(index) },
		);
	}

	// A string that is exactly "extname" reaches the member by name
	// (`path["extname"](f)`, `Reflect.get(path, "extname")`): blanked strings
	// hide it from the call scan, so it is read from the strings-kept view.
	for (const match of kept.matchAll(/(["'`])extname\1/g)) {
		found.push({
			kind: "unclassified",
			line: lineOf(match.index ?? 0),
			why: 'the string "extname" names the member without calling it',
		});
	}
	return found;
}

/**
 * Raw (unfolded) calls that are harmless, keyed `<file>::<the call's line>`.
 * Each reason says why the unfolded extension cannot split `A.PY` from `a.py`.
 */
const EXEMPT: Readonly<Record<string, string>> = {
	"clients/dependency-checker.ts::path.extname(e).slice(1),":
		"the pre-check must agree with madge's own `--extensions` list (`MADGE_EXTENSIONS`, lowercase); admitting `INDEX.TS` would spend an availability probe on a run madge cannot answer (not probed against a real madge in the 2026-12-01 run)",
	"clients/formatters.ts::hasExplicitFormatterConfig(tool, cwd, path.extname(filePath))":
		"the extension reaches only `EXPLICIT_FORMATTER_CONFIG_CHECKS`, whose one extension-sensitive check is oxfmt's `.svelte`, and `tool` here is biome, prettier, ruff or shfmt",
	'clients/language-key.ts::if (extname(filePath) !== "") return undefined;':
		"tests only whether an extension exists, which case cannot change: the shebang fallback reads only an extensionless file",
	"clients/log-cleanup.ts::const ext = path.extname(logFile);":
		"a log file pi-lens wrote under its own lowercase name, spliced back into its rotated backup name; not a user source file",
	"clients/pipeline.ts::: path.extname(filePath) || path.basename(filePath);":
		"a display label for a file with no registry kind",
	"clients/review-graph/tsconfig-paths.ts::return path.extname(resolved) ? path.dirname(resolved) : resolved;":
		"tests only whether an extension exists, which case cannot change",
	"clients/source-filter.ts::const ext = path.extname(filePath);":
		"a stem strip: `path.basename(file, ext)` removes only the exact spelling it is handed",
	"clients/spawn-timeout-cooldown.ts::const ext = path.extname(command);":
		"a telemetry label for how a command is launched, never a lookup key",
	"clients/test-runner-client.ts::const ext = path.extname(sourceFilePath);":
		"the raw spelling feeds `path.basename(file, ext)`, a stem strip; the pairing-table lookup folds it (`p.ext === ext.toLowerCase()`), pinned by tests/clients/extension-case-fold.test.ts",
	"clients/tool-policy.ts::return getFormatterPolicyForExtension(path.extname(filePath));":
		"the callee folds its argument (`FORMATTER_POLICY_BY_EXTENSION.get(ext.toLowerCase())`)",
	"clients/widget-state.ts::const ext = path.extname(name);":
		"width truncation of a file name for display, never a lookup key",
};

/** Exemption rows no live raw call matches. */
function staleRows(
	rows: Readonly<Record<string, string>>,
	live: ReadonlySet<string>,
): string[] {
	return Object.keys(rows).filter((key) => !live.has(key));
}

describe("a source file's extension is read case-folded (extname sweep)", () => {
	it(
		"folds every extname call or carries an exemption, and reads no other spelling",
		() => {
			const files = [
				...listSourceFiles(path.join(root, "clients")),
				...listSourceFiles(path.join(root, "tools")),
				...listSourceFiles(path.join(root, "mcp")),
				path.join(root, "index.ts"),
			];
			assertNonEmptyScan("extname sweep: production files", files.length, 380);

			const unexplained: string[] = [];
			const rawKeys = new Set<string>();
			let folded = 0;
			for (const file of files) {
				const source = readWalkedFile(file);
				if (source === undefined) continue;
				const rel = relativePosix(root, file);
				const lines = source.split("\n");
				for (const occurrence of classifyExtname(source)) {
					const text = (lines[occurrence.line - 1] ?? "").trim();
					if (occurrence.kind === "folded") folded++;
					else if (occurrence.kind === "unclassified")
						unexplained.push(`${rel}:${occurrence.line} ${occurrence.why}`);
					else {
						rawKeys.add(`${rel}::${text}`);
						if (EXEMPT[`${rel}::${text}`] === undefined)
							unexplained.push(
								`${rel}:${occurrence.line} raw extname (fold it with .toLowerCase() or add an EXEMPT row): ${text}`,
							);
					}
				}
			}
			assertNonEmptyScan("extname sweep: folded calls", folded, 30);

			expect(unexplained).toEqual([]);
			expect(
				staleRows(EXEMPT, rawKeys),
				"exemption rows the code no longer needs",
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// Plants: three spellings the detector's author did not design a rule for,
	// plus the admitted forms. Each unplanned spelling must red.
	it("refuses an aliased import, a bare reference, a destructure and a computed member", () => {
		const kinds = (source: string): string[] =>
			classifyExtname(source).map((o) => o.kind);
		expect(
			kinds('import { extname as ex } from "node:path";\nex(file);'),
		).toContain("unclassified");
		expect(kinds("const f = path.extname;\nf(file);")).toContain(
			"unclassified",
		);
		expect(kinds("const { extname } = path;\nextname(file);")).toContain(
			"unclassified",
		);
		expect(kinds('path["extname"](file);')).toContain("unclassified");
		expect(kinds('Reflect.get(path, "extname")(file);')).toContain(
			"unclassified",
		);
		expect(kinds("const f = path.extname.bind(path);")).toContain(
			"unclassified",
		);
	});

	it("names an exemption row no raw call matches any more", () => {
		expect(
			staleRows({ "a.ts::path.extname(f)": "why" }, new Set(["b.ts::x"])),
		).toEqual(["a.ts::path.extname(f)"]);
		expect(
			staleRows(
				{ "a.ts::path.extname(f)": "why" },
				new Set(["a.ts::path.extname(f)"]),
			),
		).toEqual([]);
	});

	it("reads a raw call as raw, a folded call as folded, and a comment as nothing", () => {
		const kinds = (source: string): string[] =>
			classifyExtname(source).map((o) => o.kind);
		expect(kinds("TABLE[path.extname(file)];")).toEqual(["raw"]);
		expect(kinds("const e = path.extname(file);\nTABLE[e];")).toEqual(["raw"]);
		expect(kinds("path.extname(file).toLowerCase();")).toEqual(["folded"]);
		expect(kinds("path.win32.extname(file).toLocaleLowerCase();")).toEqual([
			"folded",
		]);
		expect(kinds('import { extname } from "node:path";')).toEqual([]);
		expect(kinds("// path.extname(file)\n/* extname(x) */")).toEqual([]);
	});
});
