// flake-shape: service-double — #6706: a language server cannot be spawned in this lane (the nightly cascade rows run them live); the review graph, the script reader, the import resolver, the cascade compute and the neighbour selection are real, and only the server's answer is a double
/**
 * #6706: an edit checks the files that import it.
 *
 * The recurrence: `csharp` and `dart` were missing from the hand list
 * `CASCADE_GRAPH_KINDS`, and a `.vue` importer gave the graph no
 * import at all, so the edit was never checked against the files that use it
 * and nothing said so.
 */
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CASCADE_GRAPH_KINDS } from "../../clients/dispatch/integration.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import {
	buildOrUpdateGraph,
	getLastGraphBuildInfo,
	flushReviewGraphPersistsForTests,
	waitForReviewGraphPersistsForTests,
} from "../../clients/review-graph/builder.js";
import {
	computeImpactCascade,
	computeTransitiveImpact,
} from "../../clients/review-graph/query.js";
import {
	buildModuleGraph,
	clearModuleGraphCache,
} from "../../clients/review-graph/workspace-modules.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import { readSfcScript } from "../../clients/sfc-script.js";
import { getSharedTreeSitterClient } from "../../clients/tree-sitter-shared.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { setupTestEnvironment } from "./test-utils.js";

// The process boundary: every git question answers "not a repository".
vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal()),
	safeSpawnAsync: async () => ({ status: 128, stdout: "", stderr: "" }),
}));

interface Pair {
	files: Record<string, string>;
	exporter: string;
	importers: string[];
	/** False keeps the cascade's own order. */
	sorted?: boolean;
}

const TS_EXPORTER = "export function foo(x: number): number { return x; }\n";
const script = (tag: string) =>
	[tag, 'import { foo } from "./a";', "foo(1);", "</script>", ""].join("\n");

// One pair per member; a member without a pair fails below.
const PAIRS: Record<string, Pair> = {
	jsts: {
		files: {
			"a.ts": TS_EXPORTER,
			"b.ts": 'import { foo } from "./a";\nfoo(1);\n',
		},
		exporter: "a.ts",
		importers: ["b.ts"],
	},
	python: {
		files: {
			"a.py": "def foo(x):\n    return x\n",
			"b.py": "from a import foo\nfoo(1)\n",
		},
		exporter: "a.py",
		importers: ["b.py"],
	},
	go: {
		files: {
			"go.mod": "module example.com/m\n\ngo 1.22\n",
			"lib/a.go": "package lib\n\nfunc Foo() int { return 1 }\n",
			"app/b.go":
				'package app\n\nimport "example.com/m/lib"\n\nvar V = lib.Foo()\n',
		},
		exporter: "lib/a.go",
		importers: ["app/b.go"],
	},
	rust: {
		files: {
			"src/a.rs": "pub fn foo() -> i32 { 1 }\n",
			"src/b.rs": "use crate::a::foo;\npub fn bar() -> i32 { foo() }\n",
		},
		exporter: "src/a.rs",
		importers: ["src/b.rs"],
	},
	ruby: {
		files: {
			"a.rb": "def foo\n  1\nend\n",
			"b.rb": "require_relative 'a'\nfoo\n",
		},
		exporter: "a.rb",
		importers: ["b.rb"],
	},
	cxx: {
		files: {
			"a.h": "int foo(int x);\n",
			"b.cpp": '#include "a.h"\nint v = foo(1);\n',
		},
		exporter: "a.h",
		importers: ["b.cpp"],
	},
	java: {
		files: {
			"src/lib/Lib.java":
				"package lib;\npublic class Lib { public static int foo() { return 1; } }\n",
			"src/app/B.java":
				"package app;\nimport lib.Lib;\npublic class B { int v = Lib.foo(); }\n",
		},
		exporter: "src/lib/Lib.java",
		importers: ["src/app/B.java"],
	},
	// No `using` names a file: a same-namespace caller needs none at all.
	csharp: {
		files: {
			"Lib.cs":
				"namespace App { public static class Lib { public static int foo(int x) { return x; } } }\n",
			"B.cs": "namespace App { public class B { int v = Lib.foo(1); } }\n",
			"C.cs":
				"using App;\nnamespace Other { public class C { int v = Lib.foo(2); } }\n",
		},
		exporter: "Lib.cs",
		importers: ["B.cs", "C.cs"],
	},
	dart: {
		files: {
			"pubspec.yaml": "name: app\n",
			"lib/a.dart": "int foo(int x) => x;\n",
			"lib/b.dart": "import 'a.dart';\n",
			"bin/c.dart": "import 'package:app/a.dart';\n",
		},
		exporter: "lib/a.dart",
		importers: ["bin/c.dart", "lib/b.dart"],
	},
};

const SFC_PAIRS: Record<string, Pair> = {
	vue: {
		files: {
			"a.ts": TS_EXPORTER,
			"B.vue":
				"<template>\n  <p>{{ 1 < 2 }}</p>\n</template>\n" +
				script('<script setup lang="ts">'),
			"C.vue":
				'<script lang="ts">\nexport default {}\n</script>\n' +
				script("<script setup>"),
		},
		exporter: "a.ts",
		importers: ["B.vue", "C.vue"],
	},
};

function write(dir: string, files: Record<string, string>): void {
	for (const [name, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), text);
	}
}

const names = (dir: string, files: string[]) =>
	files.map((f) => path.relative(dir, f).split(path.sep).join("/")).sort();

async function neighbours(pair: Pair): Promise<string[]> {
	const env = setupTestEnvironment("cascade-languages-");
	try {
		const dir = fs.realpathSync(env.tmpDir);
		write(dir, pair.files);
		const exporter = path.join(dir, pair.exporter);
		const graph = await buildOrUpdateGraph(dir, [exporter], new FactStore("t"));
		const found = computeImpactCascade(graph, exporter).neighborFiles;
		return pair.sorted === false
			? found.map((f) => path.relative(dir, f).replaceAll("\\", "/"))
			: names(dir, found);
	} finally {
		env.cleanup();
	}
}

describe("the importer check covers every language the graph serves (#6706)", () => {
	it.each([...CASCADE_GRAPH_KINDS])(
		"%s: the graph ties the importers to the file",
		async (kind) => {
			const pair = PAIRS[kind];
			expect(pair, `a two-file fixture for ${kind}`).toBeTruthy();
			expect(await neighbours(pair)).toEqual(pair.importers);
		},
	);

	it.each(Object.keys(SFC_PAIRS))(
		"%s: a script block gives the importer its edge",
		async (kind) => {
			expect(await neighbours(SFC_PAIRS[kind])).toEqual(
				SFC_PAIRS[kind].importers,
			);
		},
	);

	// Recurrence: the script text stands in for `file.content` while the
	// providers run; without the restore the graph reads an empty file.
	it("counts the lines of the whole .vue file, not of its script", async () => {
		const env = setupTestEnvironment("cascade-languages-");
		try {
			const dir = fs.realpathSync(env.tmpDir);
			const vue = SFC_PAIRS.vue.files["B.vue"];
			write(dir, SFC_PAIRS.vue.files);
			const graph = await buildOrUpdateGraph(
				dir,
				[path.join(dir, "a.ts")],
				new FactStore("t"),
			);
			const node = [...graph.nodes.values()].find(
				(n) => n.kind === "file" && n.filePath?.endsWith("B.vue"),
			);
			expect(node?.metadata?.lineCount).toBe(vue.split("\n").length);
		} finally {
			env.cleanup();
		}
	});

	// Recurrence: a script is parsed under `B.vue.ts`; a fact filed under that
	// key in the graph's store would be a file that does not exist, or would
	// stand in for a real one.
	it("files nothing under the parse path of a script", async () => {
		const writes = vi.spyOn(FactStore.prototype, "setFileFact");
		try {
			await neighbours(SFC_PAIRS.vue);
			const stores = new Set(
				writes.mock.calls.flatMap(([file], i) =>
					file.endsWith("B.vue") ? [writes.mock.contexts[i]] : [],
				),
			);
			expect(stores.size).toBeGreaterThan(0);
			expect(
				writes.mock.calls.filter(
					([file], i) =>
						file.endsWith("B.vue.ts") && stores.has(writes.mock.contexts[i]),
				),
			).toEqual([]);
		} finally {
			writes.mockRestore();
		}
	});

	it("keeps a real B.vue.ts apart from the script of B.vue", async () => {
		expect(
			await neighbours({
				...SFC_PAIRS.vue,
				files: {
					...SFC_PAIRS.vue.files,
					"B.vue.ts": "export const unrelated = 1;\n",
				},
			}),
		).toEqual(["B.vue", "C.vue"]);
	});

	// An unparsed script must not read as "imports nothing".
	it("stores an unparsed .vue file as unavailable", async () => {
		const client = getSharedTreeSitterClient();
		if (!client) throw new Error("no tree-sitter client");
		const parse = client.withParsedTree.bind(client);
		const spy = vi
			.spyOn(client, "withParsedTree")
			.mockImplementation((file, language, content, consume, caller) =>
				caller === "sfc-script"
					? Promise.resolve({ parsed: false })
					: parse(file, language, content, consume, caller),
			);
		const env = setupTestEnvironment("cascade-languages-");
		try {
			const dir = fs.realpathSync(env.tmpDir);
			write(dir, SFC_PAIRS.vue.files);
			await buildOrUpdateGraph(
				dir,
				[path.join(dir, "a.ts")],
				new FactStore("t"),
			);
			flushReviewGraphPersistsForTests();
			const cache = path.join(
				getProjectDataDir(dir),
				"cache",
				"review-graph.json.gz",
			);
			// The write lands after the flush returns.
			await waitForReviewGraphPersistsForTests();
			const stored = JSON.parse(
				zlib.gunzipSync(fs.readFileSync(cache)).toString("utf8"),
			);
			// The snapshot's nodes, whatever its envelope: the one for B.vue.
			const found: string[] = [];
			JSON.stringify(stored, (_key, value) => {
				if (value?.kind === "file" && value.filePath?.endsWith("B.vue"))
					found.push(value.metadata.extractionCoverage.imports);
				return value;
			});
			expect(found).toEqual(["unavailable"]);
		} finally {
			spy.mockRestore();
			env.cleanup();
		}
	});

	// Recurrence: a selected .svelte importer was answered "clean" by a server
	// that was never told the .ts file changed (local nightly, 2026-12-30).
	it("selects no .svelte importer while its server is not told of the edit", async () => {
		expect(
			await neighbours({
				files: {
					"a.ts": TS_EXPORTER,
					"B.svelte": script('<script lang="ts">'),
				},
				exporter: "a.ts",
				importers: [],
			}),
		).toEqual([]);
	});

	it("leaves an import of another package external", async () => {
		const pair = PAIRS.dart;
		expect(
			await neighbours({
				...pair,
				files: {
					...pair.files,
					"bin/c.dart": "import 'package:other/a.dart';\n",
				},
			}),
		).toEqual(["lib/b.dart"]);
	});
});

describe("an unreadable pubspec.yaml (#6706)", () => {
	// Recurrence: a broken manifest would drop every package: edge unrecorded.
	it("records the manifest it could not parse", async () => {
		resetDegradationLedger();
		const pair = PAIRS.dart;
		await neighbours({
			...pair,
			files: { ...pair.files, "pubspec.yaml": "name: [\n" },
		});
		expect(getDegradationSummary().map((group) => group.kind)).toContain(
			"review-graph-manifest-unreadable",
		);
	});
});

// Recurrence: #6706 review F1, only a plain `import` gave a Dart edge.
describe("every Dart directive that names a file gives an edge (#6706)", () => {
	it.each([
		["export", "export 'a.dart';\n"],
		["conditional export", "export 's.dart' if (dart.library.io) 'a.dart';\n"],
		["part", "part 'a.dart';\n"],
		["deferred import", "import 'a.dart' deferred as d;\n"],
		[
			"conditional alternate",
			"import 's.dart' if (dart.library.io) 'a.dart';\n",
		],
	])("%s", async (_name, source) => {
		expect(
			await neighbours({
				files: {
					"lib/a.dart": "int foo() => 1;\n",
					"lib/s.dart": "int foo() => 0;\n",
					"lib/b.dart": source,
				},
				exporter: "lib/a.dart",
				importers: [],
			}),
		).toEqual(["lib/b.dart"]);
	});

	it("gives `part of` no edge back to its library", async () => {
		expect(
			await neighbours({
				files: {
					"lib/l.dart": "part 'a.dart';\n",
					"lib/a.dart": "part of 'l.dart';\n",
				},
				exporter: "lib/l.dart",
				importers: [],
			}),
		).toEqual([]);
	});
});

// Recurrence: #6729 review F2, only a JS/TS re-export passed a change on, so a
// Dart barrel, a header or a required file that includes another read clean.
describe("every directive that passes a file's names on carries the change (#3811)", () => {
	const dart = {
		"pubspec.yaml": "name: app\n",
		"lib/a.dart": "int foo() => 1;\n",
		"lib/s.dart": "int foo() => 0;\n",
	};

	it.each<[string, Record<string, string>, string, string[]]>([
		[
			"a Dart export chain",
			{
				...dart,
				"lib/index.dart": "export 'a.dart';\n",
				"lib/idx2.dart": "export 'index.dart' show foo;\n",
				"lib/main.dart": "import 'idx2.dart';\n",
			},
			"lib/a.dart",
			["lib/index.dart", "lib/idx2.dart", "lib/main.dart"],
		],
		[
			"a Dart conditional export",
			{
				...dart,
				"lib/index.dart": "export 's.dart' if (dart.library.io) 'a.dart';\n",
				"lib/main.dart": "import 'index.dart';\n",
			},
			"lib/a.dart",
			["lib/index.dart", "lib/main.dart"],
		],
		[
			"a Dart part",
			{
				...dart,
				"lib/l.dart": "part 'a.dart';\n",
				"lib/main.dart": "import 'l.dart';\n",
			},
			"lib/a.dart",
			["lib/l.dart", "lib/main.dart"],
		],
		[
			"a C header",
			{
				"a.h": "int foo(void);\n",
				"b.h": '#include "a.h"\n',
				"c.c": '#include "b.h"\n',
			},
			"a.h",
			["b.h", "c.c"],
		],
		[
			"a C++ header",
			{
				"a.hpp": "int foo();\n",
				"b.hpp": '#include "a.hpp"\n',
				"c.cpp": '#include "b.hpp"\n',
			},
			"a.hpp",
			["b.hpp", "c.cpp"],
		],
		[
			"an include cycle",
			{
				"a.h": '#include "b.h"\nint foo(void);\n',
				"b.h": '#include "a.h"\n',
				"c.c": '#include "b.h"\n',
			},
			"a.h",
			["b.h", "c.c"],
		],
		[
			"a Ruby require",
			{
				"a.rb": "def foo\n  1\nend\n",
				"b.rb": "require_relative 'a'\n",
				"c.rb": "require_relative 'b'\nfoo\n",
			},
			"a.rb",
			["b.rb", "c.rb"],
		],
		[
			"a shell source",
			{
				"a.sh": "foo() { :; }\n",
				"b.sh": "source ./a.sh\n",
				"c.sh": ". ./b.sh\n",
			},
			"a.sh",
			["b.sh", "c.sh"],
		],
	])("%s", async (_label, files, exporter, expected) => {
		expect(
			await neighbours({ files, exporter, importers: [], sorted: false }),
		).toEqual(expected);
	});

	it("gives a conditional export one edge for each file it names", async () => {
		const env = setupTestEnvironment("cascade-reexport-");
		try {
			const dir = fs.realpathSync(env.tmpDir);
			write(dir, {
				...dart,
				"lib/index.dart": "export 's.dart' if (dart.library.io) 'a.dart';\n",
			});
			const a = path.join(dir, "lib/a.dart");
			const graph = await buildOrUpdateGraph(dir, [a], new FactStore("t"));
			expect(
				graph.edges.filter((edge) => edge.kind === "imports"),
			).toHaveLength(2);
		} finally {
			env.cleanup();
		}
	});

	it("gives a system header no edge", async () => {
		expect(
			await neighbours({
				files: {
					"a.h": "int foo(void);\n",
					"b.h": "#include <a.h>\n",
					"c.c": '#include "b.h"\n',
				},
				exporter: "a.h",
				importers: [],
			}),
		).toEqual([]);
	});

	// The library also uses its part, but "*" already lists every importer of
	// the library, so the walk has nothing further to expand.
	it("lists a part's library and its importers in the transitive walk", async () => {
		const env = setupTestEnvironment("cascade-reexport-");
		try {
			const dir = fs.realpathSync(env.tmpDir);
			write(dir, {
				...dart,
				"lib/l.dart": "part 'a.dart';\nint wrap() => foo();\n",
				"lib/main.dart": "import 'l.dart';\n",
			});
			const a = path.join(dir, "lib/a.dart");
			const graph = await buildOrUpdateGraph(dir, [a], new FactStore("t"));
			const { hits } = computeTransitiveImpact(graph, a, { maxDepth: 1 });
			expect(
				names(
					dir,
					hits.map((hit) => hit.file),
				),
			).toEqual(["lib/l.dart", "lib/main.dart"]);
		} finally {
			env.cleanup();
		}
	});

	it("lists every direct includer of a wide header before those behind one", async () => {
		const files: Record<string, string> = {
			"a.h": "int foo(void);\n",
			"all.h": '#include "a.h"\n',
			"z.c": '#include "a.h"\n',
		};
		for (let i = 0; i < 300; i += 1)
			files["c" + String(i).padStart(3, "0") + ".c"] = '#include "all.h"\n';
		const found = await neighbours({
			files,
			exporter: "a.h",
			importers: [],
			sorted: false,
		});
		expect(found.slice(0, 2)).toEqual(["all.h", "z.c"]);
		expect(found).toHaveLength(302);
	}, 60_000);
});

// Recurrence: #6706 review F2, implementers and record users were not asked.
describe("C# base lists and records are references (#6706)", () => {
	it.each([
		["class Base {}", "class D : Base {}"],
		["interface IThing {}", "class E : IThing {}"],
		["interface IThing {}", "struct S : IThing {}"],
		["class Base<T> {}", "class D : Base<int> {}"],
		["class Base {}", "class D : App.Base {}"],
		["record Base(int X);", "record D(int Y) : Base(Y);"],
		["class Base<T> {}", "class D : App.Base<int> {}"],
		["record Rec(int X);", "class U { object o = new Rec(1); }"],
		["class Box {}", "class U { object o = new App.Box(); }"],
		["class Box<T> {}", "class U { object o = new Box<int>(); }"],
		["class Box<T> {}", "class U { object o = new App.Box<int>(); }"],
	])("%s is used by %s", async (declared, use) => {
		expect(
			await neighbours({
				files: {
					"A.cs": `namespace App { ${declared} }\n`,
					"B.cs": `namespace App { ${use} }\n`,
				},
				exporter: "A.cs",
				importers: [],
			}),
		).toEqual(["B.cs"]);
	});
});

// Recurrence: #6725 review, a class and its own constructor were two answers to
// one name, so no file that used the class was selected.
describe("a class that declares its constructor is still one name (#6706)", () => {
	it.each<[string, Record<string, string>, string[]]>([
		[
			"C#, overloaded constructors",
			{
				"A.cs": "class Box { public Box() {} public Box(int x) {} }\n",
				"B.cs": "class U { object o = new Box(); }\n",
			},
			["B.cs"],
		],
		[
			"C#, a base class",
			{
				"A.cs": "class Box { public Box() {} }\n",
				"B.cs": "class U : Box {}\n",
			},
			["B.cs"],
		],
		[
			"Java, one package",
			{
				"p/A.java": "package p;\nclass Box { Box() {} }\n",
				"p/B.java": "package p;\nclass B { Object o = new Box(); }\n",
			},
			["p/B.java"],
		],
		[
			"C++",
			{
				"a.cpp": "class Box { public: Box() {} };\n",
				"b.cpp": "void f() { auto v = new Box(); }\n",
			},
			["b.cpp"],
		],
		[
			"C#, two classes of one name in one file stay ambiguous",
			{
				"A.cs":
					"class P { class Box { Box() {} } }\nclass Q { class Box { Box() {} } }\n",
				"B.cs": "class U { object o = new Box(); }\n",
			},
			[],
		],
		[
			"C#, two classes of one name in two files stay ambiguous",
			{
				"A.cs": "namespace X { class Box { public Box() {} } }\n",
				"C.cs": "namespace Y { class Box { public Box() {} } }\n",
				"B.cs": "class U { object o = new Box(); }\n",
			},
			[],
		],
		[
			"C++, a function of the name beside the class stays ambiguous",
			{
				"a.cpp": "class Box {};\nvoid Box() {}\n",
				"b.cpp": "void f() { Box(); }\n",
			},
			[],
		],
		[
			"C++, a function of the name in another file stays ambiguous",
			{
				"a.cpp": "class Box { public: Box() {} };\n",
				"c.cpp": "void Box() {}\n",
				"b.cpp": "void f() { Box(); }\n",
			},
			[],
		],
	])("%s", async (_name, files, importers) => {
		const exporter = Object.keys(files)[0] ?? "";
		expect(await neighbours({ files, exporter, importers })).toEqual(importers);
	});
});

// Recurrence: #6706 review A, a manifest that is no file was walked past.
describe("a pubspec.yaml that is not a readable file (#6706)", () => {
	it.each([
		["directory", (at: string) => fs.mkdirSync(at)],
		["symlink loop", (at: string) => fs.symlinkSync(at, at)],
	])("stops the walk at a %s and records it", async (_name, block) => {
		resetDegradationLedger();
		const env = setupTestEnvironment("cascade-languages-");
		try {
			const dir = fs.realpathSync(env.tmpDir);
			write(dir, {
				"pubspec.yaml": "name: app\n",
				"lib/a.dart": "int foo() => 1;\n",
				"pkg/bin/c.dart": "import 'package:app/a.dart';\n",
			});
			block(path.join(dir, "pkg", "pubspec.yaml"));
			const exporter = path.join(dir, "lib/a.dart");
			const graph = await buildOrUpdateGraph(
				dir,
				[exporter],
				new FactStore("t"),
			);
			expect(computeImpactCascade(graph, exporter).neighborFiles).toEqual([]);
			expect(getDegradationSummary().map((group) => group.kind)).toContain(
				"review-graph-manifest-unreadable",
			);
		} finally {
			env.cleanup();
		}
	});
});

describe("readSfcScript (#6706)", () => {
	it("keeps every script at its line and column and blanks the rest", async () => {
		const source =
			'<p>é 🎉</p>\r\n<!-- <script>import no from "./no"</script> -->\r\n<script>let a = 1</script><script lang="ts">let b = 2</script>\r\n';
		const read = await readSfcScript("x.vue", source);
		const lines = source.split("\n");
		expect(read?.text.split("\n")).toEqual([
			" ".repeat(lines[0].length),
			" ".repeat(lines[1].length),
			" ".repeat(8) +
				"let a = 1;" +
				" ".repeat(7) +
				" ".repeat(19) +
				"let b = 2;" +
				" ".repeat(9),
			"",
		]);
		expect(read?.parsePath).toBe("x.vue.ts");
	});

	it("names the tsx grammar for a tsx script", async () => {
		const read = await readSfcScript(
			"x.vue",
			'<script setup lang="tsx">const a = <p/></script>',
		);
		expect(read?.parsePath).toBe("x.vue.tsx");
	});
});

describe("computeCascadeForFile asks the importers (#6706)", () => {
	beforeEach(async () => {
		vi.resetModules();
		const { resetDispatchBaselines } =
			await import("../../clients/dispatch/integration.js");
		resetDispatchBaselines();
	}, 30_000);

	it.each([
		["csharp", PAIRS.csharp],
		["dart", PAIRS.dart],
		["vue", SFC_PAIRS.vue],
	] as const)("%s", async (_name, pair) => {
		const env = setupTestEnvironment("cascade-languages-");
		try {
			const dir = fs.realpathSync(env.tmpDir);
			write(dir, pair.files);
			const touched: string[] = [];
			await installLspServiceDouble({
				shutdown: vi.fn(async () => {}),
				touchFile: vi.fn(async (file: string) => {
					touched.push(file);
					return { confirmation: "confirmed", diags: [] };
				}),
			});
			const { computeCascadeForFile } =
				await import("../../clients/dispatch/integration.js");
			const run = await computeCascadeForFile(
				path.join(dir, pair.exporter),
				dir,
				{ turnSeq: 1, writeSeq: 1, projectRoot: dir },
			);
			// "clean": the importers were asked and answered nothing.
			expect(run.skipReason).toBe("clean");
			expect(names(dir, touched)).toEqual(pair.importers);
		} finally {
			env.cleanup();
		}
	});
});

// #3811: a re-export gave no edge, so an edit behind an index.ts checked
// nothing and read clean.
describe("an edit checks the importers behind a re-export (#3811)", () => {
	const USE = 'import { foo } from "./index";\nfoo(1);\n';
	const behind = async (files: Record<string, string>, exporter = "a.ts") =>
		neighbours({
			files: { [exporter]: TS_EXPORTER, ...files },
			exporter,
			importers: [],
		});

	it.each([
		["export *", 'export * from "./a";\n', USE],
		["export { } from", 'export { foo } from "./a";\n', USE],
		[
			"export type { } from",
			'export type { Foo } from "./a";\n',
			'import type { Foo } from "./index";\nexport type X = Foo;\n',
		],
		[
			"import then export",
			'import { foo } from "./a";\nexport { foo };\n',
			USE,
		],
		[
			"export default of an import",
			'import { foo } from "./a";\nexport default foo;\n',
			'import run from "./index";\nrun(1);\n',
		],
		[
			"export * as",
			'export * as ns from "./a";\n',
			'import { ns } from "./index";\nns.foo(1);\n',
		],
		[
			"an alias",
			'export { foo as baz } from "./a";\n',
			'import { baz as b } from "./index";\nb(1);\n',
		],
		[
			"a namespace import",
			'export { foo } from "./a";\n',
			'import * as all from "./index";\nall.foo(1);\n',
		],
		[
			"a default import behind export *",
			'export * from "./a";\n',
			'import d from "./index";\nd();\n',
		],
	])("%s", async (_label, index, main) => {
		expect(await behind({ "index.ts": index, "main.ts": main })).toEqual([
			"index.ts",
			"main.ts",
		]);
	});

	it("does the same in JavaScript", async () => {
		expect(
			await behind(
				{ "index.js": 'export * from "./a";\n', "main.js": USE },
				"a.js",
			),
		).toEqual(["index.js", "main.js"]);
	});

	it.each([
		["a name the re-export does not pass", 'export { foo } from "./a";\n'],
		["a name an alias hides", 'export { bar as baz } from "./a";\n'],
	])("leaves out %s", async (_label, index) => {
		expect(
			await behind({
				"index.ts": index,
				"main.ts": 'import { bar } from "./index";\nbar();\n',
			}),
		).toEqual(["index.ts"]);
	});

	it("follows a renamed chain and ends a cycle", async () => {
		expect(
			await behind({
				"index.ts":
					'export { foo as baz } from "./a";\nexport * from "./top";\n',
				"top.ts": 'export { baz as qux } from "./index";\n',
				"main.ts": 'import { qux } from "./top";\nqux(1);\n',
				"other.ts": 'import { foo } from "./top";\nfoo(1);\n',
			}),
		).toEqual(["index.ts", "main.ts", "top.ts"]);
	});

	// `export *` over a named re-export passes those names only, and a named
	// re-export over it passes on only what it was offered.
	it("carries the names through a chain", async () => {
		expect(
			await behind({
				"index.ts": 'export { foo } from "./a";\n',
				"star.ts": 'export * from "./index";\n',
				"ns.ts": 'export * as ns from "./index";\n',
				"not.ts": 'export { bar as qux } from "./index";\n',
				"main.ts": 'import { ns } from "./ns";\nns.foo(1);\n',
				"other.ts": 'import { bar } from "./star";\nbar();\n',
				"third.ts": 'import { qux } from "./not";\nqux();\n',
			}),
		).toEqual(["index.ts", "main.ts", "ns.ts", "star.ts"]);
	});

	it("counts a namespace beside a default import", async () => {
		expect(
			await behind({
				"index.ts": 'export { foo } from "./a";\n',
				"main.ts": 'import d, * as all from "./index";\nall.foo(1);\n',
			}),
		).toEqual(["index.ts", "main.ts"]);
	});

	// A second, narrower re-export of the same file must not shrink what an
	// `export *` already passes on.
	it("keeps every name once a file passes them all", async () => {
		expect(
			await behind({
				"index.ts": 'export * from "./a";\n',
				"top.ts":
					'export * from "./index";\nexport { foo as baz } from "./index";\n',
				"main.ts": 'import { foo } from "./top";\nfoo(1);\n',
			}),
		).toEqual(["index.ts", "main.ts", "top.ts"]);
	});

	it("never lists the edited file as its own importer", async () => {
		const env = setupTestEnvironment("cascade-reexport-");
		try {
			const dir = fs.realpathSync(env.tmpDir);
			write(dir, {
				"a.ts": `export * from "./index";\n${TS_EXPORTER}`,
				"index.ts": 'export * from "./a";\n',
			});
			const a = path.join(dir, "a.ts");
			const graph = await buildOrUpdateGraph(dir, [a], new FactStore("t"));
			expect(
				names(dir, computeImpactCascade(graph, a).directImporters),
			).toEqual(["index.ts"]);
		} finally {
			env.cleanup();
		}
	});

	// The cascade cap cuts the end of this list.
	it("lists direct importers before those behind a re-export", async () => {
		expect(
			await neighbours({
				files: {
					"a.ts": TS_EXPORTER,
					"index.ts": 'export * from "./a";\n',
					"top.ts": 'export * from "./index";\n',
					"m.ts": USE,
					"b.ts": 'import { foo } from "./top";\nfoo(1);\n',
					"z.ts": 'import { foo } from "./a";\nfoo(1);\n',
				},
				exporter: "a.ts",
				importers: [],
				sorted: false,
			}),
		).toEqual(["index.ts", "z.ts", "m.ts", "top.ts", "b.ts"]);
	});

	// A workspace adds the files of the modules downstream; sorting them in would
	// let the cap drop a direct importer before a farther one.
	it("keeps that order when downstream modules add their files", async () => {
		const env = setupTestEnvironment("cascade-reexport-");
		try {
			const dir = fs.realpathSync(env.tmpDir);
			write(dir, {
				"package.json": JSON.stringify({ workspaces: ["packages/*"] }),
				"packages/core/package.json": JSON.stringify({ name: "core" }),
				"packages/app/package.json": JSON.stringify({
					name: "app",
					dependencies: { core: "*" },
				}),
				"packages/app/a.ts": "export const app = 1;\n",
				"packages/core/a.ts": TS_EXPORTER,
				"packages/core/index.ts": 'export * from "./a";\n',
				"packages/core/m.ts": USE,
				"packages/core/z.ts": 'import { foo } from "./a";\nfoo(1);\n',
			});
			clearModuleGraphCache();
			const a = path.join(dir, "packages/core/a.ts");
			const graph = await buildOrUpdateGraph(dir, [a], new FactStore("t"));
			const { neighborFiles } = computeImpactCascade(
				graph,
				a,
				buildModuleGraph(dir),
			);
			expect(
				neighborFiles.map((file) =>
					path.relative(path.join(dir, "packages"), file).replaceAll("\\", "/"),
				),
			).toEqual(["core/index.ts", "core/z.ts", "core/m.ts", "app/a.ts"]);
		} finally {
			clearModuleGraphCache();
			env.cleanup();
		}
	});

	// index.ts first counts only as passing foo on; b.ts makes it a user, so
	// its own importers depend on a.ts too.
	it("walks past a barrel that another path reaches as a user", async () => {
		const env = setupTestEnvironment("cascade-reexport-");
		try {
			const dir = fs.realpathSync(env.tmpDir);
			write(dir, {
				"a.ts": TS_EXPORTER,
				"b.ts": 'import { foo } from "./a";\nexport const b = foo(1);\n',
				"index.ts":
					'export { foo } from "./a";\nimport { b } from "./b";\nexport const own = b;\n',
				"user.ts": 'import { own } from "./index";\nown;\n',
			});
			const a = path.join(dir, "a.ts");
			const graph = await buildOrUpdateGraph(dir, [a], new FactStore("t"));
			const { hits } = computeTransitiveImpact(graph, a, {
				maxDepth: 3,
				relations: ["imports"],
			});
			expect(
				hits.map((hit) => [path.basename(hit.file), hit.depth]).sort(),
			).toEqual([
				["b.ts", 1],
				["index.ts", 1],
				["user.ts", 3],
			]);
		} finally {
			env.cleanup();
		}
	});

	// A barrel is not a dependency of its importers' other names: the second
	// hop must not select them all.
	it("keeps the transitive walk to the names the barrel passes on", async () => {
		const env = setupTestEnvironment("cascade-reexport-");
		try {
			const dir = fs.realpathSync(env.tmpDir);
			write(dir, {
				"a.ts": TS_EXPORTER,
				"index.ts": 'export { foo } from "./a";\nexport * from "./c";\n',
				"c.ts": "export const bar = 1;\n",
				"main.ts": USE,
				"deep.ts": 'import "./main";\n',
				"other.ts": 'import { bar } from "./index";\n',
				// Uses foo itself, so its own importers still depend on a.ts.
				"wrap.ts":
					'import { foo } from "./a";\nexport { foo as raw } from "./a";\nexport const w = () => foo(1);\n',
				"user.ts": 'import { w } from "./wrap";\nw();\n',
			});
			const a = path.join(dir, "a.ts");
			const graph = await buildOrUpdateGraph(dir, [a], new FactStore("t"));
			const hits = computeTransitiveImpact(graph, a, {
				maxDepth: 2,
				relations: ["imports"],
			}).hits;
			expect(
				names(
					dir,
					hits.map((hit) => hit.file),
				),
			).toEqual(["deep.ts", "index.ts", "main.ts", "user.ts", "wrap.ts"]);
		} finally {
			env.cleanup();
		}
	});

	it.each([
		[
			"python",
			{
				"a.py": "def foo(x):\n    return x\n",
				"__init__.py": "from .a import foo\n",
				"main.py": "from . import foo\nfoo(1)\n",
			},
			"a.py",
			["__init__.py", "main.py"],
		],
		[
			"rust",
			{
				"src/a.rs": "pub fn foo() -> i32 { 1 }\n",
				"src/b.rs": "pub use crate::a::foo;\n",
				"src/c.rs": "use crate::b::foo;\npub fn bar() -> i32 { foo() }\n",
			},
			"src/a.rs",
			["src/c.rs"],
		],
	])("leaves %s as it was", async (_kind, files, exporter, expected) => {
		expect(await neighbours({ files, exporter, importers: [] })).toEqual(
			expected,
		);
	});

	// Recurrence: an edge only a cold build has leaves a session's graph blind.
	it("gives the incremental build the edges of a cold build", async () => {
		const env = setupTestEnvironment("cascade-reexport-");
		const colds: Array<ReturnType<typeof setupTestEnvironment>> = [];
		try {
			const dir = fs.realpathSync(env.tmpDir);
			const files: Record<string, string> = {
				"a.ts": TS_EXPORTER,
				"index.ts": "export const own = 1;\n",
				"main.ts": USE,
			};
			write(dir, files);
			const facts = new FactStore("t");
			const edges = async (root: string, changed: string) => {
				const graph = await buildOrUpdateGraph(
					root,
					[path.join(root, changed)],
					facts,
				);
				return graph.edges
					.filter((edge) => edge.kind === "imports")
					.map((edge) =>
						// Node ids hold forward slashes on Windows too.
						JSON.stringify([edge.from, edge.to, edge.metadata]).replaceAll(
							root.replaceAll("\\", "/"),
							"",
						),
					)
					.sort();
			};
			await edges(dir, "a.ts");
			const step = async (changed: string, text: string | null) => {
				if (text === null) {
					delete files[changed];
					fs.rmSync(path.join(dir, changed));
				} else {
					files[changed] = text;
					write(dir, { [changed]: text });
				}
				const warm = await edges(dir, changed);
				const mode = getLastGraphBuildInfo().mode;
				const cold = setupTestEnvironment("cascade-reexport-");
				colds.push(cold);
				const root = fs.realpathSync(cold.tmpDir);
				write(root, files);
				const built = await edges(root, "main.ts");
				return { warm, built, mode };
			};
			const modes: string[] = [];
			for (const [changed, text] of [
				["index.ts", 'export * from "./a";\n'],
				["index.ts", 'export { foo } from "./a";\n'],
				["index.ts", "export const own = 2;\n"],
				["index.ts", 'export * from "./a";\n'],
				["a.ts", null],
				["a.ts", TS_EXPORTER],
			] as const) {
				const { warm, built, mode } = await step(changed, text);
				modes.push(mode);
				expect(warm).toEqual(built);
			}
			// The delete rebuilds; every edit of a re-exporter is incremental.
			expect(modes.slice(0, 4)).toEqual(Array(4).fill("incremental"));
		} finally {
			env.cleanup();
			for (const cold of colds) cold.cleanup();
		}
	}, 30_000);
});
