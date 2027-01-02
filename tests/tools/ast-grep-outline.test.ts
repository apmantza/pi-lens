// flake-shape: real-process-spawn — the 60-file outline case drives the real ast-grep CLI through AstGrepClient; its ordering and byte ratio are properties of that CLI's output, which no in-process double reproduces
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	AstGrepClient,
	type AstGrepOutlineFile,
	type AstGrepOutlineItem,
} from "../../clients/ast-grep-client.js";
import { createAstGrepOutlineTool } from "../../tools/ast-grep-outline.js";
import { createAstGrepReplaceTool } from "../../tools/ast-grep-replace.js";
import { createAstGrepSearchTool } from "../../tools/ast-grep-search.js";
import {
	finalizeToolResultWithDelivery,
	RESULT_PAYLOAD_BUDGET_BYTES,
} from "../../tools/render-compact.js";

function makeClient(overrides: Partial<AstGrepClient> = {}): AstGrepClient {
	return {
		ensureAvailable: async () => true,
		outline: vi.fn().mockResolvedValue({ output: [] }),
		...overrides,
	} as unknown as AstGrepClient;
}

function item(
	symbolType: string,
	name: string,
	startLine: number,
	endLine: number,
	extra: Partial<AstGrepOutlineItem> = {},
): AstGrepOutlineItem {
	return {
		role: "item",
		symbolType,
		name,
		range: {
			start: { line: startLine, column: 0 },
			end: { line: endLine, column: 1 },
		},
		signature: "",
		astKind: "node",
		...extra,
	};
}

// 0-based CLI ranges: import on line 1, class Svc on lines 3-10, members inside.
const SAMPLE: AstGrepOutlineFile[] = [
	{
		path: "/proj/a.ts",
		language: "TypeScript",
		items: [
			item("module", "fs", 0, 0, { isImport: true }),
			item("class", "Svc", 2, 9, {
				signature: "class Svc<T>",
				isExported: true,
				members: [
					item("method", "foo", 3, 3, { role: "member", isPublic: true }),
					item("method", "bar", 4, 4, {
						role: "member",
						signature: "bar",
					}),
					item("method", "baz", 5, 8, {
						role: "member",
						signature: "baz(x: number): void",
					}),
				],
			}),
		],
	},
];

// A `paths` entry for cases whose answer comes from the client double: the
// reader wants one that is on disk (#6883).
const ON_DISK = import.meta.dirname;

type ToolOut = {
	content: { type: "text"; text: string }[];
	isError?: boolean;
	details?: Record<string, unknown>;
};

function run(
	tool: ReturnType<typeof createAstGrepOutlineTool>,
	params: Record<string, unknown>,
	cwd = "/proj",
): Promise<ToolOut> {
	return tool.execute("1", params as never, undefined, null, {
		cwd,
	}) as Promise<ToolOut>;
}

describe("ast_grep_outline tool", () => {
	it("registers as ast_grep_outline", () => {
		expect(createAstGrepOutlineTool(makeClient()).name).toBe(
			"ast_grep_outline",
		);
	});

	it("requires at least one path", async () => {
		const outline = vi.fn();
		const tool = createAstGrepOutlineTool(makeClient({ outline }));
		const res = await run(tool, { paths: [] });
		expect(res.isError).toBe(true);
		expect(outline).not.toHaveBeenCalled();
	});

	it("resolves relative paths against cwd and forwards options", async () => {
		const outline = vi.fn().mockResolvedValue({ output: [] });
		const tool = createAstGrepOutlineTool(makeClient({ outline }));
		const proj = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-outline-rel-"));
		fs.mkdirSync(path.join(proj, "src"));
		fs.writeFileSync(path.join(proj, "src", "a.ts"), "");
		await run(
			tool,
			{
				paths: ["src/a.ts"],
				lang: "typescript",
				items: "all",
				view: "expanded",
				type: ["class", "function"],
				match: "Svc",
				pubMembers: true,
				globs: ["*.ts"],
			},
			proj,
		);
		fs.rmSync(proj, { recursive: true, force: true });
		const [paths, options] = outline.mock.calls[0];
		// Resolved against cwd to an absolute path (drive-prefixed on Windows).
		expect(paths[0].replace(/\\/g, "/")).toMatch(
			/pi-lens-outline-rel-[^/]+\/src\/a\.ts$/,
		);
		expect(options).toMatchObject({
			lang: "typescript",
			items: "all",
			view: "expanded",
			types: ["class", "function"],
			match: "Svc",
			pubMembers: true,
			globs: ["*.ts"],
		});
	});

	it("renders a range-first text tree, not JSON (#5071)", async () => {
		const tool = createAstGrepOutlineTool(
			makeClient({ outline: vi.fn().mockResolvedValue({ output: SAMPLE }) }),
		);
		const res = await run(tool, { paths: [ON_DISK], view: "expanded" });
		const text = String(res.content[0].text);
		// Recurrence: the JSON envelope was 10-14x the tree (31% `read` handles,
		// 10% byteOffset, 7% astKind, empty signatures) and was cut in the middle
		// on directories. Pins the line shape: `start-end [import|export ]kind name
		// [ - signature]`, two spaces per nesting level, 1-based inclusive ranges.
		expect(() => JSON.parse(text)).toThrow();
		expect(text.split("\n")).toEqual([
			"a.ts",
			"1-1 import module fs",
			"3-10 export class Svc \u2014 class Svc<T>",
			"  4-4 method foo",
			"  5-5 method bar",
			"  6-9 method baz \u2014 baz(x: number): void",
		]);
		expect(res.details).toMatchObject({ files: 1, items: 2, syntaxOnly: true });
	});

	it("drops read handles and CLI-only fields from the text (#5071)", async () => {
		const tool = createAstGrepOutlineTool(
			makeClient({ outline: vi.fn().mockResolvedValue({ output: SAMPLE }) }),
		);
		const text = String(
			(await run(tool, { paths: [ON_DISK] })).content[0].text,
		);
		// Recurrence: `read{path,offset,limit}` objects and `astKind`/`byteOffset`
		// were 48% of the payload and carried nothing the range does not.
		for (const gone of ["offset", "limit", "astKind", "byteOffset", "node"]) {
			expect(text).not.toContain(gone);
		}
	});

	it("documents how to read a listed range (#5071)", () => {
		const { description } = createAstGrepOutlineTool(makeClient());
		// Recurrence: the removed `read` handles were how the model learned the
		// offset/limit derivation; the description now carries it (#512).
		expect(description).toContain("offset=start");
		expect(description).toContain("limit=end-start+1");
		expect(description).toContain(
			"does not satisfy read-before-edit; use read_symbol or read_enclosing for body coverage.",
		);
	});

	it("sorts files by path before the 50-file cap and says what was cut (#5071)", async () => {
		// 55 files in a non-path order, as the ast-grep walker yields them.
		const names = Array.from({ length: 55 }, (_, i) =>
			String(i).padStart(2, "0"),
		);
		const shuffled = [...names].sort(
			(a, b) => ((Number(a) * 37) % 55) - ((Number(b) * 37) % 55),
		);
		expect(shuffled).not.toEqual(names);
		const output = shuffled.map((n) => ({
			path: `/proj/f${n}.ts`,
			language: "TypeScript",
			items: [item("function", `fn${n}`, 0, 1)],
		}));
		const tool = createAstGrepOutlineTool(
			makeClient({ outline: vi.fn().mockResolvedValue({ output }) }),
		);
		const res = await run(tool, { paths: [ON_DISK] });
		const lines = String(res.content[0].text).split("\n");
		// Recurrence: three runs over `clients/` kept three different 50-file
		// sets, and `truncatedFiles` rode in `details` only.
		const headers = lines.filter((l) => /^f\d\d\.ts$/.test(l));
		expect(headers).toEqual(names.slice(0, 50).map((n) => `f${n}.ts`));
		expect(lines.at(-1)).toBe("... 5 more files not shown (cap 50)");
		expect(res.details).toMatchObject({ files: 50, truncatedFiles: true });
	});

	it("renders file headers project-relative, absolute outside the project (#5071 r2 F1)", async () => {
		const output: AstGrepOutlineFile[] = [
			{
				path: "/proj/src/a.ts",
				language: "TypeScript",
				items: [item("function", "f", 0, 0)],
			},
			{
				path: "/other/b.ts",
				language: "TypeScript",
				items: [item("function", "g", 0, 0)],
			},
		];
		const tool = createAstGrepOutlineTool(
			makeClient({ outline: vi.fn().mockResolvedValue({ output }) }),
		);
		const text = String(
			(await run(tool, { paths: [ON_DISK] })).content[0].text,
		);
		// Recurrence: the CLI's absolute path headed every file, 26-40 B of the
		// cwd per file (45% of the tests/ default view). A file outside the
		// project keeps its absolute path, so the model still gets a usable one.
		// Sorted on the display header: '/' (0x2F) sorts before 's'.
		expect(text.split("\n")).toEqual([
			"/other/b.ts",
			"1-1 function g",
			"src/a.ts",
			"1-1 function f",
		]);
	});

	it("keeps the same 50 files on every host: sort on the project-relative form (#5071 r2 F1)", async () => {
		// Windows-shaped CLI paths under a Windows cwd. `a1\y.ts` and `a\x.ts`
		// straddle the 50-file cap. Sorted as raw `\` strings, `a1\y.ts` comes
		// first ('1' < '\'); sorted as the relative POSIX form, `a/x.ts` comes
		// first ('/' < '1'). Recurrence: a Windows host and a POSIX host kept
		// different 50-file sets for the same tree.
		const fillers = Array.from(
			{ length: 49 },
			(_, i) => `${String(i).padStart(2, "0")}.ts`,
		);
		const output: AstGrepOutlineFile[] = [
			...fillers.map((f) => `C:\\proj\\${f}`),
			"C:\\proj\\a1\\y.ts",
			"C:\\proj\\a\\x.ts",
		].map((p) => ({
			path: p,
			language: "TypeScript",
			items: [item("function", "f", 0, 0)],
		}));
		const tool = createAstGrepOutlineTool(
			makeClient({ outline: vi.fn().mockResolvedValue({ output }) }),
		);
		const lines = String(
			(await run(tool, { paths: [ON_DISK] }, "C:\\proj")).content[0].text,
		).split("\n");
		expect(lines.filter((l) => /\.ts$/.test(l))).toEqual([
			...fillers,
			"a/x.ts",
		]);
		expect(lines.at(-1)).toBe("... 1 more files not shown (cap 50)");
	});

	it("says when a file's items were cut at the per-file cap (#5071)", async () => {
		const output: AstGrepOutlineFile[] = [
			{
				path: "/proj/big.ts",
				language: "TypeScript",
				items: Array.from({ length: 205 }, (_, i) =>
					item("function", `f${i}`, i, i),
				),
			},
		];
		const tool = createAstGrepOutlineTool(
			makeClient({ outline: vi.fn().mockResolvedValue({ output }) }),
		);
		const lines = String(
			(await run(tool, { paths: [ON_DISK] })).content[0].text,
		).split("\n");
		// Recurrence: `truncatedItems` was a JSON key; the tree states the cut as
		// a line the model reads.
		expect(lines).toHaveLength(1 + 200 + 1);
		expect(lines.at(-1)).toBe("... 5 more items not shown (cap 200)");
	});

	it("surfaces client errors", async () => {
		const tool = createAstGrepOutlineTool(
			makeClient({
				outline: vi.fn().mockResolvedValue({ error: "invalid language" }),
			}),
		);
		const res = await run(tool, { paths: [ON_DISK] });
		expect(res.isError).toBe(true);
		expect(String(res.content[0].text)).toContain("invalid language");
	});

	it("reports unavailable ast-grep CLI", async () => {
		const outline = vi.fn();
		const tool = createAstGrepOutlineTool(
			makeClient({ ensureAvailable: async () => false, outline }),
		);
		const res = await run(tool, { paths: [ON_DISK] });
		expect(res.isError).toBe(true);
		expect(String(res.content[0].text)).toContain("ast-grep CLI not found");
		expect(outline).not.toHaveBeenCalled();
	});
});

describe("ast_grep_outline over a directory, real ast-grep (#5071)", () => {
	let dir: string | undefined;
	// One client for the cases: finding the CLI is setup, not part of a case's 5 s.
	const client = new AstGrepClient();
	beforeAll(async () => {
		expect(await client.ensureAvailable()).toBe(true);
	});
	afterEach(() => {
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	it("fits the delivery bound and names the files it dropped", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-outline-5071-"));
		// 60 files x 4 exported functions: the pre-fix JSON for 50 of them is
		// about 90 KB. Real CLI required: the ordering and the byte ratio are
		// properties of its output, not of a hand-shaped input.
		for (let i = 0; i < 60; i++) {
			const body = Array.from(
				{ length: 4 },
				(_, j) =>
					`export function handler${i}x${j}(a: number, b: string): string {\n\treturn b + a;\n}\n`,
			).join("\n");
			fs.writeFileSync(
				path.join(dir, `file${String(i).padStart(2, "0")}.ts`),
				body,
			);
		}
		const tool = createAstGrepOutlineTool(client);
		const res = await run(tool, { paths: [dir] }, dir);
		expect(res.isError).toBeUndefined();
		const text = String(res.content[0].text);
		// Recurrence: `outline clients/` was 183,604 B of JSON, delivered as
		// 39,824 B with the middle cut out and most files gone.
		expect(Buffer.byteLength(text)).toBeLessThan(RESULT_PAYLOAD_BUDGET_BYTES);
		const delivered = finalizeToolResultWithDelivery(res as never);
		expect(delivered.truncated).toBe(false);
		const headers = text.split("\n").filter((l) => /^file\d\d\.ts$/.test(l));
		expect(headers).toHaveLength(50);
		expect([...headers].sort()).toEqual(headers);
		expect(headers[0]).toBe("file00.ts");
		expect(text.split("\n").at(-1)).toBe(
			"... 10 more files not shown (cap 50)",
		);
		expect(text).toContain("1-3 export function handler0x0");
	});

	// #5071 round 3 (CodeRabbit on df85739fb): the CLI keeps a line break inside an
	// item's name and signature when the source splits it (a Java import over two
	// lines), and renderItem wrote both raw, so one item printed as two lines. Only
	// the `signatures` view carries the signature, and `items: "all"` keeps an
	// import, which the default `exports` filter drops.
	it("prints a multiline Java import as one line (#5071)", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-outline-5071-"));
		fs.writeFileSync(
			path.join(dir, "Svc.java"),
			"import java.util.\n    List;\n\npublic class Svc {}\n",
		);
		const tool = createAstGrepOutlineTool(client);
		const res = await run(
			tool,
			{ paths: [dir], items: "all", view: "signatures" },
			dir,
		);
		expect(res.isError).toBeUndefined();
		const lines = String(res.content[0].text).split("\n");
		// Range, `import` marker, kind and the collapsed name and signature on one line.
		expect(lines).toContain(
			"1-2 import module java.util. List — import java.util. List",
		);
		expect(lines.some((line) => line.startsWith("    List"))).toBe(false);
	});
});

// #6883: a `paths` entry that is not on disk read as "no matches".
describe("ast-grep tools over a path that does not exist, real ast-grep (#6883)", () => {
	let dir = "";
	const client = new AstGrepClient();
	const source = "console.log(1);\n";
	beforeAll(async () => {
		expect(await client.ensureAvailable()).toBe(true);
	});
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-missing-6883-"));
		fs.writeFileSync(path.join(dir, "a.ts"), source);
	});
	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	type Executable = { execute: (...args: never[]) => Promise<unknown> };
	const call = async (tool: Executable, params: Record<string, unknown>) => {
		const result = (await (
			tool.execute as unknown as (...args: unknown[]) => Promise<ToolOut>
		)("6883", params, new AbortController().signal, null, {
			cwd: dir,
		})) as ToolOut;
		return { ...result, text: result.content.map((c) => c.text).join("\n") };
	};
	const search = (paths: string[], pattern = "console.log($A)") =>
		call(createAstGrepSearchTool(client), {
			pattern,
			lang: "typescript",
			paths,
		});
	const replace = (paths: string[], apply: boolean) =>
		call(createAstGrepReplaceTool(client), {
			pattern: "console.log($A)",
			rewrite: "console.info($A)",
			lang: "typescript",
			paths,
			apply,
		});
	const outline = (paths: string[]) =>
		call(createAstGrepOutlineTool(client), { paths });
	const SKIPPED = "⚠ Skipped 1 path(s) not found on disk: nope.ts";
	const ALL = "1 path(s) not found on disk: nope.ts";

	it("is an error naming them when no entry exists", async () => {
		for (const result of [
			await search(["nope.ts"]),
			await replace(["nope.ts"], false),
			await replace(["nope.ts"], true),
			await outline(["nope.ts"]),
		]) {
			expect(result.isError).toBe(true);
			expect(result.text).toContain(ALL);
			expect(result.text).not.toMatch(/No matches|No outline/);
		}
	});

	it("searches the rest and names the missing entry, matches or none", async () => {
		const hit = await search(["a.ts", "nope.ts"]);
		expect(hit.isError).toBeUndefined();
		expect(hit.text).toContain("console.log(1)");
		expect(hit.text).toContain(SKIPPED);
		const none = await search(["a.ts", "nope.ts"], "zzz($A)");
		expect(none.isError).toBeUndefined();
		expect(none.text).toContain("No matches");
		expect(none.text).toContain(SKIPPED);
		const rule = await call(createAstGrepSearchTool(client), {
			lang: "typescript",
			rule: "id: r\nlanguage: typescript\nrule:\n  pattern: zzz($A)\n",
			paths: ["a.ts", "nope.ts"],
		});
		expect(rule.text).toContain(SKIPPED);
		const shape = await outline(["a.ts", "nope.ts"]);
		expect(shape.isError).toBeUndefined();
		expect(shape.text).toContain(SKIPPED);
	});

	it("previews the rest on a dry run and writes nothing on apply", async () => {
		const preview = await replace(["a.ts", "nope.ts"], false);
		expect(preview.isError).toBeUndefined();
		expect(preview.text).toContain("console.info(1)");
		expect(preview.text).toContain(SKIPPED);
		const applied = await replace(["a.ts", "nope.ts"], true);
		expect(applied.isError).toBe(true);
		expect(applied.text).toContain(`${ALL}. Nothing was written`);
		expect(applied.text).not.toContain("Skipped");
		expect(fs.readFileSync(path.join(dir, "a.ts"), "utf8")).toBe(source);
	});

	it("says nothing about missing paths when every entry exists", async () => {
		fs.mkdirSync(path.join(dir, "empty"));
		const result = await search(["a.ts", "empty"]);
		expect(result.text).toContain("console.log(1)");
		expect(result.text).not.toContain("not found on disk");
	});
});
