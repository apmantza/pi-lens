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
import { resolveImportToFiles } from "../../../clients/review-graph/import-resolvers.js";
import { clearModuleGraphCache } from "../../../clients/review-graph/workspace-modules.js";
import { setupTestEnvironment } from "../test-utils.js";

let root: string;
let cleanup: () => void;

beforeEach(() => {
	const env = setupTestEnvironment("pi-lens-import-resolve-");
	root = env.tmpDir;
	cleanup = env.cleanup;
});
afterEach(() => cleanup());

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
				},
			}),
		);
		write("browser.ts");
		write("esm.ts");
		write("fallback.ts");
		write("default.ts");
		write("cjs.cts");

		expect(resolveRel("jsts", "b.ts", "#cond")).toEqual(["esm.ts"]);
		expect(resolveRel("jsts", "b.ts", "#fallback")).toEqual(["default.ts"]);
		expect(resolveRel("jsts", "b.ts", "#cjs")).toEqual(["cjs.cts"]);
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
});
