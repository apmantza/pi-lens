import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveImportToFiles } from "../../../clients/review-graph/import-resolvers.js";
import {
	clearTsconfigPathsCache,
	parseJsonc,
	parseTsconfigPaths,
	referencedProjectImportTarget,
} from "../../../clients/review-graph/tsconfig-paths.js";
import { setupTestEnvironment } from "../test-utils.js";

let root: string;
let cleanup: () => void;

beforeEach(() => {
	const env = setupTestEnvironment("pi-lens-tsconfig-paths-");
	root = env.tmpDir;
	cleanup = env.cleanup;
	clearTsconfigPathsCache();
});

afterEach(() => {
	clearTsconfigPathsCache();
	cleanup();
});

function write(rel: string, content = "export const value = 1;\n"): string {
	const full = path.join(root, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content);
	return full;
}

function resolve(source: string): string[] {
	return resolveImportToFiles(
		root,
		path.join(root, "src", "main.ts"),
		"jsts",
		source,
	).map((file) => path.relative(root, file).replace(/\\/g, "/"));
}

describe("tsconfig paths import resolution (#775 R2)", () => {
	it("resolves a baseUrl + paths alias to a workspace file", () => {
		write(
			"tsconfig.json",
			'{\n // JSONC is valid here\n "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/*"], }, },\n}',
		);
		write("src/utils/x.ts");
		expect(resolve("@app/utils/x")).toEqual(["src/utils/x.ts"]);
	});

	// Recurrence (#5980): Visual Studio and Windows PowerShell 5.1 write a UTF-8
	// BOM; tsc accepts it, but `JSON.parse` threw on it, so every alias dropped
	// from the review graph with no record.
	it("resolves a baseUrl + paths alias when tsconfig.json starts with a UTF-8 BOM (#5980)", () => {
		write(
			"tsconfig.json",
			`\uFEFF${JSON.stringify({
				compilerOptions: { baseUrl: ".", paths: { "@app/*": ["src/*"] } },
			})}`,
		);
		write("src/utils/x.ts");
		expect(resolve("@app/utils/x")).toEqual(["src/utils/x.ts"]);
	});

	it("resolves an alias inherited through an extends parent that starts with a BOM (#5980)", () => {
		write(
			"tsconfig.base.json",
			`\uFEFF${JSON.stringify({
				compilerOptions: { baseUrl: ".", paths: { "@app/*": ["src/*"] } },
			})}`,
		);
		write("tsconfig.json", JSON.stringify({ extends: "./tsconfig.base" }));
		write("src/utils/x.ts");
		expect(resolve("@app/utils/x")).toEqual(["src/utils/x.ts"]);
	});

	it("keeps a string value that contains a brace and a comma (#4638 F8)", () => {
		// The trailing-comma strip is string-aware: only real separators go.
		expect(parseJsonc('{ "include": ["a, }.ts"], }')).toEqual({
			include: ["a, }.ts"],
		});
	});

	// Recurrence (#6375): the folder a config value is relative to was taken
	// from another config of the `extends` chain. Expected files are `tsc`'s.
	it("starts a child's paths at the child when no config sets baseUrl", () => {
		write("base/tsconfig.json", "{}");
		write(
			"tsconfig.json",
			JSON.stringify({
				extends: "./base/tsconfig.json",
				compilerOptions: { paths: { "@app/*": ["./src/*"] } },
			}),
		);
		write("src/x.ts");
		expect(resolve("@app/x")).toEqual(["src/x.ts"]);
	});

	it("starts a parent's paths at the child's baseUrl", () => {
		write(
			"base/tsconfig.json",
			JSON.stringify({ compilerOptions: { paths: { "@app/*": ["./*"] } } }),
		);
		write(
			"tsconfig.json",
			JSON.stringify({
				extends: "./base/tsconfig.json",
				compilerOptions: { baseUrl: "./src" },
			}),
		);
		write("src/x.ts");
		expect(resolve("@app/x")).toEqual(["src/x.ts"]);
	});

	it("starts an inherited include at the config that declares it", () => {
		write(
			"tsconfig.json",
			JSON.stringify({ references: [{ path: "./pkg/tsconfig.json" }] }),
		);
		write("shared/tsconfig.json", JSON.stringify({ include: ["lib/**/*"] }));
		write(
			"pkg/tsconfig.json",
			JSON.stringify({ extends: "../shared/tsconfig.json" }),
		);
		write("pkg/package.json", JSON.stringify({ name: "pkg" }));
		const entry = write("shared/lib/index.ts");
		expect(referencedProjectImportTarget("pkg", root)).toBe(entry);
	});

	it("uses the longest matching prefix", () => {
		write(
			"tsconfig.json",
			JSON.stringify({
				compilerOptions: {
					baseUrl: ".",
					paths: {
						"@app/*": ["generic/*"],
						"@app/utils/*": ["special/*"],
					},
				},
			}),
		);
		write("generic/utils/x.ts");
		write("special/x.ts");
		expect(resolve("@app/utils/x")).toEqual(["special/x.ts"]);
	});

	it("honors paths inherited through a relative extends chain", () => {
		write(
			"config/tsconfig.base.json",
			JSON.stringify({
				compilerOptions: { baseUrl: "..", paths: { "@shared/*": ["lib/*"] } },
			}),
		);
		write(
			"tsconfig.json",
			JSON.stringify({ extends: "./config/tsconfig.base" }),
		);
		write("lib/value.ts");
		expect(resolve("@shared/value")).toEqual(["lib/value.ts"]);
	});

	it("invalidates when an extended config changes", () => {
		write(
			"config/tsconfig.base.json",
			JSON.stringify({
				compilerOptions: { baseUrl: "..", paths: { "@shared/*": ["lib/*"] } },
			}),
		);
		write(
			"tsconfig.json",
			JSON.stringify({ extends: "./config/tsconfig.base" }),
		);
		write("lib/old.ts");
		expect(resolve("@shared/old")).toEqual(["lib/old.ts"]);
		write(
			"config/tsconfig.base.json",
			JSON.stringify({
				compilerOptions: {
					baseUrl: "..",
					paths: { "@shared/*": ["new-lib/*"] },
				},
			}),
		);
		write("new-lib/new.ts");
		expect(resolve("@shared/new")).toEqual(["new-lib/new.ts"]);
	});

	it("leaves an unmatched alias unresolved for the existing external fallback", () => {
		write(
			"tsconfig.json",
			JSON.stringify({
				compilerOptions: { baseUrl: ".", paths: { "@app/*": ["src/*"] } },
			}),
		);
		expect(resolve("@other/missing")).toEqual([]);
	});

	it("ignores a malformed tsconfig gracefully", () => {
		write("tsconfig.json", "{ definitely not json");
		expect(() => resolve("@app/value")).not.toThrow();
		expect(resolve("@app/value")).toEqual([]);
	});

	it("refuses a tsconfig found at the configured home-directory ceiling", () => {
		const project = path.join(root, "project", "src");
		write(
			"tsconfig.json",
			JSON.stringify({
				compilerOptions: { baseUrl: ".", paths: { "@app/*": ["src/*"] } },
			}),
		);
		expect(parseTsconfigPaths(project, root)).toEqual([]);
	});
});

describe("tsconfig project-reference resolution (#819)", () => {
	it("maps a referenced directory's package name to its rootDir entry", () => {
		write(
			"packages/app/tsconfig.json",
			JSON.stringify({ references: [{ path: "../lib" }] }),
		);
		write("packages/lib/package.json", JSON.stringify({ name: "@scope/lib" }));
		write(
			"packages/lib/tsconfig.json",
			JSON.stringify({ compilerOptions: { rootDir: "source" } }),
		);
		const entry = write("packages/lib/source/index.ts");

		expect(
			referencedProjectImportTarget(
				"@scope/lib",
				path.join(root, "packages/app/src"),
			),
		).toBe(entry);
	});

	it("accepts a direct config-file reference and derives an include root", () => {
		write(
			"packages/app/tsconfig.json",
			JSON.stringify({ references: [{ path: "../lib/tsconfig.build.json" }] }),
		);
		write("packages/lib/package.json", JSON.stringify({ name: "@scope/lib" }));
		write(
			"packages/lib/tsconfig.build.json",
			JSON.stringify({ include: ["source/**/*"] }),
		);
		const entry = write("packages/lib/source/index.tsx");

		expect(
			referencedProjectImportTarget(
				"@scope/lib",
				path.join(root, "packages/app/src"),
			),
		).toBe(entry);
	});

	it("follows transitive references and terminates reference cycles", () => {
		write(
			"packages/app/tsconfig.json",
			JSON.stringify({ references: [{ path: "../middle" }] }),
		);
		write(
			"packages/middle/tsconfig.json",
			JSON.stringify({ references: [{ path: "../app" }, { path: "../lib" }] }),
		);
		write(
			"packages/middle/package.json",
			JSON.stringify({ name: "@scope/middle" }),
		);
		write("packages/middle/src/index.ts");
		write("packages/lib/tsconfig.json", "{}");
		write("packages/lib/package.json", JSON.stringify({ name: "@scope/lib" }));
		const entry = write("packages/lib/index.ts");

		expect(
			referencedProjectImportTarget(
				"@scope/lib",
				path.join(root, "packages/app/src"),
			),
		).toBe(entry);
	});

	it("keeps imports unresolved when the governing config has no references", () => {
		write("packages/app/tsconfig.json", "{}");
		write("packages/lib/package.json", JSON.stringify({ name: "@scope/lib" }));
		write("packages/lib/tsconfig.json", "{}");
		write("packages/lib/src/index.ts");

		expect(
			referencedProjectImportTarget(
				"@scope/lib",
				path.join(root, "packages/app/src"),
			),
		).toBeUndefined();
	});
});
