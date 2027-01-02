// flake-shape: service-double — #6867: a language server cannot be spawned in this lane (the nightly cascade rows run them live); the review graph, the extractors, the cascade compute and the neighbour selection are real, and only the server's answer is a double
/**
 * #6867: a caller that says which function it means is chosen.
 *
 * The recurrence: one more function of the same name anywhere in the project
 * left a Rust `use` caller and a C# `Class.method()` caller unchecked, and a
 * JS/TS caller of a computed `import()` got neither a check nor a note.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { toPosix } from "../../clients/path-utils.js";
import { nameBinding } from "../../clients/review-graph/name-binding.js";
import type { ReviewGraphNode } from "../../clients/review-graph/types.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { setupTestEnvironment } from "./test-utils.js";

// The process boundary: every git question answers "not a repository".
vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal()),
	safeSpawnAsync: async () => ({ status: 128, stdout: "", stderr: "" }),
}));

/** The cascade of an edit of `exporter`: who is asked, and the note. */
async function cascade(files: Record<string, string>, exporter: string) {
	const env = setupTestEnvironment("cascade-name-binding-");
	try {
		for (const [rel, body] of Object.entries(files)) {
			const file = path.join(env.tmpDir, rel);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, body);
		}
		const asked = new Set<string>();
		await installLspServiceDouble({
			shutdown: vi.fn(async () => {}),
			touchFile: vi.fn(async (file: string) => {
				asked.add(toPosix(path.relative(env.tmpDir, file)));
				return { diags: [], confirmation: "confirmed" };
			}),
		});
		const { computeCascadeForFile } =
			await import("../../clients/dispatch/integration.js");
		const run = await computeCascadeForFile(
			path.join(env.tmpDir, exporter),
			env.tmpDir,
			{ turnSeq: 1, writeSeq: 1, projectRoot: env.tmpDir },
		);
		return {
			asked: [...asked].sort(),
			note: run.indeterminate?.detail ?? "",
		};
	} finally {
		env.cleanup();
	}
}

const CARGO = '[package]\nname = "ex"\nversion = "0.1.0"\n';
const RUST_FN = "pub fn lonely(x: i32) -> i32 { x }\n";
const rust = (callers: Record<string, string>) => ({
	"Cargo.toml": CARGO,
	"src/lib.rs": "mod lone;\nmod other;\n",
	"src/lone.rs": RUST_FN,
	"src/other.rs": RUST_FN,
	...callers,
});
const USE = "use crate::lone::lonely;\n";
const CALL = "pub fn c() -> i32 { lonely(1) }\n";

const csClass = (name: string, body: string) =>
	`public static class ${name}\n{\n    ${body}\n}\n`;
const CS_FN = "public static int lonely(int x) { return x; }";
const csharp = (callers: Record<string, string>) => ({
	"Lone.cs": csClass("Lone", CS_FN),
	"Other.cs": csClass("Other", CS_FN),
	...callers,
});
const csCall = (name: string, call: string) =>
	csClass(name, `public static int V = ${call};`);

describe("a same-named function elsewhere does not hide the caller (#6867)", () => {
	it.each([
		[
			"rust",
			rust({
				"src/caller.rs": USE + CALL,
				"src/listed.rs": `use crate::lone::{lonely};\n${CALL}`,
				"src/told.rs": `${USE}// lonely\n/* lonely */\n/// lonely\n${CALL}`,
				"src/tested.rs": `${USE}${CALL}mod t { use super::*; fn d() { lonely(1); } }\n`,
				"src/wrong.rs": `use crate::other::lonely;\n${CALL}`,
				"src/un.rs": CALL,
			}),
			"src/lone.rs",
			["src/caller.rs", "src/listed.rs", "src/tested.rs", "src/told.rs"],
		],
		[
			"csharp",
			csharp({
				"Caller.cs": csCall("Caller", "Lone.lonely(1)"),
				"Wrong.cs": csCall("Wrong", "Other.lonely(1)"),
				"Un.cs": csCall("Un", "lonely(1)"),
			}),
			"Lone.cs",
			["Caller.cs"],
		],
	])(
		"%s: asks the bound caller, not the unbound one or the one bound to the other",
		async (_kind, files, exporter, asked) => {
			const run = await cascade(files, exporter);
			expect(run.asked).toEqual(asked);
		},
	);

	it.each([
		[
			"rust",
			rust({ "src/wrong.rs": `use crate::other::lonely;\n` }),
			"src/lone.rs",
		],
		[
			"csharp",
			csharp({ "Wrong.cs": csCall("Wrong", "Other.lonely(1)") }),
			"Lone.cs",
		],
	])(
		"%s: a caller bound to the other one is not called unplaced",
		async (_kind, files, exporter) => {
			const run = await cascade(files, exporter);
			expect(run.asked).toEqual([]);
			expect(run.note).toBe("");
		},
	);

	it.each([
		["a parameter of the name", `${USE}fn c(lonely: fn(i32)) { lonely(1) }\n`],
		[
			"the name passed as a value",
			`${USE}fn c() { run(lonely); lonely(1); }\n`,
		],
		[
			"a second use in a nested module",
			`${USE}${CALL}mod t { use crate::other::lonely; }\n`,
		],
		["two paths for the name", `${USE}use crate::other::lonely;\n${CALL}`],
		["a method call", `${USE}fn c(v: V) { v.lonely(1); }\n`],
		["a glob use", `use crate::lone::*;\n${CALL}`],
		["a path outside the crate", `use ext::lone::lonely;\n${CALL}`],
		["a renamed import", `use crate::lone::other as lonely;\n${CALL}`],
		["no use at all", CALL],
		[
			"a glob use in a nested module",
			`${USE}mod t { use crate::other::*; fn c() { lonely(1); } }\n`,
		],
		[
			"a parent glob inside a function",
			`${USE}fn c() { use super::*; lonely(1); }\n`,
		],
		["a syntax error", `${USE}${CALL}fn (\n`],
	])("rust: %s binds nothing", async (_case, body) => {
		const run = await cascade(rust({ "src/caller.rs": body }), "src/lone.rs");
		expect(run.asked).toEqual([]);
		expect(run.note).toContain("src/caller.rs");
	});

	it("rust: a binary under src/bin has its own crate root", async () => {
		const run = await cascade(
			rust({ "src/bin/tool.rs": USE + CALL }),
			"src/lone.rs",
		);
		expect(run.asked).toEqual([]);
	});

	it("rust: a re-export the module does not define stays unplaced", async () => {
		const run = await cascade(
			rust({
				"src/shared.rs": "pub use crate::lone::lonely;\n",
				"src/caller.rs": `use crate::shared::lonely;\n${CALL}`,
			}),
			"src/lone.rs",
		);
		expect(run.asked).not.toContain("src/caller.rs");
	});

	// The definition is re-exported; what the file itself writes is another one.
	it.each([
		["a method", "pub struct S;\nimpl S { pub fn lonely(x: i32) {} }\n"],
		["a trait method", "pub trait T { fn lonely(x: i32) {} }\n"],
		["a nested function", "mod inner { pub fn lonely(x: i32) {} }\n"],
		["a module", "pub mod lonely {}\n"],
	])(
		"rust: %s of the name is not what a re-export means",
		async (_kind, own) => {
			const run = await cascade(
				{
					...rust({ "src/caller.rs": USE + CALL }),
					"src/lone.rs": `pub use crate::other::lonely;\n${own}`,
				},
				"src/lone.rs",
			);
			expect(run.asked).toEqual([]);
			expect(run.note).toContain("src/caller.rs");
		},
	);

	// Built by hand: a test may not write a folder at the root of the disk.
	it("rust: a project at /src without a crate root ends", () => {
		const nodes = new Map<string, ReviewGraphNode>();
		const fn = (filePath: string) => ({
			id: `symbol:${filePath}`,
			kind: "symbol" as const,
			language: "rust",
			filePath,
			symbolName: "lonely",
			metadata: { fileLevel: true },
		});
		const files = ["/src/lone.rs", "/src/other.rs"].map(fn);
		const caller = fn("/src/examples/c.rs");
		for (const node of [...files, caller]) nodes.set(node.id, node);
		const bound = nameBinding({ nodes, edges: [], fileNodes: new Map() })(
			{
				from: caller.id,
				to: "",
				kind: "calls",
				metadata: { boundPath: "crate::lone::lonely" },
			},
			"lonely",
			files.map((file) => file.id),
		);
		expect(bound).toBeUndefined();
	});

	it.each([
		[
			"a field with the class's name",
			csClass(
				"Caller",
				"static Other Lone;\n    public static int V = Lone.lonely(1);",
			),
			{},
		],
		[
			"a second class of the name",
			csCall("Caller", "Lone.lonely(1)"),
			{ "Second.cs": csClass("Lone", "public static int Other;") },
		],
		[
			"a partial type",
			csCall("Caller", "Lone.lonely(1)").replace("class", "partial class"),
			{},
		],
		["a type with a base", csCall("Caller : Base", "Lone.lonely(1)"), {}],
		[
			"a type nested in one with a base",
			`class Out : Base\n{\n${csCall("In", "Lone.lonely(1)")}}\n`,
			{},
		],
		["a bare call", csCall("Caller", "lonely(1)"), {}],
		["a qualified receiver", csCall("Caller", "N.Lone.lonely(1)"), {}],
	])("csharp: %s binds nothing", async (_case, body, extra) => {
		const run = await cascade(
			csharp({ "Caller.cs": body, ...extra }),
			"Lone.cs",
		);
		expect(run.asked).toEqual([]);
		expect(run.note).toContain("Caller.cs");
	});

	const computed = (load: string) => ({
		"package.json": "{}\n",
		"lone.ts": "export function lonely(x: number) { return x; }\n",
		"computed.ts": `const target: string = "./lone";\nexport async function run() {\n\tconst m = await import(${load});\n\treturn m.lonely(1);\n}\n`,
	});

	it("typescript: a caller of a computed import is named in the note", async () => {
		const run = await cascade(computed("target"), "lone.ts");
		expect(run.asked).toEqual([]);
		expect(run.note).toContain("computed.ts");
	});

	it("typescript: a literal import of a package is not called unplaced", async () => {
		const run = await cascade(computed('"left-pad"'), "lone.ts");
		expect(run.note).toBe("");
	});
});
