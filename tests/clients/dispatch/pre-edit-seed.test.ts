/**
 * #4483: the pre-edit seed's bound and filter (clients/dispatch/pre-edit-seed.ts).
 *
 * Recurrence it prevents: a file with thousands of old linter errors growing
 * one session fact without limit (the seed sits in the bounded session facts,
 * whose cap counts records, not their size), and a language-server finding
 * being seeded against the maintainer's linters-only scope. The behaviour
 * through the real host chain is tests/index-4483-first-write-seed-witness.test.ts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	MAX_PRE_EDIT_SEED_FINDINGS,
	installPreEditAnswer,
	takeOrigins,
} from "../../../clients/dispatch/pre-edit-seed.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import { loadDispatchIntegration } from "../../../clients/dispatch/lazy.js";
import { captureWriterSeeds } from "../../../clients/pre-edit-capture.js";
import type { Diagnostic } from "../../../clients/dispatch/types.js";
import { setupTestEnvironment } from "../../clients/test-utils.js";

function finding(line: number, runnerId: string): Diagnostic {
	return {
		id: `${runnerId}:SC1072:${line}`,
		message: "Unexpected BAD_SH token",
		filePath: "/p/a.sh",
		line,
		column: 1,
		severity: "error",
		semantic: "blocking",
		tool: runnerId,
		runnerId,
		rule: "SC1072",
	};
}

const FILE = "/p/a.sh";
const ALL = ["shellcheck", "tree-sitter", "ast-grep-napi", "lsp"];

/** Facts that hold the linters' answer about `content`. */
function answered(
	content: string,
	blockers: Diagnostic[],
	{ spanless = false, silent = [] as string[], facts = new FactStore() } = {},
) {
	const seeded = installPreEditAnswer(facts, FILE, spanless, {
		content,
		blockers,
		warnings: [],
		asked: ALL,
		answered: new Set(ALL.filter((id) => !silent.includes(id))),
	});
	return { facts, seeded };
}

/** One dispatch that sees `rows` of `content`: the tools of the old ones. */
function dispatched(
	facts: FactStore,
	content: string,
	rows: Diagnostic[],
	ranges?: { start: number; end: number }[],
) {
	const { old, unknown } = takeOrigins(facts, FILE, {
		rows,
		lines: content,
		answered: new Set(ALL),
		reported: [],
		ranges,
	});
	return { old: [...old].map((d) => d.runnerId), unknown: [...unknown] };
}

describe("the pre-edit record", () => {
	it("keeps at most MAX_PRE_EDIT_SEED_FINDINGS entries", () => {
		const lines = MAX_PRE_EDIT_SEED_FINDINGS + 5;
		const content = Array.from({ length: lines }, () => "BAD_SH").join("\n");
		const findings = Array.from({ length: lines }, (_, i) =>
			finding(i + 1, "shellcheck"),
		);
		const { facts, seeded } = answered(content, findings);
		expect(seeded).toBe(MAX_PRE_EDIT_SEED_FINDINGS);
		expect(dispatched(facts, content, findings).old).toHaveLength(
			MAX_PRE_EDIT_SEED_FINDINGS,
		);
	});

	// Recurrence prevented (#5553): a writer that names no edit span leaves the
	// edit-gated lanes reading the whole file, so their findings join the seed;
	// language servers still do not.
	it.each([
		[false, ["shellcheck"]],
		[true, ["shellcheck", "ast-grep-napi", "tree-sitter"]],
	])("holds only linter findings (spanless %s)", (spanless, tools) => {
		const rows = [...tools, "lsp"].map((id) => finding(1, id));
		const { facts, seeded } = answered("BAD_SH\n", rows, { spanless });
		expect(seeded).toBe(tools.length);
		expect(dispatched(facts, "BAD_SH\n", rows).old).toEqual(tools);
	});

	// Recurrence prevented (#5583 review F1): a whole-file seed entry of an
	// edit-gated lane excused an identical blocker a host `edit` added 30 lines
	// away, because that edit's dispatch reports only its touched lines.
	describe("an edit-gated lane's whole-file entry", () => {
		const content = "BAD_SH\nok\nBAD_SH";
		const seeded = (rows: Diagnostic[]) =>
			answered(content, rows, { spanless: true }).facts;

		// No span and an empty one both mean the whole file
		// (`spanOverlapsModifiedRanges`); a write's span is every line.
		it.each([undefined, [], [{ start: 1, end: 3 }]])(
			"is read by a dispatch of the whole file (span %j)",
			(span) => {
				const rows = [finding(3, "tree-sitter")];
				const facts = seeded(rows);
				expect(dispatched(facts, content, rows, span).old).toEqual([
					"tree-sitter",
				]);
				expect(dispatched(facts, content, rows, span).old).toHaveLength(1);
			},
		);

		// #5583 review F4: a span one line short of the last line gates.
		it("is neither read nor kept by a dispatch with an edit span", () => {
			const rows = [finding(3, "tree-sitter"), finding(1, "shellcheck")];
			const facts = seeded(rows);
			const span = [{ start: 1, end: 2 }];
			expect(dispatched(facts, content, rows, span).old).toEqual([
				"shellcheck",
			]);
			expect(dispatched(facts, content, rows).old).toEqual(["shellcheck"]);
		});
	});

	// #4483: a linter with no verdict on the old text read as "clean, so new".
	it("does not call a finding new when its linter gave no verdict on the old text", () => {
		const rows = [finding(1, "shellcheck")];
		const { facts } = answered("BAD_SH\n", [], { silent: ["shellcheck"] });
		expect(dispatched(facts, "BAD_SH\n", rows)).toEqual({
			old: [],
			unknown: [[rows[0], "no-answer"]],
		});
		// One the next dispatch does not see is gone: seen again, it is new.
		dispatched(facts, "ok\n", []);
		expect(dispatched(facts, "BAD_SH\n", rows).unknown).toEqual([]);
	});
});

describe("writer seed flag forwarding (#6418)", () => {
	it("forwards the target file to getFlag for the capture's first flag read", async () => {
		const env = setupTestEnvironment("pi-lens-pre-edit-flag-6418-");
		try {
			// Pay the cold dispatch-graph import outside the bounded capture: the
			// first flag read then happens in the capture's opening microtask, with
			// no wall-clock dependency on an import landing inside the 1500 ms budget.
			await loadDispatchIntegration();
			const file = path.join(env.tmpDir, "nested.ts");
			fs.writeFileSync(file, "export const x = 1;\n");
			const calls: Array<[string, string | undefined]> = [];
			await captureWriterSeeds(
				[file],
				{
					projectRoot: env.tmpDir,
					session: { isCurrent: () => true },
					getFlag: (name, filePath) => {
						calls.push([name, filePath]);
						return name === "no-delta" ? true : undefined;
					},
					signal: undefined,
					hook: "tool_call",
				},
				true,
				"disk",
			);
			expect(calls).toContainEqual(["no-delta", file]);
		} finally {
			env.cleanup();
		}
	});
});
