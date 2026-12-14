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

function isExported(fileText: string, symbol: string): boolean {
	const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const decl = new RegExp(
		`export\\s+(?:async\\s+)?(?:declare\\s+)?(?:function|const|let|var|class|interface|type|enum|abstract\\s+class)\\s+${esc}\\b`,
	);
	if (decl.test(fileText)) return true;
	const list = new RegExp(
		`export\\s+(?:type\\s+)?\\{[^}]*\\b${esc}\\b[^}]*\\}`,
	);
	return list.test(fileText);
}

interface OwnerEntry {
	file: string;
	symbols: string[];
}

function parseOwnerCell(cell: string): OwnerEntry[] {
	return cell
		.split(";")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
		.map((entry) => {
			const spans = backtickSpans(entry);
			const file = spans.find((s) => s.endsWith(".ts")) ?? "";
			const symbols = spans.filter((s) => !s.endsWith(".ts"));
			return { file, symbols };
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
});
