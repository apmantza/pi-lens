// flake-shape: real-process-spawn — only the real sg prints files in thread order
/**
 * Recurrence: #6776 — following `page.next` repeated some matches and lost
 * others (946 distinct rows of 1200), because each call sliced a differently
 * ordered list.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AstGrepClient } from "../../clients/ast-grep-client.js";
import { createAstGrepSearchTool } from "../../tools/ast-grep-search.js";
import type { ToolData } from "../../tools/tool-data.js";

describe("ast_grep_search pages, real ast-grep", () => {
	const client = new AstGrepClient();
	const tool = createAstGrepSearchTool(client);
	let root: string;

	beforeAll(async () => {
		expect(await client.ensureAvailable()).toBe(true);
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-sg-order-"));
		for (let folder = 0; folder < 10; folder++) {
			const dir = path.join(root, "d".concat(String(folder)));
			fs.mkdirSync(dir);
			for (let file = 0; file < 40; file++)
				fs.writeFileSync(
					path.join(dir, "f".concat(String(file), ".ts")),
					"foo(1);\nfoo(2);\nfoo(3);\n",
				);
		}
	}, 30_000);

	afterAll(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it.each([
		["pattern", { pattern: "foo($A)" }],
		[
			"rule",
			{ rule: "id: r\nlanguage: typescript\nrule: { pattern: foo($A) }" },
		],
	])(
		"%s: following next gives every match once",
		async (_mode, query) => {
			for (let walk = 0; walk < 5; walk++) {
				const seen: string[] = [];
				let skip: number | undefined = 0;
				let total: number | undefined;
				while (skip !== undefined) {
					const result = (await tool.execute(
						"walk",
						{ lang: "typescript", maxMatches: 200, skip, ...query },
						new AbortController().signal,
						null,
						{ cwd: root },
					)) as { structuredContent?: ToolData };
					const data = result.structuredContent;
					seen.push(
						...(data?.items ?? []).map((row) =>
							[row.file, row.line, row.col].join(":"),
						),
					);
					total = data?.page?.total;
					skip = data?.page?.next;
				}
				expect(total).toBe(1200);
				expect(seen).toHaveLength(1200);
				expect(new Set(seen).size).toBe(1200);
			}
		},
		60_000,
	);
});
