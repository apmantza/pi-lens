// flake-shape: real-process-spawn — a real run of bundle:dist
// #6479 review F6: whether bundle:dist writes a deleted core.cjs again is what
// the real script does across its tsc and esbuild children; only npm, at the
// process boundary, is a stand-in.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	buildEsbuildExecInvocation,
	buildSplitEsbuildExecInvocation,
	escapeNonAscii,
	HOST_MODULE_SHIMS,
	SPLIT_ENTRIES,
} from "../../scripts/bundle-dist.mjs";
import { createIsolatedExecPrefix } from "../../scripts/lib/exec-isolation.mjs";
import { BUNDLE_EXTERNALS } from "../../scripts/lib/host-provided-deps.mjs";
import { relativeInside } from "../../clients/path-utils.js";

// #2590: `npm exec --package esbuild@<ESBUILD_VERSION>` resolves against the
// FULL project dependency tree (libnpmexec's `missingFromTree` queries
// Arborist's whole inventory — every nested node_modules, not just top-level
// deps), not just the npx cache. When a dependency happens to nest an
// `esbuild` matching ESBUILD_VERSION (e.g. `@earendil-works/pi-coding-agent`
// -> `@earendil-works/chord` -> `esbuild@0.28.1`), npm finds that nested copy
// "already satisfying" the request, skips its npx-cache install entirely, and
// — because `binPaths` is only populated on the separate bare-`npx <bin>`
// swap path, never on this explicit `--package` path — hands the child a PATH
// with no esbuild binary at all: `sh: 1: esbuild: not found`, reproduced
// verbatim against the #2588 worktree (real dependency tree, real npm exec)
// and, independently, against a throwaway nested `esbuild@0.28.1` fixture in
// #2594's review:
//
//   $ npm exec --yes --package esbuild@0.28.1 -- esbuild --version   # cwd = project root
//   sh: 1: esbuild: not found
//   $ npm exec --prefix <fresh empty dir> --yes --package esbuild@0.28.1 -- esbuild --version   # cwd = project root, unchanged
//   0.28.1
//
// #2594 review F1: a first attempt at this fix moved the spawn's `cwd`
// itself to a fresh temp directory. That also works around the collision
// (npm's tree lookup follows cwd when no `--prefix` is given), but esbuild
// bakes its bundled-module-path banner COMMENTS relative to ITS OWN cwd, so
// moving cwd baked hundreds of machine-specific relative paths
// (`// ../../home/<user>/...`) into the shipped dist/index.js — see
// tests/packaging.test.ts's "bakes no user-profile absolute path into the
// bundle" for that guard. The fix instead keeps the spawn's `cwd` at `root`
// (so esbuild's own relative paths stay correct) and passes
// `--prefix <fresh empty dir>` on the npm CLI invocation: `--prefix`
// overrides npm's tree-lookup directory directly, with no walk-up and no
// effect on the spawned process's own cwd (verified against
// `@npmcli/config`'s `loadLocalPrefix()` — a `--prefix` CLI value short-
// circuits the walk-up entirely).
//
// #2594 review F2: a test that only calls the prefix resolver in isolation
// cannot catch a regression where the call site stops using its result (e.g.
// reverting the invocation to plain `cwd: execPrefix`, or dropping the
// `--prefix` flag entirely — both reintroduce a real defect while leaving an
// isolated cwd/prefix-decision test green). So this test exercises the
// actual argv+options the production code hands to `execFileSync`, via the
// same pure builder `main()` uses.
//
// #2593: the prefix resolver and the argv builder both moved to
// scripts/lib/exec-isolation.mjs (`createIsolatedExecPrefix` /
// `buildIsolatedExecInvocation`), shared with scripts/build-dist-tsc.mjs's
// tsc spawn — see tests/scripts/exec-isolation.test.ts for the generic
// builder's own tests and tests/scripts/build-dist-tsc.test.ts for the tsc
// call site's equivalent of this file's tests.
describe("buildEsbuildExecInvocation (#2594 review F2)", () => {
	const root = path.resolve(
		path.dirname(fileURLToPath(import.meta.url)),
		"..",
		"..",
	);

	it("spawns with cwd: root and a --prefix pointing outside root", () => {
		const execPrefix = createIsolatedExecPrefix();
		try {
			const { options, argv } = buildEsbuildExecInvocation({
				runnerCli: "/fake/npm-cli.js",
				execPrefix,
			});

			// Load-bearing: esbuild's own relative-path output depends on this
			// being root, not the prefix directory (#2594 review F1).
			expect(options.cwd).toBe(root);

			// Load-bearing: without --prefix pointed outside root, npm's tree
			// lookup falls back to walking up from cwd (root), reintroducing
			// #2590's collision.
			const prefixIndex = argv.indexOf("--prefix");
			expect(prefixIndex).toBeGreaterThanOrEqual(0);
			const prefixArg = argv[prefixIndex + 1];
			expect(prefixArg).not.toBe(root);
			expect(relativeInside(root, prefixArg ?? "")).toBeUndefined();
		} finally {
			fs.rmSync(execPrefix, { recursive: true, force: true });
		}
	});

	// #4066: both production spawns used 0.28.1 while the source lock resolved
	// 0.28.2. Read the expected version independently of the production resolver.
	it.each([
		["index", buildEsbuildExecInvocation],
		["split", buildSplitEsbuildExecInvocation],
	])(
		"installs and approves the lockfile esbuild version for the %s bundle",
		(_kind, build) => {
			const lock = JSON.parse(
				fs.readFileSync(path.join(root, "package-lock.json"), "utf8"),
			);
			const spec = `esbuild@${lock.packages["node_modules/esbuild"].version}`;
			const { argv } = build({
				runnerCli: "/fake/npm-cli.js",
				execPrefix: "/fake/empty-prefix",
			});
			expect(argv[argv.indexOf("--package") + 1]).toBe(spec);
			expect(argv.filter((arg) => arg.startsWith("--allow-scripts"))).toEqual([
				`--allow-scripts=${spec}`,
			]);
			expect(argv).toContain("esbuild");
		},
	);
});

describe("buildSplitEsbuildExecInvocation (#3219)", () => {
	const root = path.resolve(
		path.dirname(fileURLToPath(import.meta.url)),
		"..",
		"..",
	);

	it("bundles every split entry with the index bundle's isolation, externals and banner", () => {
		const execPrefix = createIsolatedExecPrefix();
		try {
			const split = buildSplitEsbuildExecInvocation({
				runnerCli: "/fake/npm-cli.js",
				execPrefix,
			});
			const index = buildEsbuildExecInvocation({
				runnerCli: "/fake/npm-cli.js",
				execPrefix,
			});
			expect(split.options.cwd).toBe(root);
			expect(split.argv[split.argv.indexOf("--prefix") + 1]).toBe(execPrefix);
			for (const [out, input] of SPLIT_ENTRIES)
				expect(split.argv).toContain(`${out}=${path.join(root, input)}`);
			expect(split.argv).toContain("--splitting");
			// Chunks at the dist/ ROOT, beside index.js: shared code's
			// import.meta.url then resolves where the single-file bundle's does.
			expect(split.argv).toContain("--chunk-names=chunk-[hash]");
			// The index bundle takes the host's copies from its entry (#6473); the
			// split entries run outside pi and keep every external.
			const externals = (argv: string[]) =>
				argv.filter((a) => a.startsWith("--external:"));
			expect(externals(split.argv)).toEqual(
				BUNDLE_EXTERNALS.map((name) => `--external:${name}`),
			);
			expect(externals(index.argv)).toEqual(
				BUNDLE_EXTERNALS.filter((name) => !(name in HOST_MODULE_SHIMS)).map(
					(name) => `--external:${name}`,
				),
			);
			expect(index.argv.filter((a) => a.startsWith("--alias:"))).toEqual(
				Object.entries(HOST_MODULE_SHIMS).map(
					([name, shim]) => `--alias:${name}=${shim}`,
				),
			);
			expect(split.argv.find((a) => a.startsWith("--banner:js="))).toContain(
				"__pilensCreateRequire",
			);
		} finally {
			fs.rmSync(execPrefix, { recursive: true, force: true });
		}
	});
});

// #6473: one non-ASCII character makes V8 hold the 7 MB core at two bytes per
// character. Recurrence prevented: an escape that changes what the code means.
describe("escapeNonAscii (#6473)", () => {
	it("keeps the meaning of regular expressions and astral characters", () => {
		const code = "const r = /^[\u2190-\u21ff\u{1F534}🔴→]$/u; // é";
		const escaped = escapeNonAscii(code);
		expect(escaped).not.toMatch(/[^\x00-\x7f]/);
		const run = (source: string) =>
			new Function(
				`${source}\nreturn ["🔴", "→", "x"].map((c) => r.test(c));`,
			)();
		expect(run(escaped)).toEqual([true, true, false]);
		expect(run(escaped)).toEqual(run(code));
	});

	it("refuses a character behind a backslash", () => {
		expect(() => escapeNonAscii("const r = /\\→/;")).toThrow(
			/non-ASCII character follows a backslash/,
		);
	});
});

// Recurrence: #6479 review F6. "Already bundled" was judged from the entry
// alone, so a core.cjs deleted beside it was never written again. The real
// scripts run in a scratch tree; only npm (tsc and esbuild) is a stand-in.
describe("bundle-dist beside a bundled entry (#6473)", () => {
	const FAKE_NPM = `
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
const write = (file, text) => {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
};
const flag = (name) => argv.find((a) => a.startsWith(name))?.slice(name.length);
if (argv.includes("tsc")) {
	write("dist/index.js", "// tsc emit\\n");
	write("dist/mcp/server.js", "// tsc emit\\n");
} else if (flag("--outdir=")) {
	write(path.join(flag("--outdir="), "workers", "w.js"), "");
	write(path.join(flag("--outdir="), "mcp", "server.js"), "// bundled\\n");
} else write(flag("--outfile="), fs.readFileSync(argv[argv.indexOf("esbuild") + 1]));
`;

	it("writes a deleted core again, from a fresh tsc emit", () => {
		const tree = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-bundle-"));
		try {
			for (const file of [
				"scripts/bundle-dist.mjs",
				"scripts/build-dist-tsc.mjs",
				"scripts/dist-entry/index.mjs",
				"scripts/lib/exec-isolation.mjs",
				"scripts/lib/host-provided-deps.mjs",
				"scripts/lib/is-main-module.mjs",
			])
				fs.cpSync(path.resolve(file), path.join(tree, file), {
					recursive: true,
				});
			const locked = { version: "1.0.0" };
			fs.writeFileSync(
				path.join(tree, "package-lock.json"),
				JSON.stringify({
					packages: {
						"node_modules/esbuild": locked,
						"node_modules/typescript": locked,
					},
				}),
			);
			const npm = path.join(tree, "npm-cli.js");
			fs.writeFileSync(npm, FAKE_NPM);
			fs.mkdirSync(path.join(tree, "dist"));
			fs.writeFileSync(path.join(tree, "dist", "index.js"), "// tsc emit\n");
			const bundle = () =>
				execFileSync(
					process.execPath,
					[path.join(tree, "scripts", "bundle-dist.mjs")],
					{
						cwd: tree,
						env: { ...process.env, npm_execpath: npm },
						stdio: "pipe",
					},
				);
			const core = path.join(tree, "dist", "core.cjs");
			bundle();
			fs.rmSync(core);
			bundle();
			// The extension, not the entry that stood in its place.
			expect(fs.readFileSync(core, "utf8")).toBe("// tsc emit\n");
			// The emit overwrote the bundled bins, so they are bundled again.
			expect(
				fs.readFileSync(path.join(tree, "dist", "mcp", "server.js"), "utf8"),
			).toBe("// bundled\n");
		} finally {
			fs.rmSync(tree, { recursive: true, force: true });
		}
	});
});
