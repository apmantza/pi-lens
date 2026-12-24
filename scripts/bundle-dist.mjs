#!/usr/bin/env node
/**
 * Bundle the compiled extension (`dist/index.js`) into a single self-contained
 * file, `dist/core.cjs`, inlining pure-JS runtime dependencies, and put the small
 * entry that loads it (`scripts/dist-entry/index.mjs`) at `dist/index.js`.
 *
 * WHY AN ENTRY AND A CORE (#6473)
 * An installed pi-lens has no copy of the host's `typebox` and
 * `@earendil-works/pi-tui`, so Node cannot load a file that imports them and
 * pi's loader (jiti) runs Babel over it instead. With the whole bundle in that
 * file, the first start after an install took 7 to 9 s and 1.2 GB. The entry
 * keeps those imports, so the loader transforms only the entry; the core has no
 * unresolvable import, and Node loads it. It is CommonJS because Node caches an
 * ES module by URL for the life of the process, which would keep the old code
 * after `/reload`; a CommonJS module can be dropped from `require.cache`. It is
 * ASCII because one other character makes V8 store the whole source at two bytes
 * per character. It is not minified: stack traces in bug reports stay readable.
 *
 * WHY THIS EXISTS
 * pi ships as a `bun build --compile` single-file executable and loads
 * extensions inside that embedded runtime. That runtime's module resolver does
 * not traverse an extension's on-disk `node_modules` for a BARE specifier (e.g.
 * `import "minimatch"`), so analyzers that transitively import third-party deps
 * (minimatch via `file-utils.js` -> jscpd/todo/complexity) fail to load
 * ("Cannot find package 'minimatch' …") and drop to degraded mode. Bundling
 * inlines those deps so the extension imports nothing by bare specifier at load
 * time. Runs after `tsc` (build:dist) has produced `dist/`.
 *
 * THE COMMANDS HAVE NO HOST (#6480)
 *   The split entries (bins, workers, installer probe) run as Node processes or
 *   worker threads of their own, so their bundle inlines the host packages it
 *   reaches. The extension core does not: it takes them from pi (#335).
 *
 * KEPT EXTERNAL (not inlined, from the core)
 *   The list lives in ./lib/host-provided-deps.mjs, which is also what
 *   package.json's dependency shape and tests/packaging.test.ts are pinned to
 *   (#1926). Two reasons a package is external:
 *   - Host-provided: pi resolves it from its own embedded runtime, so the
 *     extension must NOT declare it as a runtime dependency.
 *   - Native addon / wasm loaded lazily by absolute path at call time.
 *   node: builtins are external by default.
 *
 * esbuild is run through `npm exec` (resolved from npm's own CLI so there is no
 * npx `.cmd` shim and no shell), the same resolve-your-own-toolchain approach
 * build:dist uses for tsc (#437): esbuild installs into npm's cache, never the
 * project tree, so this adds no dependency and works under a from-source
 * `--omit=dev` install where project devDeps are absent. A Bun `git:` install
 * runs this with `npm_execpath` set to Bun, and then esbuild runs through
 * `bun x --package` instead (#6193); any other runner is refused
 * (`buildIsolatedExecInvocation` in scripts/lib/exec-isolation.mjs).
 *
 * WHY `--prefix` AND NOT A DIFFERENT `cwd` (#2590, #2594 review F1)
 * The isolation mechanism (`npm exec --package` resolves against the WHOLE
 * project dependency tree unless steered elsewhere) is shared with
 * `scripts/build-dist-tsc.mjs`'s tsc spawn (#2593) — see
 * scripts/lib/exec-isolation.mjs for the full mechanism writeup and both
 * call sites' shared builder.
 *
 * A first attempt at this fix moved the spawn's `cwd` to a temp directory,
 * which also moves npm's `runPath` (it defaults to `process.cwd()`) — but
 * esbuild bakes its bundled-module-path banner COMMENTS relative to ITS OWN
 * cwd, so that shipped a `dist/index.js` with hundreds of machine- and
 * worktree-specific relative paths (`// ../../home/<user>/...`) baked into
 * it, a different artifact than master's (see tests/packaging.test.ts's
 * "bakes no user-profile absolute path into the bundle").
 *
 * The actual fix: keep the spawn's `cwd` (and therefore `runPath`) at
 * `root`, and pass `--prefix <freshly created empty temp dir>` on the npm
 * CLI invocation instead (see scripts/lib/exec-isolation.mjs). `distEntry`
 * and the esbuild `--outfile` are both already absolute paths, so nothing
 * about esbuild's OUTPUT changes; the fix touches only what npm's exec
 * resolution can see, never what esbuild itself runs from.
 *
 * USAGE
 *   node scripts/bundle-dist.mjs   # invoked by `npm run bundle:dist`
 */
import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildIsolatedExecInvocation,
	createIsolatedExecPrefix,
	readLockedToolVersion,
} from "./lib/exec-isolation.mjs";
import {
	BUNDLE_EXTERNALS,
	HOST_PROVIDED_RUNTIME_PACKAGES,
} from "./lib/host-provided-deps.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ESBUILD_VERSION = readLockedToolVersion({ root, packageName: "esbuild" });
const distEntry = path.join(root, "dist", "index.js");
const distCore = path.join(root, "dist", "core.cjs");
const entrySource = path.join(root, "scripts", "dist-entry", "index.mjs");
const tmpOut = path.join(root, "dist", "core.bundled.cjs");
const splitOutDir = path.join(root, "dist", ".bundle-split");

/**
 * #3219: every OTHER runtime entry the package ships, as esbuild
 * `out=in` pairs (output path relative to dist/, input tsc emit). Before
 * #3219 these ran from the unbundled tsc tree, so the tarball carried
 * dist/clients/** and dist/tools/** (~8 MB, the same code as the bundle) just
 * for them. The three bins, the MCP fresh-analysis worker that mcp/server.js
 * spawns by path (`<server dir>/worker.js`), the two persist worker threads
 * the extension starts with `new Worker(path)`, and the installer registry
 * the shipped self-test probes.
 *
 * Chunk layout, measured on this build: these share esbuild chunks
 * (4.13 MB, 126 files) and dist/core.cjs stays ONE self-contained file
 * (4.97 MB when measured). Splitting the core into the same chunks would save
 * another ~4 MB (4.93 MB for all seven) but would make pi load ~130 files at
 * session start. Chunks are written at the dist/ ROOT (`chunk-<hash>.js`),
 * beside index.js, so `import.meta.url` inside shared
 * code resolves to the same directory it does in the single-file bundle.
 */
export const SPLIT_ENTRIES = [
	["mcp/cli", "dist/mcp/cli.js"],
	["mcp/server", "dist/mcp/server.js"],
	["mcp/analyze-cli", "dist/mcp/analyze-cli.js"],
	["mcp/worker", "dist/mcp/worker.js"],
	[
		"workers/project-snapshot-persist-worker",
		"dist/clients/project-snapshot-persist-worker.js",
	],
	[
		"workers/review-graph-persist-worker",
		"dist/clients/review-graph/persist-worker.js",
	],
	// The installer registry (TOOLS, ensureTool, …) as a bundled module with
	// its exports kept, for scripts/install-selftest.mjs and the release-QA
	// install smoke (smoke-tools.mjs --installer-root), which read it from an
	// INSTALLED package where dist/clients/ no longer exists.
	["probes/installer", "dist/clients/installer/index.js"],
];

// Packages the bundle must NOT inline: host-provided ones resolve from pi's
// embedded runtime; native/wasm ones are dynamic-imported by absolute path.
// Single source of truth — see ./lib/host-provided-deps.mjs (#1926).
const EXTERNAL = BUNDLE_EXTERNALS;

// esbuild's ESM output wraps bundled CommonJS modules (e.g. vscode-jsonrpc) in a
// shim that throws on any dynamic require(); a pure-ESM Node process has no
// ambient require. Prepend a real one so those bundled CJS deps resolve at load.
const REQUIRE_BANNER =
	'import { createRequire as __pilensCreateRequire } from "node:module"; const require = __pilensCreateRequire(import.meta.url);';

// The core exports one function: called with the host modules, it runs the bundle
// and returns its exports. The parentheses make V8 compile the body once instead
// of scanning it first. CommonJS has no `import.meta.url`, and the core's many
// users of it (worker, grammar, rule and package-root paths) must see the
// entry's URL, as they did while the bundle was dist/index.js itself. The
// directive comes first because esbuild's own ends up inside the function, where
// a statement precedes it and it means nothing.
const CORE_BANNER =
	'"use strict"; const __piLensEntryUrl = require("node:url").pathToFileURL(require("node:path").join(__dirname, "index.js")).href; module.exports = (function (__piLensHostModules) { const module = { exports: {} };';
const CORE_FOOTER = "return module.exports; });";

/**
 * The host-provided packages the core value-imports, each replaced by a module
 * that reads the copy the entry hands over (scripts/dist-entry/index.mjs).
 */
export const HOST_MODULE_SHIMS = Object.freeze({
	typebox: "./scripts/dist-entry/typebox.cjs",
	"@earendil-works/pi-tui": "./scripts/dist-entry/pi-tui.cjs",
});

/**
 * Write every non-ASCII character as a `\uXXXX` escape. esbuild already escapes
 * string literals, so what is left is in comments and regular expressions, where
 * the escape means the same (a surrogate pair reads as one code point under the
 * `u` flag). A character behind a backslash would become an escaped backslash
 * and the text `uXXXX`, so that input is refused. A tagged template would see
 * the escape in `raw`; the only tag in this tree that reads it is `String.raw`
 * building a RegExp, where the escape again means the same.
 *
 * @param {string} code
 * @returns {string}
 */
export function escapeNonAscii(code) {
	const behindBackslash = /\\[\u0080-\uffff]/.exec(code);
	if (behindBackslash) {
		const at = behindBackslash.index;
		throw new Error(
			`a non-ASCII character follows a backslash at offset ${at}: ${JSON.stringify(code.slice(Math.max(0, at - 40), at + 10))}`,
		);
	}
	return code.replace(
		/[\u0080-\uffff]/g,
		(unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

// The runner that ran `bundle:dist`: npm's CLI, or Bun's binary when Bun ran
// the install (#6193). Running esbuild through `node <npm-cli> exec` (rather
// than the `npx`/`npx.cmd` shim), or through the Bun binary itself, keeps the
// spawn shell-free and cross-platform, so args are never re-parsed by a shell.
const runnerCli = process.env.npm_execpath;

/**
 * Build the argv + spawn options for the esbuild `npm exec` invocation.
 * Pure and side-effect-free (takes the prefix directory as an input rather
 * than creating one) so a test can pin the exact production shape without
 * spawning anything — see tests/scripts/bundle-dist.test.ts (#2594 review
 * F2: a test that only checked the prefix resolver in isolation would stay
 * green even if the call site stopped using its result).
 *
 * `cwd: root` is load-bearing — see the header comment — and asserted
 * directly, not inferred from the absence of a `cwd` override. The actual
 * argv-building is the shared `buildIsolatedExecInvocation` (#2593; also
 * used by scripts/build-dist-tsc.mjs) — see scripts/lib/exec-isolation.mjs.
 *
 * @param {{ runnerCli: string | undefined, execPrefix: string }} args
 * @returns {{ command: string, argv: string[], options: { cwd: string, stdio: "inherit" } }}
 */
export function buildEsbuildExecInvocation({
	runnerCli: runnerCliPath,
	execPrefix,
}) {
	return buildIsolatedExecInvocation({
		runnerCli: runnerCliPath,
		execPrefix,
		cwd: root,
		packageSpec: `esbuild@${ESBUILD_VERSION}`,
		execArgv: [
			"esbuild",
			distEntry,
			"--bundle",
			"--platform=node",
			"--format=cjs",
			...EXTERNAL.filter((name) => !(name in HOST_MODULE_SHIMS)).map(
				(name) => `--external:${name}`,
			),
			...Object.entries(HOST_MODULE_SHIMS).map(
				([name, shim]) => `--alias:${name}=${shim}`,
			),
			"--define:import.meta.url=__piLensEntryUrl",
			`--banner:js=${CORE_BANNER}`,
			`--footer:js=${CORE_FOOTER}`,
			`--outfile=${tmpOut}`,
		],
	});
}

/**
 * #6480: the split entries run with no pi behind them, so nothing supplies the
 * host packages they import; the split bundle carries the ones this tree has
 * installed. A `git:` install has neither (`npm install --omit=dev`), and its
 * build keeps them external instead of failing on a missing package.
 *
 * @param {string} [dir]
 * @returns {string[]}
 */
export function installedHostPackages(dir = root) {
	return HOST_PROVIDED_RUNTIME_PACKAGES.filter((name) =>
		existsSync(path.join(dir, "node_modules", name, "package.json")),
	);
}

/**
 * #3219: the esbuild invocation for {@link SPLIT_ENTRIES}. Same isolation,
 * require banner as the index bundle; the externals are the same less
 * {@link installedHostPackages}. `--splitting` writes the
 * shared code once as `chunk-<hash>.js`. Output goes to a staging directory
 * because esbuild refuses to overwrite its own inputs (the bins are bundled
 * over their tsc emit).
 *
 * @param {{ runnerCli: string | undefined, execPrefix: string, inline?: string[] }} args
 */
export function buildSplitEsbuildExecInvocation({
	runnerCli: runnerCliPath,
	execPrefix,
	inline = installedHostPackages(),
}) {
	return buildIsolatedExecInvocation({
		runnerCli: runnerCliPath,
		execPrefix,
		cwd: root,
		packageSpec: `esbuild@${ESBUILD_VERSION}`,
		execArgv: [
			"esbuild",
			...SPLIT_ENTRIES.map(
				([out, input]) => `${out}=${path.join(root, input)}`,
			),
			"--bundle",
			"--platform=node",
			"--format=esm",
			"--splitting",
			"--chunk-names=chunk-[hash]",
			...EXTERNAL.filter((name) => !inline.includes(name)).map(
				(name) => `--external:${name}`,
			),
			`--banner:js=${REQUIRE_BANNER}`,
			`--outdir=${splitOutDir}`,
		],
	});
}

/** Run one isolated esbuild invocation; returns false (after logging) on failure. */
function runEsbuild(build) {
	// mkdtempSync runs inside the try so a TMPDIR failure surfaces through the
	// existing "[bundle] esbuild failed: …" message rather than an uncaught
	// stack trace (#2594 review F3). No retry/fallback: there is no recorded
	// recurrence of mkdtemp failing here, so none is built for it.
	let execPrefix;
	try {
		execPrefix = createIsolatedExecPrefix();
		const { command, argv, options } = build({ runnerCli, execPrefix });
		execFileSync(command, argv, options);
		return true;
	} catch (err) {
		console.error(`[bundle] esbuild failed: ${err?.message ?? err}`);
		return false;
	} finally {
		// Tidiness, not correctness: npm's own package cache lives under npm's
		// cache dir, not this directory, so nothing load-bearing is left behind
		// here either way — but don't leak temp directories on every build.
		if (execPrefix) {
			rmSync(execPrefix, { recursive: true, force: true });
		}
	}
}

export function main() {
	if (!existsSync(distEntry)) {
		console.error(
			`[bundle] ${distEntry} not found — run build:dist (tsc) first.`,
		);
		process.exit(1);
	}
	// Idempotency guard: this step replaces the tsc emit at dist/index.js with the
	// entry, so a second standalone `npm run bundle:dist` (without build:dist's
	// fresh emit) would bundle the entry as if it were the extension. The two are
	// told apart by the entry's own first line.
	const entry = readFileSync(entrySource, "utf8");
	const entryMark = entry.slice(0, entry.indexOf("\n"));
	if (readFileSync(distEntry, "utf8").startsWith(entryMark)) {
		console.error(
			"[bundle] dist/index.js is already bundled — skipping (run build:dist for a fresh emit).",
		);
		process.exit(0);
	}
	// #3219: the split entries first. They read the tsc emit of the bins and
	// workers, so this must run before anything overwrites dist/mcp/*.js; a
	// previous partial run is detected by dist/workers/ and not re-bundled.
	if (!existsSync(path.join(root, "dist", "workers"))) {
		rmSync(splitOutDir, { recursive: true, force: true });
		if (!runEsbuild(buildSplitEsbuildExecInvocation)) process.exit(1);
		cpSync(splitOutDir, path.join(root, "dist"), { recursive: true });
		rmSync(splitOutDir, { recursive: true, force: true });
		console.error(
			`[bundle] wrote ${SPLIT_ENTRIES.length} split entries and their shared chunks`,
		);
	}

	if (!runEsbuild(buildEsbuildExecInvocation)) process.exit(1);

	// The core first, the entry last: an interrupted run leaves the tsc emit at
	// dist/index.js, so the next run bundles again.
	writeFileSync(tmpOut, escapeNonAscii(readFileSync(tmpOut, "utf8")));
	renameSync(tmpOut, distCore);
	writeFileSync(distEntry, entry);
	console.error(
		`[bundle] wrote self-contained ${path.relative(root, distCore)} and its entry ${path.relative(root, distEntry)}`,
	);
}

if (isMainModule(import.meta.url)) {
	main();
}
