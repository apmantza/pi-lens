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

// Recurrence: #6776 — a tool answered "no matches" for a file it never looked
// at, guessed from an extension list that disagreed with ast-grep. The real CLI
// runs here, so a new version that changes its report reds.
describe("ast_grep_search says what real ast-grep read", () => {
	const client = new AstGrepClient();
	const tool = createAstGrepSearchTool(client);
	const canLock = process.platform !== "win32" && process.getuid?.() !== 0;
	let root: string;

	beforeAll(async () => {
		expect(await client.ensureAvailable()).toBe(true);
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-sg-read-"));
		for (const [file, body] of [
			["src/a.ts", "foo(1);\n"],
			["src/b.tsx", "foo(1);\n"],
			["a.rake", "foo 1\n"],
			["x.xhtml", "<p>hi</p>\n"],
			["s.html", "<script>foo(2)</script>\n"],
			["lib/ok.ts", "bar(1);\n"],
			["lib/locked.ts", "foo(1);\n"],
			["lib/empty.ts", ""],
		] as const) {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), body);
		}
		if (canLock) fs.chmodSync(path.join(root, "lib/locked.ts"), 0o000);
	}, 30_000);

	afterAll(() => {
		if (canLock) fs.chmodSync(path.join(root, "lib/locked.ts"), 0o644);
		fs.rmSync(root, { recursive: true, force: true });
	});

	async function search(query: Record<string, unknown>) {
		const result = (await tool.execute(
			"read",
			{ lang: "typescript", pattern: "zzz($A)", ...query },
			new AbortController().signal,
			null,
			{ cwd: root },
		)) as {
			content: Array<{ text: string }>;
			structuredContent?: ToolData;
		};
		const text = result.content[0]?.text ?? "";
		return {
			skips: text.split("\n").filter((line) => line.startsWith("⚠ Skipped")),
			data: result.structuredContent,
		};
	}
	const tsx = path.join("src", "b.tsx");
	const rule = (language: string) => ({
		rule: `id: r\nlanguage: ${language}\nrule: { pattern: zzz($A) }`,
	});

	it.each([
		["pattern", {}, "typescript"],
		["rule", rule("typescript"), "typescript"],
		["rule alias", rule("ts"), "ts"],
	])(
		"%s: names a file of another language, whole line",
		async (_mode, query, named) => {
			const { skips, data } = await search({
				paths: ["src/a.ts", "src/b.tsx"],
				...query,
			});
			const reason = "not a ".concat(named, " file");
			expect(skips).toEqual(["⚠ Skipped, ".concat(reason, ": ", tsx)]);
			expect(data).toMatchObject({
				status: "unavailable",
				notChecked: [{ what: tsx, reason }],
			});
		},
	);

	it("names a file ast-grep knows no language for (.rake)", async () => {
		const { skips, data } = await search({ lang: "ruby", paths: ["a.rake"] });
		expect(skips).toEqual(["⚠ Skipped, not a ruby file: a.rake"]);
		expect(data?.status).toBe("unavailable");
	});

	it.each([
		["html", "x.xhtml"],
		["javascript", "s.html"],
		["typescript", "lib/empty.ts"],
	])("%s: %s was searched, so it is empty", async (lang, file) => {
		const { skips, data } = await search({ lang, paths: [file] });
		expect(skips).toEqual([]);
		expect(data?.status).toBe("empty");
	});

	it.skipIf(!canLock).each([
		["a folder", {}, ["lib"]],
		["a folder, by rule", rule("typescript"), ["lib"]],
	])(
		"%s: an unreadable file is not read as empty",
		async (_name, query, paths) => {
			const { skips, data } = await search({ paths, ...query });
			const what = "1 file (".concat(path.join("lib", "locked.ts"), ")");
			expect(skips).toEqual(["⚠ Skipped, could not be read: ".concat(what)]);
			expect(data).toMatchObject({
				status: "unavailable",
				notChecked: [{ what, reason: "could not be read" }],
			});
		},
	);

	it.skipIf(!canLock)("gives a named unreadable file its reason", async () => {
		const { skips } = await search({ paths: ["lib/locked.ts"] });
		expect(skips).toEqual([
			"⚠ Skipped, could not be read (permissionDenied): ".concat(
				path.join("lib", "locked.ts"),
			),
		]);
	});
});
