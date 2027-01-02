/**
 * #5408 census: a dispatch runner may not read the filesystem, or climb a
 * directory tree, to decide whether a tool is configured. That question is
 * `clients/tool-config-presence.ts`'s. A runner module that imports `fs`, a
 * walker, a tool-policy finder, `readFileContent`, or any module the detector
 * has not been told about must have a row below with the reason; a new one reds, and so does a row whose module stopped being a
 * member (the table only shrinks).
 *
 * Recurrence this guards: detekt's runner checked only its cwd while the
 * policy walked up, and tflint's runner stopped before `$HOME` while the
 * policy did not (#5408 divergences 1 and 3); five runners hand-rolled a check
 * the shared helpers already expressed (credo, elixir-check, shfmt, detekt,
 * tflint). Each was a runner reading config on its own.
 *
 * The detector is `tests/support/runner-config-read-scan.ts` (STATE TABLE in
 * its header). Plants below cover an alias, an indirect call, a value
 * reached through another binding, and the forms #5414 review planted past r1
 * (`readFileContent`, an aliased tool-policy finder, `import = require`,
 * `process` and `require` aliases).
 *
 * The second half (#5830) is the same question for a runner's SKIP gates: a
 * runner that can skip a file for project state (a lint policy, an opt-in left
 * off, missing config) must declare the predicate `effective_config` asks, or
 * the report names it `selected` while `run()` skips it. Recurrence: oxlint,
 * biome-check-json and ktlint (#5836), trivy-config and helm-render (#5830
 * remainder), found one report at a time because nothing scanned the runners'
 * gates. Detector: `tests/support/runner-skip-gate-scan.ts` (STATE TABLE in its
 * header).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { assertNonEmptyScan, listSourceFiles } from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";
import { configReadReasons } from "../support/runner-config-read-scan.js";
import {
	requiredPredicates,
	type SkipGateScan,
	skipGateScan,
} from "../support/runner-skip-gate-scan.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const RUNNERS_ROOT = path.join(REPO_ROOT, "clients/dispatch/runners");

/**
 * Runner modules that touch the filesystem or a walker, with the reason.
 * `not config:` rows read the edited file, a tool binary, a build output, a
 * temp file or locate the target the tool is pointed at (a chart directory, a
 * solution file, a classes directory) and never decide "is this tool
 * configured". A `remainder:` row would decide a config and owe a move onto the
 * seam; none is left (#5408 slice 2), and the pattern below still admits one
 * for a future runner that cannot move at once.
 */
const MEMBERS: Readonly<Record<string, string>> = {
	"fact-rules.ts":
		"not config: asks the own rules' size limit about the edited file (#6911)",
	"tree-sitter.ts":
		"not config: asks the own rules' size limit about the edited file (#6911)",
	"htmlhint.ts": "not config: reads the edited file's content",
	"ktlint.ts":
		"not config: reads the .editorconfig text for the word ktlint, on the presence seam's climb: whether a second question is worth a spawn (#6735)",
	"utils/tool-failure.ts":
		"not config: hashes the config file a tool named, so a changed one is told again (#6735)",
	"javac.ts":
		"not config: creates and removes the compile output folder under the scanner temp root (#6584); its descriptor question stays on the seam",
	"lsp.ts":
		"not config: readFileContent of the edited file; detectPythonTargetVersion reads the target version, not a tool's config",
	"ast-grep-napi.ts": "not config: reads the edited file's content and stat",
	"cpp-check.ts": "not config: reads the edited file's content",
	"cue-vet.ts": "not config: reads the edited file's content",
	"dotnet-build.ts":
		"not config: readdirSync(cwd) finds the .sln/.csproj the build is pointed at (a target locator, nothing to run without one)",
	"elixir-check.ts": "not config: mkdirSync of the compile output directory",
	"helm-lint.ts":
		"not config: Chart.yaml via findNearestDirWithMarker locates the chart directory the tool is run in (a target locator)",
	"helm-render.ts":
		"not config: Chart.yaml via findNearestDirWithMarker locates the chart directory, plus the chart-tree readdir (a target locator)",
	"psscriptanalyzer.ts": "not config: writes and removes a temp script",
	"rust-clippy.ts":
		"not config: reads rustc's dep-info beside cargo's artifacts to learn whether the edited file was compiled (#6733)",
	"spotbugs.ts":
		"not config: compiled-classes dir discovery by readdirSync (a build artifact the scan is pointed at)",
	"trivy-config.ts": "not config: reads the edited file's content",
	"utils.ts": "not config: reads the edited file's content",
	"utils/candidate-probe.ts": "not config: tool binary candidate probe",
	"utils/ignore-anchor.ts":
		"not config: reads the config file the config seam already found, only to anchor its ignore globs at the project root, and writes and removes the generated copy in a scratch directory (#5594)",
	"utils/read-only-check.ts":
		"not config: locates the tool's own package.json beside the command or in the managed tools tree (#5310)",
	"utils/runner-helpers.ts": "not config: tool binary availability probe",
	"yaml-rule-parser.ts": "not config: reads ast-grep rule files",
};

async function liveMembers(): Promise<string[]> {
	const files = listSourceFiles(
		path.join(REPO_ROOT, "clients/dispatch/runners"),
		{
			extensions: [".ts"],
			skipTests: true,
		},
	);
	assertNonEmptyScan("runner modules", files.length, 40);
	const members: string[] = [];
	for (const file of files) {
		// One parse per turn (AGENTS.md shape 81): 60+ synchronous parses starve the loop.
		await new Promise<void>((resolve) => setImmediate(resolve));
		const relative = path
			.relative(RUNNERS_ROOT, file)
			.split(path.sep)
			.join("/");
		if (configReadReasons(fs.readFileSync(file, "utf8"), relative).length > 0) {
			members.push(relative);
		}
	}
	return members.sort();
}

describe("runner config-read census (#5408)", () => {
	it(
		"every runner module that reads the filesystem or climbs has a row, and every row is live",
		async () => {
			expect(await liveMembers()).toEqual(Object.keys(MEMBERS).sort());
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("every row states whether it decides config", () => {
		for (const [file, reason] of Object.entries(MEMBERS)) {
			expect(reason, file).toMatch(/^(not config|remainder): .{12,}/);
		}
	});

	it("the runners moved onto the seam are off the table", () => {
		for (const file of [
			"detekt.ts",
			"tflint.ts",
			"credo.ts",
			"shfmt.ts",
			"biome-check.ts",
			"eslint.ts",
			"golangci-lint.ts",
			"markdownlint.ts",
			"mypy.ts",
			"oxlint.ts",
			"phpstan.ts",
			"ruff.ts",
			"shellcheck.ts",
			"sqlfluff.ts",
			"stylelint.ts",
			"vale.ts",
			"yamllint.ts",
		]) {
			expect(Object.keys(MEMBERS), file).not.toContain(file);
		}
	});
});

describe("runner config-read detector: plants it was not designed around", () => {
	const flagged = (source: string, file?: string) =>
		configReadReasons(source, file).length > 0;

	it("flags a direct fs import and a named walker import", () => {
		expect(flagged('import * as fs from "node:fs";')).toBe(true);
		expect(flagged('import { existsSync } from "fs";')).toBe(true);
		expect(
			flagged('import { findNearestContaining } from "../../path-utils.js";'),
		).toBe(true);
	});

	it("flags an ALIASED walker import by the imported name", () => {
		expect(
			flagged('import { walkUpDirs as climb } from "../../path-utils.js";'),
		).toBe(true);
		expect(
			flagged(
				'import { findNearestDirWithAnyBasename as f } from "../../workspace-topology.js";',
			),
		).toBe(true);
	});

	it("flags an INDIRECT call: require, dynamic import, builtin module, createRequire", () => {
		expect(flagged('const fs = require("node:fs");')).toBe(true);
		expect(flagged('const fs = await import("node:fs/promises");')).toBe(true);
		expect(flagged('const fs = process.getBuiltinModule("fs");')).toBe(true);
		expect(flagged('import { createRequire } from "node:module";')).toBe(true);
	});

	it("flags a value reached through ANOTHER BINDING: namespace, default, re-export, variable specifier", () => {
		expect(flagged('import * as pu from "../../path-utils.js";')).toBe(true);
		expect(flagged('import pu from "../../path-utils.js";')).toBe(true);
		expect(flagged('export * from "../../path-utils.js";')).toBe(true);
		expect(
			flagged('const name = "node:fs"; const fs = await import(name);'),
		).toBe(true);
		expect(flagged("const fs = await import(`node:${'fs'}`);")).toBe(true);
	});

	it("flags what #5414 review planted: readFileContent, an aliased tool-policy finder, import-equals, builtin aliases", () => {
		// Recurrence: r1 admitted any module it did not list, so a runner that
		// read config through `./utils.js` or `hasPrettierConfig as cfg` stayed
		// green (Tests 9 passed) beside the `process.getBuiltinModule` alias.
		expect(flagged('import { readFileContent } from "./utils.js";')).toBe(true);
		expect(
			flagged(
				'import { hasPrettierConfig as cfg } from "../../tool-policy.js";',
			),
		).toBe(true);
		expect(flagged('import * as tp from "../../tool-policy.js";')).toBe(true);
		expect(flagged('import fs = require("node:fs");')).toBe(true);
		expect(
			flagged('const load = process.getBuiltinModule; const fs = load("fs");'),
		).toBe(true);
		expect(flagged('const r = require; const fs = r("node:fs");')).toBe(true);
		expect(flagged('const g = process["getBuiltinModule"];')).toBe(true);
		expect(flagged("const p = process; p.getBuiltinModule('fs');")).toBe(true);
		expect(flagged("const { getBuiltinModule } = process;")).toBe(true);
		expect(flagged("const fs = globalThis.process;")).toBe(true);
		// A property of process that is not on the short list reaches fs too.
		expect(flagged('const b = process.binding("fs");')).toBe(true);
		expect(flagged("const r = process.mainModule?.require;")).toBe(true);
	});

	// #5888 F4: the config-read scan kept its own enumerated host check, a
	// text regex for `import type` and raw quote stripping, so each of these
	// returned no reason while the skip-gate scan refused the same form.
	it.each([
		['module.require("node:fs");'],
		['eval("x");'],
		['new Function("return 1")();'],
		['import type from "node:fs";'],
		['import { readFileContent } from "./ut\\x69ls.js";'],
		['import { type as t } from "../../path-utils.js";'],
	])("flags a reach the skip-gate scan refuses: %s", (source) => {
		expect(flagged(source)).toBe(true);
	});

	it("reads an imported name by its decoded value (#5888 F4)", () => {
		expect(
			flagged('import { "pathsEqual" as same } from "../../path-utils.js";'),
		).toBe(false);
	});

	it("admits the config-args and target builders and refuses the retired finders", () => {
		// Recurrence: #5408 slice 2 moved every policy-owned finder onto the seam.
		// The builders stay in tool-policy and only build argv; a finder name
		// that no longer exists, or a namespace/default reach to the module, is
		// still a member, so a runner cannot read config through them again.
		for (const name of [
			"ruffConfigArgs",
			"biomeConfigArgs",
			"markdownlintConfigArgs",
			// #5544 round 2: the shared file-argument builder, so the lint runner and
			// the autofix stage both reach it and neither re-derives the spelling.
			"optionSafeTargetArg",
			// #6815: a pure predicate on a rule code, asked by ruff's parser.
			"ruffBundledCodeMayBlock",
		]) {
			expect(
				flagged(`import { ${name} } from "../../tool-policy.js";`),
				name,
			).toBe(false);
			expect(
				flagged(`import { ${name} as args } from "../../tool-policy.js";`),
				`${name} aliased`,
			).toBe(false);
		}
		for (const name of [
			"hasEslintConfig",
			"hasStylelintConfig",
			"hasMypyConfig",
		]) {
			expect(
				flagged(`import { ${name} } from "../../tool-policy.js";`),
				name,
			).toBe(true);
		}
		expect(flagged('import * as policy from "../../tool-policy.js";')).toBe(
			true,
		);
		expect(flagged('export * from "../../tool-policy.js";')).toBe(true);
		// Indirect reach to the same module: require and dynamic import.
		expect(flagged('const tp = require("../../tool-policy.js");')).toBe(true);
		expect(flagged('const tp = await import("../../tool-policy.js");')).toBe(
			true,
		);
	});

	it("flags a module it was never told about, and admits one it was", () => {
		expect(
			flagged('import { findConfig } from "../../brand-new-finder.js";'),
		).toBe(true);
		expect(flagged('import { Thing } from "some-npm-package";')).toBe(true);
		expect(flagged('import { x } from "../../../tools/other.js";')).toBe(true);
		expect(
			flagged('import { getLinterPolicyForCwd } from "../../tool-policy.js";'),
		).toBe(false);
		expect(
			flagged('import { safeSpawnAsync } from "../../safe-spawn.js";'),
		).toBe(false);
		expect(flagged('import { x } from "../types.js";', "utils/y.ts")).toBe(
			false,
		);
		expect(
			flagged("const cwd = process.cwd(); const e = process.env.HOME;"),
		).toBe(false);
	});

	it("admits pure path helpers, type imports and unrelated modules", () => {
		expect(
			flagged('import { pathsEqual, toPosix } from "../../path-utils.js";'),
		).toBe(false);
		expect(
			flagged('import type { WalkUpDirsOptions } from "../../path-utils.js";'),
		).toBe(false);
		expect(
			flagged(
				'import { type WalkUpDirsOptions, pathsEqual } from "../../path-utils.js";',
			),
		).toBe(false);
		expect(flagged('import * as path from "node:path";')).toBe(false);
		expect(
			flagged(
				'import { findToolConfig } from "../../tool-config-presence.js";',
			),
		).toBe(false);
	});

	it("reads code, not prose: a comment or string naming node:fs is not a hit", () => {
		expect(flagged('// import * as fs from "node:fs";\nconst a = 1;')).toBe(
			false,
		);
		expect(flagged("const msg = \"import fs from 'node:fs'\";")).toBe(false);
	});
});

/**
 * Runner-directory modules whose scan reports a form no predicate can answer,
 * one row per module. `mutes` names the exact unresolved labels (or gate
 * reasons) the row silences, and `reason` says why no project gate flows
 * through them. Every other gate reason the module spells still owes its
 * predicate: a whole-module row silenced detekt's and phpstan's
 * `not-configured` (#5875 F7). The table only shrinks: a muted form the scan
 * no longer reports, or a row its module passes without, fails.
 */
const GATE_EXEMPT: Readonly<
	Record<string, { readonly mutes: readonly string[]; readonly reason: string }>
> = {
	"ast-grep-napi.ts": {
		mutes: [
			"`Object.fromEntries`",
			"a computed member in `assignment_expression.left`",
		],
		reason:
			"not a project gate: `bySeverity[d.severity]` counts diagnostics by severity and `Object.fromEntries` builds the latency row's per-language rule counts; neither writes a runner result",
	},
	"detekt.ts": {
		mutes: [
			"a computed member in `assignment_expression.left`",
			"a computed member in `augmented_assignment_expression.left`",
		],
		reason:
			"not a project gate: `place()[key] =`, `overlay[name] ??=` and `set[ruleName] ??=` build the detekt overlay rule map keyed by config names; its `not-configured` still owes requiresConfig",
	},
	"lsp.ts": {
		mutes: ["`skipReason` named outside an object-literal key"],
		reason:
			"not a project gate: it reads the touch's own decline of a file outside every registered session root (#6105) and returns the literal `outside-project-root`; the session's roots decide it, no project config",
	},
	"phpstan.ts": {
		mutes: ["a computed member in `assignment_expression.left`"],
		reason:
			"not a project gate: `lists[name] =` writes an excludePaths list keyed by a config name; its `not-configured` still owes requiresConfig",
	},
	"shfmt.ts": {
		mutes: ["not-configured"],
		reason:
			"not askable: `not-configured` is returned after the spawn, when shfmt exited 1 on this file's own bytes and .editorconfig is absent; no project state alone decides it",
	},
	"utils/runner-helpers.ts": {
		mutes: ["`skipped(...)` with a reason that is not a literal"],
		reason:
			"not a project gate: toolAbsentSkip picks between the two tool-state reasons `install-disabled` and `not-installed`; its computed argument can name nothing else",
	},
};

type RunnerModule = {
	readonly scan: SkipGateScan;
	readonly definition: Record<string, unknown> | undefined;
};

/** The predicates a module's definition lacks once `mutes` leave its scan. */
function missingPredicates(
	{ scan, definition }: RunnerModule,
	mutes: readonly string[],
): string[] {
	const required = requiredPredicates({
		reasons: scan.reasons.filter((reason) => !mutes.includes(reason)),
		unresolved: scan.unresolved.filter((form) => !mutes.includes(form)),
	});
	const isRunner = typeof definition?.run === "function";
	return required.filter(
		(predicate) => !isRunner || typeof definition?.[predicate] !== "function",
	);
}

/** Every runner module whose scan requires a predicate, with its definition. */
async function gatedModules(): Promise<Map<string, RunnerModule>> {
	const files = listSourceFiles(RUNNERS_ROOT, {
		extensions: [".ts"],
		skipTests: true,
	});
	assertNonEmptyScan("runner modules", files.length, 40);
	const modules = new Map<string, RunnerModule>();
	for (const file of files) {
		await new Promise<void>((resolve) => setImmediate(resolve));
		const relative = path
			.relative(RUNNERS_ROOT, file)
			.split(path.sep)
			.join("/");
		const scan = skipGateScan(fs.readFileSync(file, "utf8"));
		if (requiredPredicates(scan).length === 0) continue;
		const mod = (await import(/* @vite-ignore */ file)) as {
			default?: Record<string, unknown>;
		};
		modules.set(relative, { scan, definition: mod.default });
	}
	return modules;
}

describe("runner skip-gate census (#5830)", () => {
	it(
		"every runner that can skip a file for project state declares the predicate the report asks",
		async () => {
			const failures: Record<string, string[]> = {};
			for (const [file, module] of await gatedModules()) {
				const missing = missingPredicates(
					module,
					GATE_EXEMPT[file]?.mutes ?? [],
				);
				if (missing.length > 0) failures[file] = missing;
			}
			expect(failures).toEqual({});
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"every exemption row mutes only forms its module still reports, and its module fails without it",
		async () => {
			const modules = await gatedModules();
			for (const [file, row] of Object.entries(GATE_EXEMPT)) {
				const module = modules.get(file);
				expect(module, `${file}: stale row, nothing to mute`).toBeDefined();
				if (!module) continue;
				const reported = [...module.scan.reasons, ...module.scan.unresolved];
				for (const form of row.mutes) {
					expect(reported, `${file}: stale mute`).toContain(form);
				}
				expect(missingPredicates(module, []), file).not.toEqual([]);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// #5875 F7: the detekt and phpstan rows read "spells no gate reason" and
	// muted the whole module, so deleting either `requiresConfig` stayed green.
	it(
		"a row mutes its forms, never the module's gate reasons: detekt and phpstan still owe requiresConfig",
		async () => {
			const modules = await gatedModules();
			for (const file of ["detekt.ts", "phpstan.ts"]) {
				const module = modules.get(file);
				expect(module?.scan.reasons, file).toEqual(["not-configured"]);
				if (!module) continue;
				const withoutPredicate = {
					scan: module.scan,
					definition: { ...module.definition, requiresConfig: undefined },
				};
				expect(
					missingPredicates(withoutPredicate, GATE_EXEMPT[file]?.mutes ?? []),
					file,
				).toEqual(["requiresConfig"]);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("every exemption row states why the gate cannot be asked", () => {
		for (const [file, row] of Object.entries(GATE_EXEMPT)) {
			expect(row.reason, file).toMatch(
				/^(not askable|not a project gate): .{12,}/,
			);
			expect(row.mutes.length, file).toBeGreaterThan(0);
		}
	});
});

describe("runner skip-gate detector: fails closed on every form it does not admit (#5830)", () => {
	// Every plant's other names come from a relative module, so a plant reds
	// for its own form and never for an undeclared name.
	const prelude =
		'import { pick, base, ctx, o, k, n, run, result, xs, i, f } from "./fixture.js";\n';
	const helper = 'import { skipped } from "../types.js";\n';
	const scan = (body: string) => skipGateScan(prelude + body);

	it("reads each gate reason, in any position and any escape spelling", () => {
		const gated = (body: string) => requiredPredicates(scan(body));
		expect(gated(helper + 'return skipped("not-preferred");')).toEqual([
			"policySkip",
		]);
		expect(gated(helper + 'return skipped("not-configured");')).toEqual([
			"requiresConfig",
		]);
		expect(gated('const r = { skipReason: "not-enabled" };')).toEqual([
			"policySkip",
		]);
		expect(gated("const r = `not-preferred`;")).toEqual(["policySkip"]);
		expect(
			gated(
				'type R = Extract<RunnerSkipReason, "configured-non-biome-linter">;',
			),
		).toEqual(["policySkip"]);
		// #5888 CR2: `requiredPredicates` also says policySkip for an unresolved
		// form, so the escape is asserted on the scan itself.
		expect(scan(helper + 'return skipped("not-\\x65nabled");')).toEqual({
			reasons: ["not-enabled"],
			unresolved: [],
		});
		expect(scan('const r = "not-configure\\u{64}";')).toEqual({
			reasons: ["not-configured"],
			unresolved: [],
		});
	});

	// Recurrence: the enumerating scanner passed each spelling a review planted
	// past it: #5875 r1 F4 (`__require`) and F5 (`o[key] =`), then r2 F6
	// (createRequire, `r = require`, bind, holders) and F10 (`??=`,
	// destructuring, defineProperty, fromEntries). Each row must red for its
	// own form; the label is the census's mute key.
	const REFUSED: ReadonlyArray<{ name: string; body: string; label: string }> =
		[
			{
				name: "createRequire(import.meta.url)",
				body: 'import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("../types.js").skipped(pick());',
				label: "import of unadmitted module `node:module`",
			},
			{
				name: "a module outside the bare list",
				body: 'import { runInThisContext } from "node:vm";',
				label: "import of unadmitted module `node:vm`",
			},
			{
				name: "`let r; r = require`",
				body: 'let r;\nr = require;\nr("../types.js").skipped(pick());',
				label: "free name `require`",
			},
			{
				name: "`const __require = require` (#5875 F4)",
				body: 'const __require = require;\n__require("../types.js").skipped(pick());',
				label: "free name `require`",
			},
			{
				name: "require.bind",
				body: 'const r = require.bind(null);\nr("../types.js").skipped(pick());',
				label: "free name `require`",
			},
			{
				name: "require.call",
				body: 'require.call(null, "../types.js").skipped(pick());',
				label: "free name `require`",
			},
			{
				name: "a parenthesised require",
				body: 'const r = (require);\nr("../types.js").skipped(pick());',
				label: "free name `require`",
			},
			{
				name: "require held in an object, by key and by shorthand",
				body: 'const m = { r: require, require };\nm.r("../types.js").skipped(pick());',
				label: "free name `require`",
			},
			{
				name: "an ambient `declare const require`",
				body: 'declare const require: (s: string) => unknown;\nrequire("../types.js");',
				label: "free name `require`",
			},
			{
				name: "a destructuring assignment, which declares nothing",
				body: '({ require } = o);\nrequire("../types.js");',
				label: "free name `require`",
			},
			{
				name: 'a computed member key `module["require"]`',
				body: 'module["require"]("../types.js").skipped(pick());',
				label: "free name `module`",
			},
			{
				name: "globalThis",
				body: 'globalThis.require("../types.js");',
				label: "free name `globalThis`",
			},
			{
				name: "eval",
				body: 'eval("pick()");',
				label: "free name `eval`",
			},
			{
				name: "the Function constructor",
				body: 'new Function("return 1")();',
				label: "free name `Function`",
			},
			{
				name: "Reflect.set",
				body: "Reflect.set(o, k, pick());",
				label: "free name `Reflect`",
			},
			{
				name: "process.getBuiltinModule",
				body: 'process.getBuiltinModule("module");',
				label: "`process.getBuiltinModule`",
			},
			{
				name: "process as a value",
				body: "const p = process;\np.cwd();",
				label: "`process` used other than by a member",
			},
			{
				name: "Object.defineProperty",
				body: "Object.defineProperty(o, k, { value: pick() });",
				label: "`Object.defineProperty`",
			},
			{
				name: "Object.fromEntries",
				body: 'Object.fromEntries([["status", "skipped"], [k, pick()]]);',
				label: "`Object.fromEntries`",
			},
			{
				name: "Object.assign",
				body: "Object.assign(o, pick());",
				label: "`Object.assign`",
			},
			{
				name: "`import x = require`",
				body: 'import t = require("../types.js");',
				label: "`import = require`",
			},
			{
				name: "import() of types",
				body: 'const t = await import("../types.js");',
				label: "`types` loaded by `import()`",
			},
			{
				name: "import() of a computed specifier",
				body: 'const t = await import("../" + "types.js");',
				label: "`import()` of a specifier that is not a literal",
			},
			{
				name: "import.meta other than url",
				body: 'import.meta.resolve("../types.js");',
				label: "`import.meta` other than `import.meta.url`",
			},
			{
				name: "`skipped` imported under an alias",
				body: 'import { skipped as s } from "../types.js";',
				label: "`skipped` imported under another name or from another module",
			},
			{
				name: "`skipped` imported from an unrecognised specifier",
				body: 'import { skipped } from "../types.ts";',
				label: "`skipped` imported under another name or from another module",
			},
			{
				name: "types as a namespace",
				body: 'import * as t from "../types.js";',
				label: "`types` imported as a whole module",
			},
			{
				name: "types as a default",
				body: 'import t from "../types.js";',
				label: "`types` imported as a whole module",
			},
			{
				name: "`skipped` re-exported",
				body: 'export { skipped as s } from "../types.js";',
				label: "`skipped` re-exported",
			},
			{
				name: "types re-exported whole",
				body: 'export * from "../types.js";',
				label: "`types` re-exported whole",
			},
			{
				name: "the helper as a value",
				body: helper + "const s = skipped;",
				label: "`skipped` used other than as a direct callee",
			},
			{
				name: "the helper as an argument",
				body: helper + "[1].map(skipped);",
				label: "`skipped` used other than as a direct callee",
			},
			{
				name: "the helper in a shorthand holder",
				body: helper + "const fns = { skipped };",
				label: "`skipped` used other than as a direct callee",
			},
			{
				name: "the helper with a computed reason",
				body: helper + "skipped(pick());",
				label: "`skipped(...)` with a reason that is not a literal",
			},
			{
				name: "the helper with a template reason",
				body: helper + "skipped(`not-${k}`);",
				label: "`skipped(...)` with a reason that is not a literal",
			},
			{
				name: "skipReason set to a computed value",
				body: "return { skipReason: pick() };",
				label: "`skipReason` set to a value that is not a literal",
			},
			{
				name: "skipReason under an escape-spelled key",
				body: 'return { "skip\\u0052eason": pick() };',
				label: "`skipReason` set to a value that is not a literal",
			},
			{
				name: "skipReason by shorthand",
				body: "const skipReason = pick();\nreturn { skipReason };",
				label: "`skipReason` named outside an object-literal key",
			},
			{
				name: "skipReason assigned",
				body: "o.skipReason = pick();",
				label: "`skipReason` named outside an object-literal key",
			},
			{
				name: "skipReason by `??=`",
				body: "o.skipReason ??= pick();",
				label: "`skipReason` named outside an object-literal key",
			},
			{
				name: "skipReason as a destructuring target",
				body: "({ a: o.skipReason } = pick());",
				label: "`skipReason` named outside an object-literal key",
			},
			{
				name: "skipReason as a class field",
				body: "class R {\n\tskipReason = pick();\n}",
				label: "`skipReason` named outside an object-literal key",
			},
			{
				name: "skipReason inside a JSON string",
				body: 'JSON.parse(\'{"skipReason":"x"}\');',
				label: "`skipReason` named outside an object-literal key",
			},
			{
				name: "a computed key",
				body: 'return { ["skip" + "Reason"]: pick() };',
				label: "a computed key",
			},
			{
				name: "a template computed key",
				body: "return { [`skip${n}`]: pick() };",
				label: "a computed key",
			},
			{
				name: "a computed assignment target (#5875 F5)",
				body: "o[k] = pick();",
				label: "a computed member in `assignment_expression.left`",
			},
			{
				name: "a computed assignment target beside a literal",
				body: 'o[k] = "not-installed";',
				label: "a computed member in `assignment_expression.left`",
			},
			{
				name: "a computed target of `||=`",
				body: "o[k] ||= pick();",
				label: "a computed member in `augmented_assignment_expression.left`",
			},
			{
				name: "a computed destructuring target",
				body: "({ a: o[k] } = pick());",
				label: "a computed member in `pair_pattern.value`",
			},
			{
				name: "a computed array-destructuring target",
				body: "[o[k]] = pick();",
				label: "a computed member in `array_pattern`",
			},
			{
				name: "a computed for-of target",
				body: "for (o[k] of xs) f();",
				label: "a computed member in `for_in_statement.left`",
			},
			{
				name: "a computed callee",
				body: "o[k](pick());",
				label: "a computed member in `call_expression.function`",
			},
			// #5888 r1: each spelling compiled, ran and returned a policy skip
			// while the scan read raw text, a default value or a type-only name.
			{
				name: "a default import named `type` (#5888 F1)",
				body: 'import type from "node:module";',
				label: "import of unadmitted module `node:module`",
			},
			{
				name: "a default named `type` beside named imports (#5888 F1)",
				body: 'import type, { createRequire } from "node:module";',
				label: "import of unadmitted module `node:module`",
			},
			{
				name: "`skipped` under a quoted specifier name (#5888 F2)",
				body: 'import { "skipped" as s } from "../types.js";',
				label: "`skipped` imported under another name or from another module",
			},
			{
				name: "`skipped` under an escaped specifier name (#5888 F2)",
				body: 'import { skippe\\u0064 as s } from "../types.js";',
				label: "`skipped` imported under another name or from another module",
			},
			{
				name: "`skipped` re-exported under a quoted name (#5888 F2)",
				body: 'export { "skipped" } from "../types.js";',
				label: "`skipped` re-exported",
			},
			{
				name: "skipReason written through an escaped member (#5888 CR9)",
				body: "o.skip\\u0052eason = pick();",
				label: "`skipReason` named outside an object-literal key",
			},
			{
				name: "skipReason under an escaped bare key (#5888 F2)",
				body: "return { skip\\u{52}eason: pick() };",
				label: "`skipReason` set to a value that is not a literal",
			},
			{
				name: "an escaped free name (#5888 F2)",
				body: 'ev\\u0061l("pick()");',
				label: "free name `eval`",
			},
			{
				name: "a name no escape decodes",
				body: 'ev\\u{110000}l("pick()");',
				label: "a name the scan cannot decode",
			},
			{
				name: "a global shadowed by a type-only specifier (#5888 F3)",
				body: 'import { type RunnerResult as eval } from "../types.js";\neval("pick()");',
				label: "free name `eval`",
			},
			{
				name: "a global shadowed by a type-only namespace (#5888 F3)",
				body: 'import type * as globalThis from "node:path";\nglobalThis.require("../types.js");',
				label: "free name `globalThis`",
			},
			{
				name: "a global shadowed by an ambient class (#5888 F3)",
				body: 'declare class Function {}\nnew Function("return 1")();',
				label: "free name `Function`",
			},
			{
				name: "a global shadowed by a function type's parameter",
				body: 'type F = (eval: string) => void;\neval("pick()");',
				label: "free name `eval`",
			},
			{
				name: "a global shadowed by a method signature's parameter",
				body: 'interface I {\n\tm(require: string): void;\n}\nrequire("../types.js");',
				label: "free name `require`",
			},
			{
				name: "a global as an array pattern's default (#5888 CR4)",
				body: 'const [fn = eval] = [undefined];\nfn("pick()");',
				label: "free name `eval`",
			},
			{
				name: "a global as a shorthand pattern's default (#5888 CR4)",
				body: 'const { a = require } = o;\na("../types.js");',
				label: "free name `require`",
			},
			{
				name: "an inherited Object.prototype name (#5888 CR8)",
				body: "toString.call(null);",
				label: "free name `toString`",
			},
		];

	it.each(REFUSED)("refuses $name", ({ body, label }) => {
		expect(scan(body).unresolved).toEqual([label]);
	});

	// Each admitted form, as its production user spells it (the scanner header
	// names the file). A row that reds means the scanner lost an admission a
	// runner depends on.
	const ADMITTED: ReadonlyArray<{
		name: string;
		body: string;
		predicates: string[];
	}> = [
		{
			name: "A1/A2 the helper with a literal reason",
			body: helper + 'return skipped("not-installed");',
			predicates: [],
		},
		{
			name: "A2 a gate literal reads as its gate",
			body: helper + 'return skipped("not-configured");',
			predicates: ["requiresConfig"],
		},
		{
			name: "A3 skipReason keyed by a literal",
			body: 'return { skipReason: "no-files-matched" as const, "skipReason": "covered-by-primary" };',
			predicates: [],
		},
		{
			name: "A4 a local binding named skipped",
			body: "const skipped = run();\nif (skipped) return skipped;\nreturn { skipped, diagnostics: [] };",
			predicates: [],
		},
		{
			name: "A5 another record's skipped field",
			body: "return result.skipped ?? { skipped: null };",
			predicates: [],
		},
		{
			name: "A6 the listed globals",
			body: "JSON.parse(f);\nnew Set(xs);\nArray.isArray(xs);\nNumber.parseInt(n);\nDate.now();\nconst b = xs.filter(Boolean);",
			predicates: [],
		},
		{
			name: "A7 the listed Object and process members",
			body: "Object.keys(o);\nObject.create(null);\nprocess.cwd();\nprocess.env.HOME;",
			predicates: [],
		},
		{
			name: "A8 import.meta.url",
			body: "f(import.meta.url);",
			predicates: [],
		},
		{
			name: "A9 relative, bare-listed and lazy imports, and an import type",
			body: 'import * as fs from "node:fs";\nimport { y } from "./helper.js";\nexport { z } from "../other.js";\nconst lazy = await import("./lazy.js");\nlet s: import("../../lsp/client.js").LSPDiagnostic;',
			predicates: [],
		},
		{
			name: "A10 computed reads",
			body: "const a = xs[i];\nf(xs[i]);\nconst b = xs[i] + 1;\nxs[i]?.trim();",
			predicates: [],
		},
		{
			name: "A11 an object spread",
			body: "return { ...base(ctx), diagnostics: [] };",
			predicates: [],
		},
		{
			name: "A4 a bodied function's parameters bind; their defaults read",
			body: "function g(p = run(), { q } = ctx) {\n\treturn p ?? q;\n}",
			predicates: [],
		},
		{
			name: "A9 type-only imports load nothing, from any module",
			body: 'import type { SgNode } from "@ast-grep/napi";\nimport { type Lang, run } from "./fixture.js";\nlet s: SgNode;\nrun();',
			predicates: [],
		},
		{
			name: "escaped spellings compare by their decoded value (#5888 F2)",
			body: 'process.\\u0065nv.HOME;\nreturn { skip\\u{52}eason: "not-installed" };',
			predicates: [],
		},
		{
			name: "a tagged template escape past U+10FFFF (#5888 CR3)",
			body: "f`\\u{110000}`;",
			predicates: [],
		},
		{
			name: "prose: a comment and a string naming a reason",
			body: '// skipped("not-preferred") is never returned\nconst msg = "the not-enabled runner";',
			predicates: [],
		},
	];

	it.each(ADMITTED)("admits $name", ({ body, predicates }) => {
		const result = scan(body);
		expect(result.unresolved).toEqual([]);
		expect(requiredPredicates(result)).toEqual(predicates);
	});
});
