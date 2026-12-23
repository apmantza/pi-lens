/**
 * The CUE tool-smoke fixture has to PROVE a diagnostic fires (#1520 review F2).
 *
 * Two defects let it ship broken twice. First, the LSP lane's default verdict
 * is "handshook — server replied", which passes on ZERO diagnostics, so a
 * fixture whose entire purpose is to surface a defect passed while surfacing
 * nothing. Second, cuelsp only publishes the parse diagnostic when the package
 * clause is the very first line of the file; the fixture carried a comment
 * header above `package`, which suppressed the diagnostic outright.
 *
 * These guards bind both. They do not need a `cue` binary: the fixture shape is
 * a file fact, and the pass/fail decision is a pure function.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { seededDiagnosticFound } from "../../scripts/lib/lsp-production-budgets.mjs";
import { LSP_FIXTURES } from "../../scripts/smoke-tools.mjs";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

interface LspFixture {
	lang: string;
	dir: string;
	file: string;
	finding?: { server: string; line: number; message?: string };
	handshakeJudgesFinding?: boolean;
}

const cueFixture = (LSP_FIXTURES as LspFixture[]).find(
	(fx) => fx.lang === "cue",
);

describe("CUE tool-smoke fixture (#1520 F2)", () => {
	it("keeps the package clause on line 1 so cuelsp publishes at all", () => {
		const source = readFileSync(
			path.join(repoRoot, cueFixture?.dir ?? "", cueFixture?.file ?? ""),
			"utf8",
		);
		expect(source.split(/\r?\n/)[0]).toMatch(/^package\s+\w+/);
	});

	it("still contains the unclosed struct the diagnostic comes from", () => {
		const source = readFileSync(
			path.join(repoRoot, cueFixture?.dir ?? "", cueFixture?.file ?? ""),
			"utf8",
		);
		// Count braces in CODE only. The comment header quotes the expected
		// diagnostic — `expected '}', found 'EOF'` — so counting the whole file
		// balances the unclosed struct against a brace that lives in prose.
		const code = source
			.split(/\r?\n/)
			.filter((line) => !line.trimStart().startsWith("//"))
			.join("\n");
		const opens = (code.match(/\{/g) ?? []).length;
		const closes = (code.match(/\}/g) ?? []).length;
		expect(opens).toBeGreaterThan(closes);
	});
});

// Recurrence: #1520 F2, the fixture passed on a handshake that published
// nothing.
describe("the cue fixture's seeded finding", () => {
	// What real cuelsp publishes for this fixture.
	const real = {
		serverId: "cue",
		range: { start: { line: 0 } },
		message: "expected '}', found 'EOF'",
	};

	it("is judged by the handshake layer", () => {
		expect(cueFixture?.handshakeJudgesFinding).toBe(true);
	});

	it("matches what cuelsp publishes and nothing else", () => {
		expect(seededDiagnosticFound([real], cueFixture)).toBe(true);
		expect(seededDiagnosticFound([], cueFixture)).toBe(false);
		expect(
			seededDiagnosticFound(
				[{ ...real, message: "conflicting values int and string" }],
				cueFixture,
			),
		).toBe(false);
	});
});
