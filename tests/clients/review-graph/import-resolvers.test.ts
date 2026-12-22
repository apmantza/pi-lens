/**
 * Internal-import resolution-to-file (#249 follow-up) — per-language resolvers.
 *
 * Each resolver turns a raw import source into in-project file path(s), confined
 * to cwd and existence-checked. An unresolvable source (stdlib / third-party /
 * outside cwd) must return [] so the caller keeps the honest external node.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	resolveImportToFiles,
	resolvePackageImports,
} from "../../../clients/review-graph/import-resolvers.js";
import { clearTsconfigPathsCache } from "../../../clients/review-graph/tsconfig-paths.js";
import { clearModuleGraphCache } from "../../../clients/review-graph/workspace-modules.js";
import { setupTestEnvironment } from "../test-utils.js";

let root: string;
let cleanup: () => void;

beforeEach(() => {
	clearTsconfigPathsCache();
	const env = setupTestEnvironment("pi-lens-import-resolve-");
	root = env.tmpDir;
	cleanup = env.cleanup;
});
afterEach(() => {
	clearTsconfigPathsCache();
	cleanup();
});

function write(rel: string, content = "x\n"): string {
	const full = path.join(root, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content);
	return full;
}

/** Resolve and return paths relative to root, unix-slashed, for stable asserts. */
function resolveRel(lang: string, fileRel: string, source: string): string[] {
	return resolveImportToFiles(root, path.join(root, fileRel), lang, source).map(
		(p) => path.relative(root, p).replace(/\\/g, "/"),
	);
}

describe("relative-path resolvers (ruby/zig/bash/dart)", () => {
	it("ruby require_relative resolves to a sibling .rb; gem stays unresolved", () => {
		write("lib/a.rb");
		write("lib/b.rb");
		expect(resolveRel("ruby", "lib/a.rb", "./b")).toEqual(["lib/b.rb"]);
		expect(resolveRel("ruby", "lib/a.rb", "json")).toEqual([]);
	});

	it("zig @import resolves a relative .zig; std stays unresolved", () => {
		write("src/main.zig");
		write("src/util.zig");
		expect(resolveRel("zig", "src/main.zig", "util.zig")).toEqual([
			"src/util.zig",
		]);
		expect(resolveRel("zig", "src/main.zig", "std")).toEqual([]);
	});

	it("bash source resolves ./lib.sh", () => {
		write("scripts/run.sh");
		write("scripts/lib.sh");
		expect(resolveRel("bash", "scripts/run.sh", "./lib.sh")).toEqual([
			"scripts/lib.sh",
		]);
	});

	it("dart resolves a relative import; package:/dart: stay unresolved", () => {
		write("lib/sub/a.dart");
		write("lib/b.dart");
		expect(resolveRel("dart", "lib/sub/a.dart", "../b.dart")).toEqual([
			"lib/b.dart",
		]);
		expect(resolveRel("dart", "lib/sub/a.dart", "package:foo/x.dart")).toEqual(
			[],
		);
		expect(resolveRel("dart", "lib/sub/a.dart", "dart:io")).toEqual([]);
	});

	it("never resolves outside cwd", () => {
		write("lib/a.rb");
		expect(resolveRel("ruby", "lib/a.rb", "../../../../etc/passwd")).toEqual(
			[],
		);
	});
});

describe("containment of a resolved file (#4101)", () => {
	// Recurrence: #4101 moved the containment test onto canonical paths; this
	// pins the other direction, an EXISTING file outside cwd stays unresolved
	// (the ruby case above names a path that does not exist, so it cannot).
	it("never resolves an existing file outside cwd (jsts)", () => {
		const outside = write("outside/x.ts");
		const project = path.join(root, "proj");
		const importer = path.join(project, "src/a.ts");
		fs.mkdirSync(path.dirname(importer), { recursive: true });
		fs.writeFileSync(importer, "x\n");
		expect(fs.existsSync(outside)).toBe(true);
		expect(
			resolveImportToFiles(project, importer, "jsts", "../../outside/x"),
		).toEqual([]);
	});
});

describe("jsts resolver — source-twin preference (#694)", () => {
	it("prefers the .ts source twin over a compiled .js sibling for an explicit .js specifier", () => {
		write("src/a.ts", "import { b } from './b.js';\n");
		write("src/b.ts", "export const b = 1;\n");
		write("src/b.js", "exports.b = 1;\n"); // the compiled artifact
		expect(resolveRel("jsts", "src/a.ts", "./b.js")).toEqual(["src/b.ts"]);
	});

	it("prefers the .tsx source twin over a compiled .js sibling", () => {
		write("src/a.ts", "import { B } from './b.js';\n");
		write("src/b.tsx", "export const B = () => null;\n");
		write("src/b.js", "exports.B = () => null;\n");
		expect(resolveRel("jsts", "src/a.ts", "./b.js")).toEqual(["src/b.tsx"]);
	});

	it("falls back to the compiled .js when no source twin exists (pure-JS project)", () => {
		write("src/a.ts", "import { b } from './b.js';\n");
		write("src/b.js", "exports.b = 1;\n");
		expect(resolveRel("jsts", "src/a.ts", "./b.js")).toEqual(["src/b.js"]);
	});

	it("prefers .mts over a compiled .mjs sibling", () => {
		write("src/a.ts", "import { b } from './b.mjs';\n");
		write("src/b.mts", "export const b = 1;\n");
		write("src/b.mjs", "export const b = 1;\n");
		expect(resolveRel("jsts", "src/a.ts", "./b.mjs")).toEqual(["src/b.mts"]);
	});

	it("prefers .cts over a compiled .cjs sibling", () => {
		write("src/a.ts", "import { b } from './b.cjs';\n");
		write("src/b.cts", "export const b = 1;\n");
		write("src/b.cjs", "module.exports.b = 1;\n");
		expect(resolveRel("jsts", "src/a.ts", "./b.cjs")).toEqual(["src/b.cts"]);
	});

	it("resolves an extensionless specifier to the .ts source (no compiled twin involved)", () => {
		write("src/a.ts", "import { b } from './b';\n");
		write("src/b.ts", "export const b = 1;\n");
		expect(resolveRel("jsts", "src/a.ts", "./b")).toEqual(["src/b.ts"]);
	});

	it("bare package specifiers stay unresolved", () => {
		write("src/a.ts");
		expect(resolveRel("jsts", "src/a.ts", "react")).toEqual([]);
	});
});

describe("python resolver", () => {
	it("resolves an absolute dotted module to a package file", () => {
		write("pkg/__init__.py");
		write("pkg/a.py");
		write("pkg/b.py");
		expect(resolveRel("python", "pkg/a.py", "pkg.b")).toEqual(["pkg/b.py"]);
	});

	it("resolves a relative `from .sib import x`", () => {
		write("pkg/__init__.py");
		write("pkg/mod.py");
		write("pkg/sib.py");
		expect(resolveRel("python", "pkg/mod.py", ".sib")).toEqual(["pkg/sib.py"]);
	});

	it("resolves a dotted module to a package __init__.py", () => {
		write("pkg/__init__.py");
		write("pkg/a.py");
		write("pkg/sub/__init__.py");
		expect(resolveRel("python", "pkg/a.py", "pkg.sub")).toEqual([
			"pkg/sub/__init__.py",
		]);
	});

	it("leaves stdlib imports unresolved", () => {
		write("pkg/__init__.py");
		write("pkg/a.py");
		expect(resolveRel("python", "pkg/a.py", "os.path")).toEqual([]);
	});
});

describe("go resolver", () => {
	beforeEach(() => {
		write("go.mod", "module example.com/m\n\ngo 1.21\n");
		write("pkg/a.go", "package pkg\n");
		write("pkg/b.go", "package pkg\n");
		write("cmd/main.go", "package main\n");
	});

	it("resolves a same-module import path to the package's .go files", () => {
		expect(resolveRel("go", "cmd/main.go", "example.com/m/pkg")).toEqual([
			"pkg/a.go",
			"pkg/b.go",
		]);
	});

	it("leaves stdlib / third-party paths unresolved", () => {
		expect(resolveRel("go", "cmd/main.go", "fmt")).toEqual([]);
		expect(resolveRel("go", "cmd/main.go", "github.com/x/y")).toEqual([]);
	});

	// #4148: the leading `^\s*` became horizontal-only. Same answers as before
	// for every spelling that put `module` at the start of a line.
	it.each([
		["blank and comment lines first", "\n\n// c\nmodule example.com/m\n"],
		["indented module line", "  \tmodule example.com/m\n"],
		["CRLF line endings", "go 1.21\r\nmodule example.com/m\r\n"],
		[
			"carriage return before the keyword",
			"go 1.21\r\r\nmodule example.com/m\n",
		],
		["tab after the keyword", "module\texample.com/m\n"],
		["CR-only line endings", "go 1.21\rmodule example.com/m\r"],
		[
			"line separator before the line",
			`go 1.21${String.fromCharCode(0x2028)}module example.com/m\n`,
		],
	])("reads the module path with %s", (_name, goMod) => {
		write("go.mod", goMod);
		expect(resolveRel("go", "cmd/main.go", "example.com/m/pkg")).toEqual([
			"pkg/a.go",
			"pkg/b.go",
		]);
	});

	it.each([
		["keyword inside a longer word", "xmodule example.com/m\n"],
		["keyword after a comment marker", "// module example.com/m\n"],
		["keyword mid-line", "go 1.21 module example.com/m\n"],
	])(
		"reads no module path when the keyword is not at a line start: %s",
		(_name, goMod) => {
			write("go.mod", goMod);
			expect(resolveRel("go", "cmd/main.go", "example.com/m/pkg")).toEqual([]);
		},
	);
});

describe("java resolver", () => {
	it("resolves a package class under a maven source root", () => {
		write("src/main/java/com/ex/A.java");
		write("src/main/java/com/ex/B.java");
		expect(
			resolveRel("java", "src/main/java/com/ex/A.java", "com.ex.B"),
		).toEqual(["src/main/java/com/ex/B.java"]);
	});

	it("resolves a wildcard package import to every .java in the dir", () => {
		write("src/main/java/com/ex/A.java");
		write("src/main/java/com/ex/B.java");
		write("src/main/java/com/ex/C.java");
		// `import com.ex.*` is captured as the package path "com.ex".
		const got = resolveRel("java", "src/main/java/com/ex/A.java", "com.ex");
		expect(got).toContain("src/main/java/com/ex/B.java");
		expect(got).toContain("src/main/java/com/ex/C.java");
	});

	it("leaves JDK imports unresolved", () => {
		write("src/main/java/com/ex/A.java");
		expect(
			resolveRel("java", "src/main/java/com/ex/A.java", "java.util.List"),
		).toEqual([]);
	});
});

describe("jsts resolver — workspace-package bare specifiers (#775)", () => {
	beforeEach(() => clearModuleGraphCache());
	afterEach(() => clearModuleGraphCache());

	it("resolves a bare specifier matching a sibling npm-workspace package to its entry file", () => {
		write(
			"package.json",
			JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
		);
		write(
			"packages/b/package.json",
			JSON.stringify({ name: "@scope/b", main: "src/index.ts" }),
		);
		write("packages/b/src/index.ts", "export const b = 1;\n");
		write("packages/a/src/index.ts", "import { b } from '@scope/b';\n");

		expect(resolveRel("jsts", "packages/a/src/index.ts", "@scope/b")).toEqual([
			"packages/b/src/index.ts",
		]);
	});

	it("resolves a workspace-package subpath import within the package dir", () => {
		write(
			"package.json",
			JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
		);
		write("packages/b/package.json", JSON.stringify({ name: "@scope/b" }));
		write("packages/b/src/utils.ts", "export const util = 1;\n");
		write(
			"packages/a/src/index.ts",
			"import { util } from '@scope/b/src/utils';\n",
		);

		expect(
			resolveRel("jsts", "packages/a/src/index.ts", "@scope/b/src/utils"),
		).toEqual(["packages/b/src/utils.ts"]);
	});

	it("falls back to package.json main when no explicit index file exists", () => {
		write(
			"package.json",
			JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
		);
		write(
			"packages/b/package.json",
			JSON.stringify({ name: "@scope/b", main: "lib/entry.js" }),
		);
		write("packages/b/lib/entry.js", "module.exports.b = 1;\n");
		write("packages/a/src/index.ts", "import { b } from '@scope/b';\n");

		expect(resolveRel("jsts", "packages/a/src/index.ts", "@scope/b")).toEqual([
			"packages/b/lib/entry.js",
		]);
	});

	it("a non-workspace bare specifier still resolves to [] (external) even inside a workspace repo", () => {
		write(
			"package.json",
			JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
		);
		write("packages/b/package.json", JSON.stringify({ name: "@scope/b" }));
		write("packages/a/src/index.ts", "import React from 'react';\n");

		expect(resolveRel("jsts", "packages/a/src/index.ts", "react")).toEqual([]);
	});
});

describe("unsupported languages stay unresolved", () => {
	it("returns [] for rust/csharp/elixir (not file-1:1)", () => {
		write("a.rs");
		expect(resolveRel("rust", "a.rs", "crate::foo")).toEqual([]);
		expect(resolveRel("csharp", "a.rs", "System.Collections")).toEqual([]);
		expect(resolveRel("elixir", "a.rs", "Foo.Bar")).toEqual([]);
	});
});

describe("jsts resolver — package.json subpath imports (#6444)", () => {
	it("resolves the reported #* subpath import through the package imports map", () => {
		write(
			"package.json",
			JSON.stringify({ type: "module", imports: { "#*": "./*" } }),
		);
		write("a.ts", "export const n = 1;\n");
		write("b.ts", 'import { n } from "#a.ts";\n');

		expect(resolveRel("jsts", "b.ts", "#a.ts")).toEqual(["a.ts"]);
	});

	it("resolves a bare package target through the workspace package resolver", () => {
		clearModuleGraphCache();
		try {
			write(
				"package.json",
				JSON.stringify({
					workspaces: ["packages/*"],
					imports: { "#dep": "@scope/b" },
				}),
			);
			write(
				"packages/b/package.json",
				JSON.stringify({ name: "@scope/b", main: "src/index.ts" }),
			);
			write("packages/b/src/index.ts");
			write("src/b.ts");

			expect(resolveRel("jsts", "src/b.ts", "#dep")).toEqual([
				"packages/b/src/index.ts",
			]);
		} finally {
			clearModuleGraphCache();
		}
	});

	it("roots a package import at the package scope, not the importing file's directory", () => {
		write("src/package.json", JSON.stringify({ imports: { "#*": "./lib/*" } }));
		write("src/lib/a.ts");
		write("src/nested/b.ts", 'import { a } from "#a";\n');

		expect(resolveRel("jsts", "src/nested/b.ts", "#a")).toEqual([
			"src/lib/a.ts",
		]);
	});

	it("applies subpath patterns with a source-twin extension probe", () => {
		write(
			"package.json",
			JSON.stringify({ imports: { "#lib/*": "./dist/*.js" } }),
		);
		write("dist/util.js", "exports.x = 1;\n");
		write("dist/util.ts", "export const x = 1;\n");

		expect(resolveRel("jsts", "b.ts", "#lib/util")).toEqual(["dist/util.ts"]);
	});

	it("selects active conditions, skips an inactive one, and falls back to default", () => {
		write(
			"package.json",
			JSON.stringify({
				imports: {
					"#cond": {
						browser: "./browser.ts",
						import: "./esm.ts",
						default: "./fallback.ts",
					},
					"#fallback": {
						browser: "./browser.ts",
						default: "./default.ts",
					},
					"#cjs": {
						require: "./cjs.cts",
					},
					"#types": {
						types: "./types.ts",
						default: "./default.ts",
					},
				},
			}),
		);
		write("browser.ts");
		write("esm.ts");
		write("fallback.ts");
		write("default.ts");
		write("cjs.cts");
		write("types.ts");

		expect(resolveRel("jsts", "b.ts", "#cond")).toEqual(["esm.ts"]);
		expect(resolveRel("jsts", "b.ts", "#fallback")).toEqual(["default.ts"]);
		expect(resolveRel("jsts", "b.ts", "#cjs")).toEqual(["cjs.cts"]);
		expect(resolveRel("jsts", "b.ts", "#types")).toEqual(["types.ts"]);
	});

	it("takes an exact mapping before a pattern, the longest pattern, and array fallback", () => {
		write(
			"package.json",
			JSON.stringify({
				imports: {
					"#util": "./special.ts",
					"#*": "./*.ts",
					"#lib/*": "./wrong/*",
					"#lib/internal/*": "./right/*",
					"#alias": "#real",
					"#real": "./real.ts",
					"#fallback": [{ browser: "./browser.ts" }, "./real.ts"],
					"#blocked": { import: null, default: "./real.ts" },
				},
			}),
		);
		write("special.ts");
		write("util.ts");
		write("wrong/a.ts");
		write("right/a.ts");
		write("real.ts");

		expect(resolveRel("jsts", "b.ts", "#util")).toEqual(["special.ts"]);
		expect(resolveRel("jsts", "b.ts", "#lib/internal/a")).toEqual([
			"right/a.ts",
		]);
		expect(resolveRel("jsts", "b.ts", "#alias")).toEqual(["real.ts"]);
		expect(resolveRel("jsts", "b.ts", "#fallback")).toEqual(["real.ts"]);
		expect(resolveRel("jsts", "b.ts", "#blocked")).toEqual([]);
	});

	it("refuses a mapping that leaves the package or names an invalid specifier", () => {
		write(
			"package.json",
			JSON.stringify({
				imports: {
					"#escape": "../outside.ts",
					"#escape2": "./../outside.ts",
					"#parent": "./sub/../a.ts",
					"#dot": "././a.ts",
					"#": "./a.ts",
					"#*": "./*",
				},
			}),
		);
		write("outside.ts");
		write("a.ts");

		expect(resolveRel("jsts", "b.ts", "#escape")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#escape2")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#parent")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#dot")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#../outside.ts")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#/a.ts")).toEqual([]);
	});

	it("refuses a bare workspace target whose subpath escapes its package", () => {
		clearModuleGraphCache();
		try {
			write(
				"package.json",
				JSON.stringify({
					workspaces: ["packages/*"],
					imports: { "#bad-bare": "ws/../secret.ts" },
				}),
			);
			write("packages/ws/package.json", JSON.stringify({ name: "ws" }));
			write("packages/secret.ts");
			write("b.ts");

			expect(resolveRel("jsts", "b.ts", "#bad-bare")).toEqual([]);
		} finally {
			clearModuleGraphCache();
		}
	});

	it("refuses a target that leaves the nearest package even within cwd", () => {
		write(
			"packages/p/package.json",
			JSON.stringify({ imports: { "#escape": "./../secret.ts" } }),
		);
		write("packages/secret.ts");
		write("packages/p/b.ts", 'import { secret } from "#escape";\n');

		expect(resolveRel("jsts", "packages/p/b.ts", "#escape")).toEqual([]);
	});

	it("stops at the nearest package scope when it has no matching import", () => {
		write("package.json", JSON.stringify({ imports: { "#*": "./*" } }));
		write("nested/package.json", JSON.stringify({ name: "nested" }));
		write("a.ts");

		expect(resolveRel("jsts", "nested/b.ts", "#a.ts")).toEqual([]);
	});

	it("stops the package scope walk at cwd even when an outer manifest maps into cwd", () => {
		write(
			"package.json",
			JSON.stringify({ imports: { "#a": "./proj/src/a.ts" } }),
		);
		write("proj/src/a.ts");
		write("proj/src/b.ts");

		expect(
			resolveImportToFiles(
				path.join(root, "proj"),
				path.join(root, "proj/src/b.ts"),
				"jsts",
				"#a",
			),
		).toEqual([]);
	});

	it("stops at a nearer unreadable or non-object imports manifest", () => {
		write("package.json", JSON.stringify({ imports: { "#a": "./a.ts" } }));
		write("a.ts");
		write("malformed/package.json", "{ definitely not json");
		write("malformed/b.ts");
		write("nullimports/package.json", JSON.stringify({ imports: null }));
		write("nullimports/b.ts");
		write("stringimports/package.json", JSON.stringify({ imports: "bad" }));
		write("stringimports/b.ts");

		expect(resolveRel("jsts", "malformed/b.ts", "#a")).toEqual([]);
		expect(resolveRel("jsts", "nullimports/b.ts", "#a")).toEqual([]);
		expect(resolveRel("jsts", "stringimports/b.ts", "#a")).toEqual([]);
	});

	it("refuses empty segments and node_modules targets but keeps a valid target", () => {
		write(
			"package.json",
			JSON.stringify({
				imports: {
					"#empty-segment": "./src//a.ts",
					"#node-modules": "./node_modules/dep/a.ts",
					"#ok": "./src/a.ts",
				},
			}),
		);
		write("src/a.ts");
		write("node_modules/dep/a.ts");

		expect(resolveRel("jsts", "b.ts", "#empty-segment")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#node-modules")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#ok")).toEqual(["src/a.ts"]);
	});

	it("matches pattern suffix and length, exact keys with a star, and the longest key tie-break", () => {
		write(
			"package.json",
			JSON.stringify({
				imports: {
					"#lib/*.js": "./src/*.ts",
					"#a*b": "./src/xy.ts",
					"#a*xb": "./src/tie-long.ts",
					"#exact*x": "./src/exact.ts",
					"#exact-*": "./src/pattern.ts",
				},
			}),
		);
		write("src/a.ts");
		write("src/a.css.ts");
		write("src/xy.ts");
		write("src/tie-long.ts");
		write("src/exact.ts");
		write("src/pattern.ts");

		expect(resolveRel("jsts", "b.ts", "#lib/a.js")).toEqual(["src/a.ts"]);
		expect(resolveRel("jsts", "b.ts", "#lib/a.css")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#ab")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#exact*x")).toEqual(["src/exact.ts"]);
		expect(resolveRel("jsts", "b.ts", "#aXxb")).toEqual(["src/tie-long.ts"]);
	});

	it("bounds cyclic, self-feeding and over-deep aliases without throwing", () => {
		const imports: Record<string, string> = {
			"#a": "#b",
			"#b": "#a",
			"#self": "#self",
		};
		for (let index = 0; index < 40; index += 1) {
			imports[`#chain${index}`] = `#chain${index + 1}`;
		}
		imports["#chain40"] = "./src/a.ts";
		write("package.json", JSON.stringify({ imports }));
		write("src/a.ts");

		expect(resolveRel("jsts", "b.ts", "#a")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#self")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#chain0")).toEqual([]);
	});

	it("bounds a long specifier and survives a deeply nested target map", () => {
		const deepTarget = `${"[".repeat(20_000)}"./src/a.ts"${"]".repeat(20_000)}`;
		write(
			"package.json",
			`{"imports":{"#*":"./src/a.ts","#deep":${deepTarget}}}`,
		);
		write("src/a.ts");

		expect(resolveRel("jsts", "b.ts", `#${"x".repeat(4100)}`)).toEqual([]);
		expect(() => resolveRel("jsts", "b.ts", "#deep")).not.toThrow();
		expect(resolveRel("jsts", "b.ts", "#deep")).toEqual([]);
	});

	it("ignores a non-# specifier even when the imports map declares it", () => {
		write("package.json", JSON.stringify({ imports: { react: "./src/a.ts" } }));
		write("src/a.ts");
		write("b.ts");

		expect(resolveRel("jsts", "b.ts", "react")).toEqual([]);
		expect(resolvePackageImports(root, "react", root)).toEqual([]);
	});

	it("skips null array entries, continues past invalid array entries, and stops on empty arrays", () => {
		write(
			"package.json",
			JSON.stringify({
				imports: {
					"#null": [null, "./src/a.ts"],
					"#invalid-array": ["../outside.ts", "./src/a.ts"],
					"#empty": { import: [], default: "./src/a.ts" },
					"#empty-array-inside": [[], "./src/a.ts"],
					"#number": { import: 123, default: "./src/a.ts" },
				},
			}),
		);
		write("src/a.ts");
		write("b.ts");

		expect(resolveRel("jsts", "b.ts", "#null")).toEqual(["src/a.ts"]);
		expect(resolveRel("jsts", "b.ts", "#invalid-array")).toEqual(["src/a.ts"]);
		expect(resolveRel("jsts", "b.ts", "#empty")).toEqual([]);
		expect(resolveRel("jsts", "b.ts", "#empty-array-inside")).toEqual([
			"src/a.ts",
		]);
		expect(resolveRel("jsts", "b.ts", "#number")).toEqual([]);
	});

	it("keeps a target outside outDir unmapped", () => {
		write(
			"tsconfig.json",
			JSON.stringify({ compilerOptions: { rootDir: ".", outDir: "dist" } }),
		);
		write(
			"package.json",
			JSON.stringify({ imports: { "#plain": "./src/a.ts" } }),
		);
		write("src/a.ts");
		write("b.ts");

		expect(resolveRel("jsts", "b.ts", "#plain")).toEqual(["src/a.ts"]);
	});

	it("ignores a malformed customConditions value", () => {
		write(
			"tsconfig.json",
			JSON.stringify({
				compilerOptions: { customConditions: { "my-condition": true } },
			}),
		);
		write(
			"package.json",
			JSON.stringify({
				imports: {
					"#c": {
						"my-condition": "./src/custom.ts",
						default: "./src/def.ts",
					},
				},
			}),
		);
		write("src/custom.ts");
		write("src/def.ts");
		write("b.ts");

		expect(resolveRel("jsts", "b.ts", "#c")).toEqual(["src/def.ts"]);
	});

	it("inherits customConditions, rootDir and outDir from an extended tsconfig", () => {
		write(
			"tsconfig.base.json",
			JSON.stringify({
				compilerOptions: {
					customConditions: ["my-condition"],
					rootDir: "src",
					outDir: "dist",
				},
			}),
		);
		write("tsconfig.json", JSON.stringify({ extends: "./tsconfig.base" }));
		write(
			"package.json",
			JSON.stringify({
				imports: {
					"#c": {
						"my-condition": "./dist/a.js",
						default: "./src/fallback.ts",
					},
				},
			}),
		);
		write("src/a.ts");
		write("src/fallback.ts");
		write("b.ts");

		expect(resolveRel("jsts", "b.ts", "#c")).toEqual(["src/a.ts"]);
	});
});

describe("jsts resolver — package.json imports measured table (#6444)", () => {
	interface PackageImportRow {
		name: string;
		spec: string;
		imports?: Record<string, unknown>;
		workspaces?: boolean;
		core?: Record<string, unknown>;
		tsconfig?: Record<string, unknown>;
		files: string[];
		expected: string[];
		oracle?: string;
	}

	// Expected values are the tsc 7.1.2 measurement except where the row
	// names Node (the `array-null-first` conflict and the literal output path)
	// or an accepted residual. Mode-divergent rows name the tsc mode they match.
	const measuredRows: PackageImportRow[] = [
		{
			name: "exact",
			spec: "#a",
			imports: { "#a": "./src/a.js" },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "pattern",
			spec: "#l/a",
			imports: { "#l/*": "./src/*.js" },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "pattern-ext-in-spec",
			spec: "#l/a.js",
			imports: { "#l/*": "./src/*" },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "hash-slash",
			spec: "#/a",
			imports: { "#/*": "./src/*.js" },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "no-key",
			spec: "#zz",
			imports: { "#a": "./src/a.js" },
			files: ["src/a.ts"],
			expected: [],
		},
		{
			name: "paths-nomap",
			spec: "#p/a",
			tsconfig: { paths: { "#p/*": ["./lib/*"] } },
			files: ["lib/a.ts"],
			expected: ["lib/a.ts"],
			oracle: "tsc 7.1.2 bundler/CJS",
		},
		{
			name: "paths-map-nokey",
			spec: "#p/a",
			imports: { "#a": "./src/a.js" },
			tsconfig: { paths: { "#p/*": ["./lib/*"] } },
			files: ["lib/a.ts", "src/a.ts"],
			expected: ["lib/a.ts"],
			oracle: "tsc 7.1.2 bundler/CJS",
		},
		{
			name: "paths-vs-map-samekey",
			spec: "#a",
			imports: { "#a": "./src/a.js" },
			tsconfig: { paths: { "#a": ["./lib/a"] } },
			files: ["lib/a.ts", "src/a.ts"],
			expected: ["lib/a.ts"],
			oracle: "tsc 7.1.2 bundler/CJS",
		},
		{
			name: "paths-target-missing",
			spec: "#a",
			imports: { "#a": "./src/a.js" },
			tsconfig: { paths: { "#a": ["./lib/none"] } },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "paths-catchall-with-map",
			spec: "#a",
			imports: { "#a": "./src/a.js" },
			tsconfig: { paths: { "*": ["./vendor/*", "./*"] } },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "paths-nomap-js",
			spec: "#p/a.js",
			tsconfig: { paths: { "#p/*": ["./lib/*"] } },
			files: ["lib/a.ts"],
			expected: ["lib/a.ts"],
		},
		{
			name: "paths-vs-map-samekey-js",
			spec: "#a",
			imports: { "#a": "./src/a.js" },
			tsconfig: { paths: { "#a": ["./lib/a.js"] } },
			files: ["lib/a.ts", "src/a.ts"],
			expected: ["lib/a.ts"],
		},
		{
			name: "paths-nuxt-like",
			spec: "#imports",
			tsconfig: { paths: { "#imports": ["./.nuxt/imports.d.ts"] } },
			files: [".nuxt/imports.d.ts"],
			expected: [".nuxt/imports.d.ts"],
		},
		{
			name: "alias",
			spec: "#a",
			imports: { "#a": "#b", "#b": "./src/b.js" },
			files: ["src/b.ts"],
			expected: ["src/b.ts"],
		},
		{
			name: "alias-to-paths",
			spec: "#a",
			imports: { "#a": "#b" },
			tsconfig: { paths: { "#b": ["./lib/b"] } },
			files: ["lib/b.ts"],
			expected: ["lib/b.ts"],
			oracle: "tsc 7.1.2 bundler/CJS",
		},
		{
			name: "null",
			spec: "#a",
			imports: { "#a": null },
			files: ["src/a.ts"],
			expected: [],
		},
		{
			name: "null-exclusion",
			spec: "#s/int/a",
			imports: { "#s/*": "./src/*.js", "#s/int/*": null },
			files: ["src/int/a.ts"],
			expected: [],
		},
		{
			name: "array-null-first",
			spec: "#a",
			imports: { "#a": [null, "./src/a.js"] },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
			oracle: "Node (kept conflict: tsc resolves nothing)",
		},
		{
			name: "array-first-missing",
			spec: "#a",
			imports: { "#a": ["./src/none.js", "./src/a.js"] },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "array-invalid-first",
			spec: "#a",
			imports: { "#a": ["../x.js", "./src/a.js"] },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "cond-types-first",
			spec: "#a",
			imports: { "#a": { types: "./types/a.d.ts", default: "./src/a.js" } },
			files: ["types/a.d.ts", "src/a.ts"],
			expected: ["types/a.d.ts"],
		},
		{
			name: "cond-types-missing",
			spec: "#a",
			imports: { "#a": { types: "./types/none.d.ts", default: "./src/a.js" } },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "cond-require-first",
			spec: "#a",
			imports: { "#a": { require: "./src/c.js", import: "./src/e.js" } },
			files: ["src/c.ts", "src/e.ts"],
			expected: ["src/c.ts"],
			oracle: "tsc 7.1.2 nodenext CJS",
		},
		{
			name: "cond-import-first",
			spec: "#a",
			imports: { "#a": { import: "./src/e.js", require: "./src/c.js" } },
			files: ["src/c.ts", "src/e.ts"],
			expected: ["src/e.ts"],
			oracle: "tsc 7.1.2 bundler/ESM",
		},
		{
			name: "cond-custom",
			spec: "#a",
			imports: { "#a": { dev: "./src/d.js", default: "./src/a.js" } },
			tsconfig: { customConditions: ["dev"] },
			files: ["src/d.ts", "src/a.ts"],
			expected: ["src/d.ts"],
		},
		{
			name: "cond-nomatch",
			spec: "#a",
			imports: { "#a": { browser: "./src/a.js" } },
			files: ["src/a.ts"],
			expected: [],
		},
		{
			name: "cond-node",
			spec: "#a",
			imports: { "#a": { node: "./src/n.js", default: "./src/a.js" } },
			files: ["src/n.ts", "src/a.ts"],
			expected: ["src/n.ts"],
			oracle: "tsc 7.1.2 nodenext ESM/CJS",
		},
		{
			name: "cond-bare-then-default",
			spec: "#a",
			imports: { "#a": { import: "dep", default: "./src/a.js" } },
			files: ["src/a.ts", "node_modules/dep/index.js"],
			expected: ["src/a.ts"],
			oracle: "tsc 7.1.2 nodenext ESM/CJS",
		},
		{
			name: "ts-target",
			spec: "#a",
			imports: { "#a": "./src/a.ts" },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "extensionless",
			spec: "#a",
			imports: { "#a": "./src/a" },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
			oracle: "accepted residual: extensionless target",
		},
		{
			name: "dir-target",
			spec: "#a",
			imports: { "#a": "./src/d" },
			files: ["src/d/index.ts"],
			expected: ["src/d/index.ts"],
			oracle: "accepted residual: directory target",
		},
		{
			name: "js-target-js-only",
			spec: "#a",
			imports: { "#a": "./src/a.js" },
			files: ["src/a.js"],
			expected: ["src/a.js"],
		},
		{
			name: "js-target-tsx",
			spec: "#a",
			imports: { "#a": "./src/a.js" },
			files: ["src/a.tsx"],
			expected: ["src/a.tsx"],
		},
		{
			name: "js-target-only-mts",
			spec: "#a",
			imports: { "#a": "./src/a.js" },
			files: ["src/a.mts"],
			expected: ["src/a.mts"],
			oracle: "accepted residual: .mts target",
		},
		{
			name: "out-source-only",
			spec: "#a",
			imports: { "#a": "./dist/a.js" },
			tsconfig: { rootDir: "src", outDir: "dist" },
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "out-output-only",
			spec: "#a",
			imports: { "#a": "./dist/a.js" },
			tsconfig: { rootDir: "src", outDir: "dist" },
			files: ["dist/a.js", "dist/a.d.ts"],
			expected: ["dist/a.js"],
			oracle: "Node (literal output path; tsc names dist/a.d.ts)",
		},
		{
			name: "out-output-js-only",
			spec: "#a",
			imports: { "#a": "./dist/a.js" },
			tsconfig: { rootDir: "src", outDir: "dist" },
			files: ["dist/a.js"],
			expected: ["dist/a.js"],
		},
		{
			name: "out-both",
			spec: "#a",
			imports: { "#a": "./dist/a.js" },
			tsconfig: { rootDir: "src", outDir: "dist" },
			files: ["src/a.ts", "dist/a.js", "dist/a.d.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "out-no-rootDir",
			spec: "#a",
			imports: { "#a": "./dist/a.js" },
			tsconfig: { outDir: "dist" },
			files: ["src/a.ts"],
			expected: [],
		},
		{
			name: "out-declarationDir",
			spec: "#a",
			imports: { "#a": { types: "./typ/a.d.ts", default: "./dist/a.js" } },
			tsconfig: {
				rootDir: "src",
				outDir: "dist",
				declarationDir: "typ",
				declaration: true,
			},
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "pct-space",
			spec: "#a",
			imports: { "#a": "./src/my%20f.js" },
			files: ["src/my f.ts"],
			expected: [],
		},
		{
			name: "pct-space-literal",
			spec: "#a",
			imports: { "#a": "./src/my%20f.js" },
			files: ["src/my%20f.ts"],
			expected: ["src/my%20f.ts"],
		},
		{
			name: "pct-slash",
			spec: "#a",
			imports: { "#a": "./src%2Fa.js" },
			files: ["src/a.ts"],
			expected: [],
		},
		{
			name: "pct-backslash",
			spec: "#a",
			imports: { "#a": "./src%5Ca.js" },
			files: ["src/a.ts"],
			expected: [],
		},
		{
			name: "pct-in-spec",
			spec: "#l/my%20f",
			imports: { "#l/*": "./src/*.js" },
			files: ["src/my f.ts"],
			expected: [],
		},
		{
			name: "pct-in-spec-slash",
			spec: "#l/d%2Fa",
			imports: { "#l/*": "./src/*.js" },
			files: ["src/d/a.ts"],
			expected: [],
		},
		{
			name: "escape",
			spec: "#a",
			imports: { "#a": "../outside.js" },
			files: ["src/a.ts"],
			expected: [],
		},
		{
			name: "node_modules-target",
			spec: "#a",
			imports: { "#a": "./node_modules/dep/index.js" },
			files: ["node_modules/dep/index.js"],
			expected: [],
		},
		{
			name: "ws-bare",
			spec: "#c",
			imports: { "#c": "@s/core" },
			workspaces: true,
			core: { main: "index.js" },
			files: ["packages/core/index.ts"],
			expected: ["packages/core/index.ts"],
		},
		{
			name: "ws-bare-sub",
			spec: "#c",
			imports: { "#c": "@s/core/util" },
			workspaces: true,
			core: {},
			files: ["packages/core/util.ts"],
			expected: ["packages/core/util.ts"],
			oracle: "tsc 7.1.2 bundler/CJS",
		},
		{
			name: "ws-pattern-sub",
			spec: "#c/util",
			imports: { "#c/*": "@s/core/*" },
			workspaces: true,
			core: {},
			files: ["packages/core/util.ts"],
			expected: ["packages/core/util.ts"],
			oracle: "tsc 7.1.2 bundler/CJS",
		},
		{
			name: "ws-exports-sub",
			spec: "#c",
			imports: { "#c": "@s/core/util" },
			workspaces: true,
			core: { exports: { "./util": "./src/u.js" } },
			files: ["packages/core/src/u.ts"],
			expected: [],
			oracle: "accepted residual: workspace exports subpath",
		},
		{
			name: "ws-exports-sub-decoy",
			spec: "#c",
			imports: { "#c": "@s/core/util" },
			workspaces: true,
			core: { exports: { "./util": "./src/u.js" } },
			files: ["packages/core/src/u.ts", "packages/core/util.ts"],
			expected: ["packages/core/util.ts"],
			oracle: "accepted residual: workspace exports subpath",
		},
		{
			name: "ws-exports-unexported",
			spec: "#c",
			imports: { "#c": "@s/core/util" },
			workspaces: true,
			core: { exports: { ".": "./index.js" } },
			files: ["packages/core/index.ts", "packages/core/util.ts"],
			expected: ["packages/core/util.ts"],
			oracle: "accepted residual: workspace exports subpath",
		},
		{
			name: "ws-exports-root",
			spec: "#c",
			imports: { "#c": "@s/core" },
			workspaces: true,
			core: {
				exports: { ".": { import: "./src/m.js", default: "./src/m.js" } },
			},
			files: ["packages/core/src/m.ts", "packages/core/index.ts"],
			expected: ["packages/core/src/m.ts"],
		},
		{
			name: "ws-exports-types",
			spec: "#c",
			imports: { "#c": "@s/core" },
			workspaces: true,
			core: {
				exports: { ".": { types: "./src/m.ts", default: "./dist/m.js" } },
			},
			files: ["packages/core/src/m.ts", "packages/core/index.ts"],
			expected: ["packages/core/index.ts"],
			oracle: "accepted residual: workspace exports subpath",
		},
		{
			name: "ws-array-external-first",
			spec: "#c",
			imports: { "#c": ["ext-pkg", "./src/a.js"] },
			workspaces: true,
			core: {},
			files: ["src/a.ts"],
			expected: ["src/a.ts"],
		},
		{
			name: "direct-exports-sub-decoy",
			spec: "@s/core/util",
			imports: {},
			workspaces: true,
			core: { exports: { "./util": "./src/u.js" } },
			files: ["packages/core/src/u.ts", "packages/core/util.ts"],
			expected: ["packages/core/util.ts"],
			oracle: "accepted residual: workspace exports subpath",
		},
		{
			name: "direct-exports-types",
			spec: "@s/core",
			imports: {},
			workspaces: true,
			core: {
				exports: { ".": { types: "./src/m.ts", default: "./dist/m.js" } },
			},
			files: ["packages/core/src/m.ts", "packages/core/index.ts"],
			expected: ["packages/core/index.ts"],
			oracle: "accepted residual: workspace exports subpath",
		},
	];
	const rows = measuredRows.map((row) => ({
		...row,
		oracle: row.oracle ?? "tsc 7.1.2",
	}));

	beforeEach(() => clearModuleGraphCache());
	afterEach(() => clearModuleGraphCache());

	it.each(rows)("resolves $name from $oracle", (row) => {
		write(
			"package.json",
			JSON.stringify({
				name: "fx",
				type: "module",
				...(row.imports === undefined ? {} : { imports: row.imports }),
				...(row.workspaces ? { workspaces: ["packages/*"] } : {}),
			}),
		);
		if (row.tsconfig) {
			write("tsconfig.json", JSON.stringify({ compilerOptions: row.tsconfig }));
		}
		if (row.core) {
			write(
				"packages/core/package.json",
				JSON.stringify({ name: "@s/core", type: "module", ...row.core }),
			);
		}
		for (const rel of row.files) write(rel);
		write("src/main.ts");

		expect(resolveRel("jsts", "src/main.ts", row.spec)).toEqual(row.expected);
	});
});
