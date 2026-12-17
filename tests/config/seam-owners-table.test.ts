// Seam-owners table guard (AGENTS.md "Seam owners").
//
// Recurrence it prevents: defect shape 83, "Rule re-derived beside its
// owner". The rule lived only in prose, so #6149 round 3 wrote "row
// retirement mirrors the gate's model" in its PR body and no review step
// flagged the re-derivation. This test makes the one lookup table
// mechanical: a row whose named module no longer exists, or whose named
// symbol is no longer exported there, reds here instead of rotting.
//
// Table format (parsed, not grepped for substrings): under the
// "## Seam owners" heading, one Markdown table per `###` domain
// heading, each with an Owner cell holding semicolon-separated
// entries, each "`path.ts` (`symbol`, `symbol`)". The parser scans
// every table row under every domain heading until the next `##`
// heading. Every symbol in an entry must be exported by that
// entry's file.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { stripCommentsAndStrings } from "../support/session-state-scan.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function seamOwnersTable(): string[] {
	const text = fs.readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8");
	const lines = text.split("\n");
	const start = lines.findIndex((l) => /^##\s+Seam owners\b/.test(l));
	if (start < 0) return [];
	const rows: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (/^##\s+/.test(line)) break;
		if (line.startsWith("|")) rows.push(line);
	}
	return rows.filter(
		(r) => !/^\|\s*-/.test(r) && !/^\|\s*Concern\s*\|/.test(r),
	);
}

function backtickSpans(cell: string): string[] {
	return [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");
}

// Match over comment-and-string-blanked source (F2): an export that only
// appears in a comment or a string is not a live export.
function isExported(fileText: string, symbol: string): boolean {
	const blanked = stripCommentsAndStrings(fileText);
	const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const decl = new RegExp(
		`export\\s+(?:async\\s+)?(?:declare\\s+)?(?:function|const|let|var|class|interface|type|enum|abstract\\s+class)\\s+${esc}\\b`,
	);
	if (decl.test(blanked)) return true;
	// Export-list form (F3): the exported name is the specifier's last token,
	// so `export { realName as fakeSym }` exports `fakeSym`, not `realName`.
	for (const m of blanked.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
		for (const spec of (m[1] ?? "").split(",")) {
			const parts = spec.trim().split(/\s+as\s+/);
			const exported = (parts[parts.length - 1] ?? "")
				.trim()
				.replace(/^type\s+/, "");
			if (exported === symbol) return true;
		}
	}
	return false;
}

interface OwnerEntry {
	file: string;
	symbols: string[];
	// Second and later `.ts` paths in the same entry (F5). Entries are
	// semicolon-separated, so a second path without the separator is
	// ambiguous about which module its symbols bind to; the guard fails
	// closed on it instead of silently checking only the first path.
	extraFiles: string[];
}

function parseOwnerCell(cell: string): OwnerEntry[] {
	return cell
		.split(";")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
		.map((entry) => {
			const spans = backtickSpans(entry);
			const files = spans.filter((s) => s.endsWith(".ts"));
			const file = files[0] ?? "";
			const symbols = spans.filter((s) => !s.endsWith(".ts"));
			return { file, symbols, extraFiles: files.slice(1) };
		});
}

describe("AGENTS.md Seam owners table (#6149)", () => {
	it("exists with a floor of owner rows", () => {
		// Floor is the grouped table's row count: 40 rows across the
		// seven domain headings (6+5+7+8+5+5+4). A dropped heading or
		// table falls below it.
		expect(seamOwnersTable().length).toBeGreaterThanOrEqual(40);
	});

	it("names only modules that exist and symbols they export", () => {
		const failures: string[] = [];
		for (const row of seamOwnersTable()) {
			const cells = row.split("|").map((c) => c.trim());
			// cells: ["", concern, owner, never, ""]
			const concern = cells[1] ?? row;
			const ownerCell = cells[2] ?? "";
			const entries = parseOwnerCell(ownerCell);
			if (entries.length === 0 || entries.some((e) => !e.file)) {
				failures.push(`${concern}: owner cell has no \`path.ts\` entry`);
				continue;
			}
			for (const entry of entries) {
				if (entry.extraFiles.length > 0) {
					failures.push(
						`${concern}: multiple module paths in one entry (${[entry.file, ...entry.extraFiles].join(", ")}); separate entries with ;`,
					);
					continue;
				}
				const abs = path.join(REPO_ROOT, entry.file);
				if (!fs.existsSync(abs)) {
					failures.push(`${concern}: module does not exist: ${entry.file}`);
					continue;
				}
				if (entry.symbols.length === 0) {
					failures.push(`${concern}: entry for ${entry.file} names no symbol`);
					continue;
				}
				const text = fs.readFileSync(abs, "utf8");
				for (const symbol of entry.symbols) {
					if (!isExported(text, symbol)) {
						failures.push(
							`${concern}: ${entry.file} does not export ${symbol}`,
						);
					}
				}
			}
		}
		expect(failures).toEqual([]);
	});

	it("does not count an export that only appears in a comment (F2)", () => {
		expect(
			isExported("// export function commentedSym() {}", "commentedSym"),
		).toBe(false);
		expect(
			isExported("/* export const commentedConst = 1; */", "commentedConst"),
		).toBe(false);
		expect(isExported("// export { commentedList }", "commentedList")).toBe(
			false,
		);
		expect(isExported("export function liveSym() {}", "liveSym")).toBe(true);
		expect(
			isExported("const liveConst = 1; export { liveConst }", "liveConst"),
		).toBe(true);
	});

	it("counts the name after `as`, not the pre-`as` name (F3)", () => {
		const src = "const realName = 1; export { realName as fakeSym }";
		expect(isExported(src, "fakeSym")).toBe(true);
		expect(isExported(src, "realName")).toBe(false);
		expect(
			isExported(
				'export { resolveConfig } from "./resolve.js"',
				"resolveConfig",
			),
		).toBe(true);
	});

	it("records a second module path in one entry instead of dropping it (F5)", () => {
		const entries = parseOwnerCell(
			"`clients/path-utils.ts` (`normalizeMapKey`) `clients/definitely-not-real-6165.ts`",
		);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.extraFiles).toEqual([
			"clients/definitely-not-real-6165.ts",
		]);
		const clean = parseOwnerCell("`clients/path-utils.ts` (`normalizeMapKey`)");
		expect(clean[0]?.extraFiles).toEqual([]);
	});
});
