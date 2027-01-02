// flake-shape: service-double — #5055: a language server cannot be spawned in this lane; the review graph, its name resolver, the cascade compute and the neighbour selection are real, and only the server's answer is a double
/**
 * #5055: a dependent the graph could not resolve is never reported as a leaf.
 *
 * The recurrence: the #5054 review (F2) found that a Java caller with no import
 * statement reaches the cascade through a resolved `references` edge
 * (`neighborCount 1`), and that adding ONE more class defining the same method
 * name leaves the reference unresolved (`resolveDeferredSymbolEdges` keeps a
 * name with 2+ candidates on its `symbol-name:` placeholder). The caller then
 * dropped out of the cascade and the run read `skipReason: "no_neighbors"`, the
 * same verdict a true leaf gets, which `integration.ts` itself calls "the exact
 * silent all-clear". The rule is graph-wide: every kind below reproduced it on
 * master through the real graph and `computeCascadeForFile`.
 *
 * Each case builds the dependent the way the kind really does it without an
 * import edge the graph can follow (a TypeScript injected global, a Ruby
 * autoloaded constant, a Rust glob `use` of a sibling module, a C forward
 * declaration, a Python builtins-injected name), edits the exporter and asks
 * for the cascade twice: once with a unique definition (resolves, a neighbour)
 * and once with a second same-named definition elsewhere (unresolved).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toPosix } from "../../clients/path-utils.js";
import { setupTestEnvironment } from "./test-utils.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";

interface KindCase {
	kind: string;
	files: Record<string, string>;
	/** The exporter's edit: [file, before, after]. */
	edit: [string, string, string];
	/** The dependent the graph reaches only by name. */
	dependent: string;
	/** The second definition of the same name, which makes the name ambiguous. */
	second: Record<string, string>;
	/** #6814: a Python name no import binds stays unproven even when unique. */
	uniqueIsUnproven?: true;
}

const KINDS: KindCase[] = [
	{
		kind: "jsts (globally injected name)",
		files: {
			"lib.ts": "export function foo(x: number) { return x; }\n",
			"app.ts": "export function run() { return foo(1); }\n",
		},
		edit: ["lib.ts", "foo(x: number)", "foo(x: string)"],
		dependent: "app.ts",
		second: { "other.ts": "export function foo() { return 0; }\n" },
	},
	{
		kind: "python (builtins-injected name)",
		files: {
			"lib.py": "def foo(x):\n    return x\n",
			"app.py": "def run():\n    return foo(1)\n",
		},
		edit: ["lib.py", "def foo(x):", "def foo(x, y):"],
		dependent: "app.py",
		second: { "other.py": "def foo():\n    return 0\n" },
		uniqueIsUnproven: true,
	},
	{
		kind: "ruby (autoloaded constant)",
		files: {
			"lib.rb": "class Lib\n  def self.foo(x)\n    x\n  end\nend\n",
			"app.rb": "class App\n  def run\n    Lib.foo(1)\n  end\nend\n",
		},
		edit: ["lib.rb", "def self.foo(x)", "def self.foo(x, y)"],
		dependent: "app.rb",
		second: { "other.rb": "class Other\n  def self.foo\n    0\n  end\nend\n" },
	},
	{
		kind: "rust (glob use of a sibling module)",
		files: {
			"Cargo.toml": '[package]\nname = "ex"\nversion = "0.1.0"\n',
			"src/main.rs": "mod lib;\nmod app;\nfn main() {}\n",
			"src/lib.rs": "pub fn foo(x: i32) -> i32 { x }\n",
			"src/app.rs": "use crate::lib::*;\npub fn run() -> i32 { foo(1) }\n",
		},
		edit: ["src/lib.rs", "foo(x: i32)", "foo(x: String)"],
		dependent: "src/app.rs",
		second: { "src/other.rs": "pub fn foo() -> i32 { 0 }\n" },
	},
	{
		kind: "cxx (forward declaration)",
		files: {
			"lib.cpp": "int foo(int x) { return x; }\n",
			"app.cpp": "int foo(int x);\nint run() { return foo(1); }\n",
		},
		edit: ["lib.cpp", "int foo(int x) {", "int foo(int x, int y) {"],
		dependent: "app.cpp",
		second: { "other.cpp": "int foo() { return 0; }\n" },
	},
	{
		// The issue's own repro (#5054 review F2): a same-package caller needs no
		// import statement, so only the name reaches the exporter.
		kind: "java (same-package caller, no import)",
		files: {
			"src/p/Lib.java":
				"package p;\n\npublic class Lib {\n  public static int foo(int x) { return x; }\n}\n",
			"src/p/App.java":
				"package p;\n\npublic class App {\n  int run() { return Lib.foo(1); }\n}\n",
		},
		edit: ["src/p/Lib.java", "int foo(int x)", "int foo(int x, int y)"],
		dependent: "src/p/App.java",
		second: {
			"src/p/Other.java":
				"package p;\n\npublic class Other {\n  public static int foo() { return 0; }\n}\n",
		},
	},
];

async function cascadeAfterEdit(
	c: KindCase,
	extra: Record<string, string>,
	without: string[] = [],
	/** Runs before the exporter's edit, with a way to ask for another file's cascade. */
	beforeEdit?: (
		cascade: (file: string) => Promise<unknown>,
		dir: string,
	) => Promise<void>,
	/** The runtime's seq state; with it the graph build can take the seq fast path. */
	seqState?: { projectSeq: () => number; getFilesChangedSince: () => string[] },
) {
	const env = setupTestEnvironment("cascade-ambiguous-ref-");
	try {
		const files = { ...c.files, ...extra };
		for (const drop of without) delete files[drop];
		for (const [rel, body] of Object.entries(files)) {
			const p = path.join(env.tmpDir, rel);
			fs.mkdirSync(path.dirname(p), { recursive: true });
			fs.writeFileSync(p, body);
		}
		const touched: string[] = [];
		await installLspServiceDouble({
			shutdown: vi.fn(async () => {}),
			touchFile: vi.fn(async (file: string) => {
				touched.push(toPosix(path.relative(env.tmpDir, file)));
				return { diags: [], confirmation: "confirmed" };
			}),
		});
		const { computeCascadeForFile } =
			await import("../../clients/dispatch/integration.js");
		await beforeEdit?.(
			(file) =>
				computeCascadeForFile(file, env.tmpDir, {
					turnSeq: 1,
					writeSeq: 1,
					projectRoot: env.tmpDir,
					seqState,
				}),
			env.tmpDir,
		);
		const [rel, from, to] = c.edit;
		const target = path.join(env.tmpDir, rel);
		fs.writeFileSync(target, fs.readFileSync(target, "utf8").replace(from, to));
		const run = await computeCascadeForFile(target, env.tmpDir, {
			turnSeq: 1,
			writeSeq: 1,
			projectRoot: env.tmpDir,
			seqState,
		});
		return { run, touched };
	} finally {
		env.cleanup();
	}
}

describe("a dependent reached by name alone (#5055)", () => {
	beforeEach(async () => {
		vi.resetModules();
		const { resetDispatchBaselines } =
			await import("../../clients/dispatch/integration.js");
		resetDispatchBaselines();
	}, 30_000);

	for (const c of KINDS) {
		describe(c.kind, () => {
			it("control: a unique definition resolves the reference and the dependent is a neighbour", async () => {
				const { run, touched } = await cascadeAfterEdit(c, {});
				if (c.uniqueIsUnproven) {
					// The note must hold for one definition too.
					expect(run.indeterminate?.detail).toContain(
						"nothing proves which definition they mean",
					);
					expect(touched).toEqual([]);
					return;
				}
				expect(run.skipReason).toBe("clean");
				expect(run.neighborCount).toBe(1);
				expect(touched).toEqual([c.dependent]);
			}, 60_000);

			it("a second same-named definition leaves the name ambiguous: the run is indeterminate, never no_neighbors", async () => {
				const { run } = await cascadeAfterEdit(c, c.second);
				expect(run.skipReason).toBe("indeterminate");
				expect(run.indeterminate?.reason).toBe("unresolved_reference");
				expect(run.indeterminate?.unplacedReferrerCount).toBe(1);
				expect(run.indeterminate?.detail).toContain(c.dependent);
				expect(run.neighborCount).toBe(0);
			}, 60_000);

			it("a healthy leaf still reads no_neighbors: the same second definition with no dependent", async () => {
				const { run } = await cascadeAfterEdit(c, c.second, [c.dependent]);
				expect(run.skipReason).toBe("no_neighbors");
				expect(run.indeterminate).toBeUndefined();
			}, 60_000);
		});
	}

	// Recurrence: the over-correction #1023 names. Flagging every unplaced
	// bare-name call on a run that already has neighbours marked 185 of 515
	// files of this repo's own graph (common local names such as `resolve`,
	// `reset`, `run`), so the marker is gated on the run that would read
	// `no_neighbors`. The run below has a resolved neighbour AND an unplaced one.
	it("a run that already has a neighbour does not carry the marker for an unplaced one", async () => {
		const c = KINDS[0];
		const { run, touched } = await cascadeAfterEdit(c, {
			...c.second,
			// Imports the exporter directly: the import hint resolves it.
			"direct.ts":
				'import { foo } from "./lib";\nexport function use() { return foo(1); }\n',
		});
		expect(touched).toEqual(["direct.ts"]);
		expect(run.skipReason).toBe("clean");
		expect(run.indeterminate).toBeUndefined();
	}, 60_000);

	// Recurrence: naming a referrer whose own check has answered since the edit
	// double-reports a file pi is already checking (B10). An answer from before
	// the edit never saw it, and hid the referrer for the whole session (#6776).
	it.each([
		{ by: "lsp", at: "after", askedInMs: 60_000, skipReason: "no_neighbors" },
		{
			by: "lsp",
			at: "before",
			askedInMs: -60_000,
			skipReason: "indeterminate",
		},
		// No language server answered, so nothing says what the edit broke in it.
		{
			by: "biome",
			at: "after",
			askedInMs: 60_000,
			skipReason: "indeterminate",
		},
	])(
		"a referrer whose own check by $by began $at the edit reads $skipReason",
		async ({ by, askedInMs, skipReason }) => {
			const c = KINDS[0];
			const { run } = await cascadeAfterEdit(
				c,
				c.second,
				[],
				async (cascade, dir) => {
					const dependent = path.join(dir, c.dependent);
					await cascade(dependent);
					const { noteCascadeWrite } =
						await import("../../clients/cascade-format.js");
					const askedAt = Date.now() + askedInMs;
					const clock = vi.spyOn(Date, "now").mockReturnValue(askedAt);
					noteCascadeWrite(dependent, [by]);
					clock.mockRestore();
				},
			);
			expect(run.skipReason).toBe(skipReason);
		},
		60_000,
	);

	// Recurrence: the exporter's own recursion. Its call to the changed symbol
	// also stays on the name-only placeholder once a second definition exists,
	// and a changed file is never its own dependent.
	it("a changed file's own recursive call is not an unplaced dependent: the run still reads no_neighbors", async () => {
		const c: KindCase = {
			...KINDS[0],
			files: {
				"lib.ts":
					"export function foo(x: number): number { return x > 0 ? foo(x - 1) : 0; }\n",
			},
		};
		const { run } = await cascadeAfterEdit(c, c.second);
		expect(run.skipReason).toBe("no_neighbors");
		expect(run.indeterminate).toBeUndefined();
	}, 60_000);

	// Recurrence: the advisory named only the edited file, so the agent could not
	// act, and logged no count, so the live flip rate was unreadable (#5070
	// review F6). Five unplaced files show the bound: three named, two counted.
	it("names up to three unplaced files and counts the rest", async () => {
		const c = KINDS[0];
		const apps = Object.fromEntries(
			[1, 2, 3, 4, 5].map((n) => [
				`app${n}.ts`,
				"export function run() { return foo(1); }\n",
			]),
		);
		const { run } = await cascadeAfterEdit(
			{ ...c, files: { ...c.files, ...apps } },
			c.second,
			["app.ts"],
		);
		expect(run.skipReason).toBe("indeterminate");
		expect(run.indeterminate?.unplacedReferrerCount).toBe(5);
		const detail = run.indeterminate?.detail ?? "";
		expect(detail).toContain("app1.ts, app2.ts, app3.ts (+2 more)");
		expect(detail).not.toContain("app4.ts");
	}, 60_000);

	// Recurrence: the lookup is bounded to the CHANGED symbols. Widening it to
	// every symbol of the file flipped a leaf edit on an unrelated name that
	// collides elsewhere (#5070 review F5). The changed-symbol set comes from the
	// dispatch entity diff (`recordEntitySnapshotDiff`), which the cascade alone
	// cannot supply, so this reads the real graph's impact query directly.
	it("the impact query names referrers only of the changed symbols", async () => {
		const env = setupTestEnvironment("cascade-ambiguous-narrow-");
		try {
			const c = KINDS[0];
			const files: Record<string, string> = {
				...c.files,
				...c.second,
				"lib.ts":
					"export function foo(x: number) { return x; }\nexport function bar(x: number) { return x; }\n",
			};
			for (const [rel, body] of Object.entries(files))
				fs.writeFileSync(path.join(env.tmpDir, rel), body);
			const { buildOrUpdateGraph } =
				await import("../../clients/review-graph/builder.js");
			const { computeImpactCascade } =
				await import("../../clients/review-graph/query.js");
			const { FactStore } =
				await import("../../clients/dispatch/fact-store.js");
			const lib = path.join(env.tmpDir, "lib.ts");
			const app = path.join(env.tmpDir, "app.ts");
			const graph = await buildOrUpdateGraph(
				env.tmpDir,
				[lib],
				new FactStore(),
			);
			const key = [...graph.fileNodes.keys()].find((k) =>
				k.endsWith("lib.ts"),
			)!;

			graph.changedSymbolsByFile.set(key, ["bar"]);
			expect(
				computeImpactCascade(graph, lib).nameOnlyReferrers,
			).toBeUndefined();

			graph.changedSymbolsByFile.set(key, ["foo"]);
			expect(
				computeImpactCascade(graph, lib).nameOnlyReferrers?.map((f) =>
					path.resolve(f),
				),
			).toEqual([path.resolve(app)]);
		} finally {
			env.cleanup();
		}
	}, 60_000);

	// Recurrence (#5070 review, bot threads): the placeholder lookup took its
	// names from the symbol nodes that SURVIVE the edit, so a renamed or deleted
	// definition (the issue's own population: its callers lose their target)
	// left its callers unnamed and the run read no_neighbors. The changed names
	// come from the real dispatch diff (`recordEntitySnapshotDiff`), removed
	// names included.
	it.each([
		{ edit: "rename", after: "export function bar(x: number) { return x; }\n" },
		{ edit: "delete", after: "export const unrelated = 1;\n" },
	])(
		"a $edit of an ambiguous definition still names the callers left on its placeholder",
		async ({ after }) => {
			const env = setupTestEnvironment("cascade-ambiguous-removed-");
			try {
				const c = KINDS[0];
				const files: Record<string, string> = {
					...c.files,
					...c.second,
					"third.ts": "export function foo() { return 1; }\n",
				};
				for (const [rel, body] of Object.entries(files))
					fs.writeFileSync(path.join(env.tmpDir, rel), body);
				const { buildOrUpdateGraph } =
					await import("../../clients/review-graph/builder.js");
				const { computeImpactCascade, recordEntitySnapshotDiff } =
					await import("../../clients/review-graph/service.js");
				const { FactStore } =
					await import("../../clients/dispatch/fact-store.js");
				const facts = new FactStore();
				const lib = path.join(env.tmpDir, "lib.ts");
				const app = path.join(env.tmpDir, "app.ts");
				await buildOrUpdateGraph(env.tmpDir, [lib], facts);
				recordEntitySnapshotDiff(
					facts,
					lib,
					new Map([["function:foo:1", "a"]]),
				);
				fs.writeFileSync(lib, after);
				const next = new Map<string, string>(
					after.includes("function bar")
						? [["function:bar:1", "b"]]
						: [["const:unrelated:1", "b"]],
				);
				recordEntitySnapshotDiff(facts, lib, next);
				const graph = await buildOrUpdateGraph(env.tmpDir, [lib], facts);
				expect(
					computeImpactCascade(graph, lib).nameOnlyReferrers?.map((f) =>
						path.resolve(f),
					),
				).toEqual([path.resolve(app)]);
			} finally {
				env.cleanup();
			}
		},
		60_000,
	);

	// Refutation pin for the "deleted caller" bot thread (#5070): the graph holds
	// the dependent when the exporter is first checked, then the dependent is
	// removed outside pi before the exporter's next edit. The graph drops a
	// deleted file on its next build, so no stale caller is named; the control
	// without the removal shows the dependent really was in the graph.
	it.each([
		{ removed: false, skipReason: "indeterminate" },
		{ removed: true, skipReason: "no_neighbors" },
	])(
		"a dependent removed outside pi: removed=$removed reads $skipReason",
		async ({ removed, skipReason }) => {
			const c = KINDS[0];
			const { run } = await cascadeAfterEdit(
				c,
				c.second,
				[],
				async (cascade, dir) => {
					await cascade(path.join(dir, "lib.ts"));
					if (removed) fs.rmSync(path.join(dir, c.dependent));
				},
			);
			expect(run.skipReason).toBe(skipReason);
		},
		60_000,
	);

	// A removal outside pi never bumps projectSeq, so the seq fast path keeps the
	// cached graph (and its edge from the removed dependent) until the periodic
	// re-verify. Without the on-disk check the run would name a file that is gone
	// (#5070 bot thread on integration.ts, "Deleted callers trigger warnings").
	it("does not name a dependent that was removed outside pi on the seq fast path", async () => {
		const c = KINDS[0];
		const seqState = { projectSeq: () => 1, getFilesChangedSince: () => [] };
		const { run } = await cascadeAfterEdit(
			c,
			c.second,
			[],
			async (cascade, dir) => {
				await cascade(path.join(dir, "lib.ts"));
				fs.rmSync(path.join(dir, c.dependent));
			},
			seqState,
		);
		expect(run.skipReason).toBe("no_neighbors");
	}, 60_000);
});

// Recurrence (#6867): a script that calls its own `main` was named as a
// dependent of another script's `main`, in 21 of 73 turn ends of one session.
// `bound` is a referrer that its own file or its import answers; `open` is one
// that nothing answers and must stay named (#5055).
const BOUND: Array<{
	name: string;
	lib: [string, string];
	/** Files whose bare reference is answered elsewhere than the exporter. */
	bound: Record<string, string>;
	open: Record<string, string>;
}> = [
	{
		name: "javascript",
		lib: ["lib.mjs", "export function main(x) { return x; }\n"],
		bound: {
			"barrel.mjs": 'export * from "./lib.mjs";\n',
			"own.mjs":
				"function main() { return 1; }\nexport function run() { return main(); }\n",
			"arrow.mjs":
				"const main = () => {\n  return 1;\n};\nexport function run() { return main(); }\n",
			"cfg.mjs": "export function main() {}\n",
			"user.mjs":
				'import { main } from "./cfg.mjs";\nexport function run() { return main(); }\n',
			// Barrels the graph cannot follow to the exporter.
			"alias-barrel.mjs": 'export * from "~/lib.mjs";\n',
			"self-barrel.mjs": 'export * from "mypkg/lib";\n',
			"const-barrel.mjs":
				'import { main as inner } from "~/lib.mjs";\nexport const main = inner;\n',
			"bridge1.cjs": 'module.exports = require("./bridge2.cjs");\n',
			"bridge2.cjs": 'module.exports = require("./lib.mjs");\n',
			"own.sh": '#!/bin/sh\nmain() {\n  :\n}\nmain "$@"\n',
		},
		open: {
			// An import through a barrel still passes the exporter's name on.
			"through.mjs":
				'import { main } from "./barrel.mjs";\nexport function run() { return main(); }\n',
			"alias.mjs":
				'import { main } from "./alias-barrel.mjs";\nexport function run() { return main(); }\n',
			"self.mjs":
				'import { main } from "./self-barrel.mjs";\nexport function run() { return main(); }\n',
			"const.mjs":
				'import { main } from "./const-barrel.mjs";\nexport function run() { return main(); }\n',
			"cjs.mjs":
				'import { main } from "./bridge1.cjs";\nexport function run() { return main(); }\n',
			// The file's own definition is rebound, so it proves nothing.
			"required.js":
				'var { main } = require("fast");\nfunction main() {}\nfunction run() { main(); }\n',
			"assigned.mjs":
				'function main() {}\nexport async function run() { main = await import("pkg"); main(); }\n',
			"sourced.sh": "#!/bin/sh\nmain() {\n  :\n}\n. ./dep.sh\nmain\n",
			"open.mjs": "export function run() { return main(); }\n",
			// A method is not what a bare call names.
			"method.mjs":
				"export class C { main() {} }\nexport function run() { return main(); }\n",
		},
	},
	{
		name: "typescript",
		lib: ["lib.ts", "export function main(x: number) { return x; }\n"],
		bound: {
			"own.ts":
				"export default function main() {}\nexport function run() { return main(); }\n",
			"cfg.ts": "export function main() {}\n",
			"user.ts":
				'import { main } from "./cfg";\nexport function run() { return main(); }\n',
		},
		open: {
			"open.ts": "export function run() { return main(); }\n",
		},
	},
	{
		name: "python",
		lib: ["lib.py", "def main(x):\n    return x\n"],
		bound: {
			"own.py": "def main():\n    pass\n\ndef run():\n    main()\n",
			"cfg.py": "def main():\n    pass\n",
			// A star import before the definition cannot rebind it.
			"early.py":
				"from cfg import *\n\ndef main():\n    pass\n\ndef run():\n    main()\n",
		},
		open: {
			"open.py": "def run():\n    main()\n",
			// Python import reach is not proof: a module in between can change.
			"user.py": "from cfg import main\n\ndef run():\n    main()\n",
			"fallback.py":
				"try:\n    from speed import main\nexcept ImportError:\n    def main():\n        pass\n\ndef run():\n    main()\n",
			"star.py":
				"def main():\n    pass\n\nfrom speed import *\n\ndef run():\n    main()\n",
			// A nested function is not in scope outside its parent.
			"nested.py":
				"def outer():\n    def main():\n        pass\n\ndef run():\n    main()\n",
			"method.py":
				"class C:\n    def main(self):\n        pass\n\ndef run():\n    main()\n",
		},
	},
	{
		name: "go",
		lib: ["lib.go", "package p\n\nfunc main(x int) {}\n"],
		bound: {
			"own/own.go": "package own\n\nfunc main() {}\n\nfunc run() { main() }\n",
		},
		open: {
			// `x.main()` is not answered by the file's own `main`.
			"open/open.go":
				"package open\n\nfunc main() {}\n\nfunc run(x T) { x.main() }\n",
			// Nor is another package's type of the same name.
		},
	},
];

/** The files the cascade names when `symbol` of `rel` changes. */
async function namedReferrers(
	files: Record<string, string>,
	rel: string,
	symbol: string,
	edit?: [file: string, text: string],
): Promise<string[]> {
	const env = setupTestEnvironment("cascade-own-definition-");
	const write = (file: string, text: string): string => {
		const p = path.join(env.tmpDir, file);
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, text);
		return p;
	};
	try {
		for (const [file, text] of Object.entries(files)) write(file, text);
		const { buildOrUpdateGraph } =
			await import("../../clients/review-graph/builder.js");
		const { computeImpactCascade } =
			await import("../../clients/review-graph/query.js");
		const { FactStore } = await import("../../clients/dispatch/fact-store.js");
		const lib = path.join(env.tmpDir, rel);
		const facts = new FactStore();
		let graph = await buildOrUpdateGraph(env.tmpDir, [lib], facts);
		if (edit)
			graph = await buildOrUpdateGraph(env.tmpDir, [write(...edit)], facts);
		const key = [...graph.fileNodes.keys()].find((k) => k.endsWith(rel))!;
		graph.changedSymbolsByFile.set(key, [symbol]);
		return (computeImpactCascade(graph, lib).nameOnlyReferrers ?? [])
			.map((f) => toPosix(path.relative(env.tmpDir, f)))
			.filter((f) => f !== rel)
			.sort();
	} finally {
		env.cleanup();
	}
}

const JS_RUN = "export function run() { return load(1); }\n";
const PY_RUN = "def run():\n    load(1)\n";
const ownJs = (form: string) =>
	`function load(x) { return x; }\n${form}\n${JS_RUN}`;
const ownPy = (form: string) =>
	`def load(x):\n    return x\n\n${form}\n\n${PY_RUN}`;

// Recurrence (#6871 reviews F1, F2, F5, F6): the check listed the rebinding
// forms it knew, and each review found the next. It now lists the reads. Every
// row is one file with its own `load` that calls it: `reads` proves the call is
// its own, `binds` may have replaced it and must stay named.
const FORMS: Array<{
	name: string;
	lib: [string, string];
	ext: string;
	file: (form: string) => string;
	reads: string[];
	binds: string[];
}> = [
	{
		name: "typescript",
		lib: ["lib.ts", "export function load(x) { return x; }\n"],
		ext: "ts",
		file: ownJs,
		reads: [
			"",
			"load(2);",
			"(load)(2);",
			"(load as any)(2);",
			"new load();",
			"on(load);",
			"function g() { return load; }",
			"const g = () => load;",
			"const a = load;",
			"let b; b = load;",
			"const a = [load];",
			"const a = { load };",
			"const a = { k: load };",
			"const a = load === b;",
			"const a = b ? load : c;",
			"const a = load.name;",
			"o.load = 1;",
			"class K { #load = 1; }",
			"function g(h = load) {}",
			"const [q = load] = z;",
			"const { q = load } = z;",
			"type T = typeof load;",
			"@load class K {}",
			"export { load };",
			"export default load;",
			'import { load as g } from "q";',
			"// load",
			'const a = "load";',
			"const a = /load/;",
		],
		binds: [
			'async function g() { const m = await import("~/q.js"); const { load } = m; load(); }',
			'function g() { const { load } = require("~/q"); load(); }',
			'const { load } = require("~/q");',
			'async function g() { load = await import("q"); }',
			"(load) = x;",
			"[load] = x;",
			"[load as any] = x;",
			"({ load } = x);",
			"({ a: (load) } = x);",
			"[load = 1] = x;",
			"for (load of x) {}",
			"load++;",
			"load ||= x;",
			"function g(load) {}",
			"function g({ load }) {}",
			"function g(...load) {}",
			"const g = load => 1;",
			"try {} catch (load) {}",
			"function g() { let load; }",
			"namespace N { export function load() {} }",
			'import { load } from "q";',
			'import load from "q";',
			'import * as load from "q";',
			'import { type load } from "q";',
			"enum load { A }",
			"class load {}",
			"load: for (;;) {}",
		],
	},
	{
		name: "tsx",
		lib: ["lib.tsx", "export function load(x) { return x; }\n"],
		ext: "tsx",
		file: ownJs,
		reads: [
			"const a = <b c={load} />;",
			"const a = <load />;",
			"const a = <b>load</b>;",
		],
		binds: ["const a = <b c={(load) => 1} />;"],
	},
	{
		name: "typescript, whole files",
		lib: ["lib.ts", "export function load(x) { return x; }\n"],
		ext: "ts",
		file: (form) => `${form}\n${JS_RUN}`,
		reads: [
			"export function load() {}",
			"export default function load() {}",
			"const load = () => { return 1; };",
			"var load = () => { return 1; };",
			"export const load = () => { return 1; };",
			"const load =\n\tfunction () {};",
		],
		binds: [
			"if (x) { function load() {} }",
			"function g() { function load() {} }",
			// The one binding is not the definition of that name.
			"let load = q;\nconst o = { load: () => { return 1; } };",
		],
	},
	{
		name: "python",
		lib: ["lib.py", "def load(x):\n    return x\n"],
		ext: "py",
		file: ownPy,
		reads: [
			"",
			"load(2)",
			"(load)(2)",
			"on(load)",
			"on(load=1)",
			"load.cache_clear()",
			"o.load = 1",
			"@load\ndef g(): pass",
			"def g():\n    return load",
			"a = load",
			"a, b = load, 1",
			"a = [load]",
			"a = (load, 1)",
			"a = {'k': load}",
			"a = b + load",
			"a = b or load",
			"a = b == load",
			"a = load if b else c",
			"try:\n    pass\nexcept load:\n    pass",
			"def g(h=load): pass",
			"def g(h: load): pass",
			"def g() -> load: pass",
			"x: load = 1",
			"x: list[load] = 1",
			"__all__ = ['load']",
			"a = 'load x'",
			"# load",
		],
		binds: [
			"load = o.load",
			"try:\n    load = o.load\nexcept E:\n    pass",
			"load = getattr(o, 'load', load)",
			"load, b = x",
			"(load) = x",
			"[load] = x",
			"load: int = 1",
			"load += 1",
			"for load in x: pass",
			"a = [1 for load in x]",
			"with o as load: pass",
			"with o as (load, b): pass",
			"if (load := x): pass",
			"import load",
			"import a as load",
			"from a import load",
			"from a import b as load",
			"from a import *",
			"del load",
			"def g():\n    global load\n    load = 1",
			"match x:\n    case load: pass",
			"match x:\n    case {'a': load}: pass",
			"match x:\n    case [*load]: pass",
			"try:\n    pass\nexcept E as load:\n    pass",
			"globals()['load'] = x",
			"class load: pass",
			"a = lambda load: 1",
			"def g(load): pass",
			"def g(*load): pass",
			"def g(load: int = 1): pass",
			"if x:\n    def load(): pass",
		],
	},
	{
		name: "python, whole files",
		lib: ["lib.py", "def load(x):\n    return x\n"],
		ext: "py",
		file: (form) => `${form}\n\n${PY_RUN}`,
		reads: ["@wraps\ndef load(): pass", "from a import *\n\ndef load(): pass"],
		binds: ["if x:\n    def load(): pass"],
	},
	{
		name: "go",
		lib: ["lib/lib.go", "package lib\n\nfunc load() {}\n"],
		ext: "go",
		file: (form) =>
			`package load\n\nfunc load() {}\n\n${form}\n\nfunc run() { load() }\n`,
		reads: [
			"",
			"func g() { (load)() }",
			"func g() { on(load) }",
			"func g() any { return load }",
			"func g() { a = load }",
			"func g() { a := load; on(a) }",
			"var a = load",
			"var a = load == nil",
			"var a = []any{load}",
			"func g() { o.load = 1 }",
			'var a = "load"',
			"var a = `load`",
			"// load",
		],
		binds: [
			"func g() { load := 1; on(load) }",
			"func g() { a, load := 1, 2 }",
			"func g() { load = nil }",
			"func g() { var load int }",
			"func g(load func()) { load() }",
			"func g() (load int) { return }",
			"func (load T) g() {}",
			"func g() { for load := range x {} }",
			"func g() { switch load := x.(type) {} }",
		],
	},
	{
		name: "bash",
		lib: ["lib.sh", "load() { :; }\n"],
		ext: "sh",
		file: (form) =>
			`#!/bin/bash\nload() { :; }\n${form}\nrun() {\n  load\n}\nrun\n`,
		reads: [
			"",
			"load a",
			"load-all a",
			"trap load EXIT",
			'trap "load" EXIT',
			"trap 'load' EXIT",
			'echo "x load"',
			"export -f load",
			'echo "$load"',
			"a=load",
			"load=1",
			"case $1 in load) ;; esac",
			"cat <<E\nload\nE",
			"# load",
		],
		binds: [
			"alias load=x",
			"unset -f load",
			"if x; then load() { :; }; fi",
			"function load { :; }",
			"source x.sh",
			'source "$DIR/x.sh"',
			". x.sh",
		],
	},
	{
		name: "bash, whole files",
		lib: ["lib.sh", "load() { :; }\n"],
		ext: "sh",
		file: (form) => `#!/bin/bash\n${form}\nrun() {\n  load\n}\nrun\n`,
		reads: ["function load { :; }"],
		// The function sources its file when it is called, not where it stands.
		binds: ['init() { source "$DIR/x.sh"; }\nload() { :; }\ninit'],
	},
];

describe("a name its own file or import answers (#6867)", () => {
	beforeEach(async () => {
		vi.resetModules();
		const { resetDispatchBaselines } =
			await import("../../clients/dispatch/integration.js");
		resetDispatchBaselines();
	}, 30_000);

	it.each(BOUND)(
		"$name: only the unanswered referrers are named",
		async ({ lib: [rel, body], bound, open }) => {
			expect(
				await namedReferrers({ [rel]: body, ...bound, ...open }, rel, "main"),
			).toEqual(Object.keys(open).sort());
		},
		60_000,
	);

	it.each(FORMS)(
		"$name: a read keeps the own definition, any other form does not",
		async ({ lib: [rel, body], ext, file, reads, binds }) => {
			const forms = new Map(
				[...reads, ...binds].map((form, i) => [`u${i}/u${i}.${ext}`, form]),
			);
			const files = [...forms].map(([name, form]) => [name, file(form)]);
			const named = await namedReferrers(
				{ [rel]: body, ...Object.fromEntries(files) },
				rel,
				"load",
			);
			expect(named.map((name) => forms.get(name)).sort()).toEqual(
				[...binds].sort(),
			);
		},
		60_000,
	);

	// Recurrence (#6871 review F3): the importer was bound while `__init__.py`
	// led elsewhere, and an edit there alone left it bound.
	it("an edit to another file or to its own brings the referrer back", async () => {
		const lib = "def load(x):\n    return x\n";
		const files = {
			"pkg/__init__.py": "from pkg.other import load\n",
			"pkg/mod.py": lib,
			"pkg/other.py": lib,
			"own.py": ownPy(""),
			"user.py": `from pkg import load\n\n${PY_RUN}`,
		};
		const named = (edit: [string, string]) =>
			namedReferrers(files, "pkg/mod.py", "load", edit);
		expect(
			await named(["pkg/__init__.py", "from pkg.mod import load\n"]),
		).toEqual(["user.py"]);
		expect(await named(["own.py", ownPy("load = speed.load")])).toEqual([
			"own.py",
			"user.py",
		]);
	}, 60_000);
});

describe("the cascade with a same-named sibling (#6867)", () => {
	beforeEach(async () => {
		vi.resetModules();
		const { resetDispatchBaselines } =
			await import("../../clients/dispatch/integration.js");
		resetDispatchBaselines();
	}, 30_000);

	it("a script that calls its own function leaves the run a leaf", async () => {
		const script = "function main() {}\nexport function run() { main(); }\n";
		const { run } = await cascadeAfterEdit(
			{
				kind: "jsts",
				files: {
					"a.mjs": `export ${script}`,
					"b.mjs": script,
				},
				edit: ["a.mjs", "function main()", "function main(x)"],
				dependent: "b.mjs",
				second: {},
			},
			{},
		);
		expect(run.indeterminate).toBeUndefined();
		expect(run.skipReason).toBe("no_neighbors");
	}, 60_000);

	// Recurrence (#6871 review F1): a barrel the graph cannot follow was read as
	// proof that its importer means something else, and the run read as a leaf.
	it("an importer behind an unresolved barrel keeps the run indeterminate", async () => {
		const { run } = await cascadeAfterEdit(
			{
				kind: "jsts",
				files: {
					"lib.mjs": "export function main(x) { return x; }\n",
					"other.mjs": "export function main() {}\n",
					"index.mjs": 'export * from "~/lib.mjs";\n',
					"user.mjs":
						'import { main } from "./index.mjs";\nexport function run() { main(); }\n',
				},
				edit: ["lib.mjs", "main(x)", "main(x, y)"],
				dependent: "user.mjs",
				second: {},
			},
			{},
		);
		expect(run.skipReason).toBe("indeterminate");
		expect(run.indeterminate?.detail).toContain("user.mjs");
	}, 60_000);
});
