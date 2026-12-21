/**
 * A root `ignore` line is anchored at its declaring file's directory, and the
 * `ignore` lists of layered files union (#5871).
 *
 * Recurrence this guards: `getProjectIgnoreMatcher` handed the loader's merged
 * `ignore` array to the matcher anchored at the matcher root, so `/gen/**` in a
 * folder above a repo hid `repo/gen` instead of that folder's `gen`, and with no
 * `.git` a nearer file's `ignore` array replaced the parent's. The twin field
 * `rules.<id>.ignorePaths` anchored at the file and unioned (#5738), so one line
 * list meant two different file sets.
 *
 * Every layout writes the SAME lines to `ignore` and `rules.r.ignorePaths` and
 * asks the production surface of each field. Both expected columns are written
 * by hand from gitignore rules, never read back from either field.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadProjectRulePolicy } from "../../clients/dispatch/finding-policy.js";
import { applyRulePolicy } from "../../clients/dispatch/rule-policy.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import {
	getProjectIgnoreMatcher,
	PROJECT_IGNORE_FRESHNESS_CADENCE_MS,
} from "../../clients/file-utils.js";
import {
	ignoreBaseDir,
	projectLocationFor,
} from "../../clients/config-resolve.js";
import { getGlobalIgnorePatterns } from "../../clients/lens-config.js";
import {
	loadPiLensProjectConfig,
	resetProjectLensConfigCache,
} from "../../clients/project-lens-config.js";
import { useConfigPath } from "../support/global-config.js";
import { removeTempDirSync } from "./test-utils.js";

const setConfigPath = useConfigPath();

let tmpDir: string;
let globalConfig: string;

beforeEach(() => {
	tmpDir = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-ignore-layers-")),
	);
	globalConfig = path.join(tmpDir, "global", "config.json");
	setConfigPath(globalConfig);
	resetProjectLensConfigCache();
});

afterEach(() => {
	vi.useRealTimers();
	resetProjectLensConfigCache();
	removeTempDirSync(tmpDir);
});

function writeJson(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(value));
}

function both(lines: readonly string[]): unknown {
	return { ignore: lines, rules: { r: { ignorePaths: lines } } };
}

interface Layout {
	readonly name: string;
	/** Directory holding `.git`, relative to the layout base. */
	readonly git?: string;
	/** Config directory (relative) to the lines written to both fields. */
	readonly files: Readonly<Record<string, readonly string[]>>;
	/** The config file's name; the canonical one unless stated. */
	readonly fileName?: string;
	readonly session: string;
	readonly probed: readonly string[];
	/** Of `probed`, what the `ignore` field hides. */
	readonly ignore: readonly string[];
	/** Of `probed`, what `ignorePaths` hides, where it differs from `ignore`. */
	readonly ignorePaths?: readonly string[];
}

const LAYOUTS: readonly Layout[] = [
	{
		name: "git: file at the git root",
		git: "a",
		files: { a: ["/gen/**"] },
		session: "a/b",
		probed: ["a/gen/x.ts", "a/b/gen/x.ts"],
		ignore: ["a/gen/x.ts"],
	},
	{
		name: "git: file below the git root",
		git: "a",
		files: { "a/b": ["/gen/**"] },
		session: "a",
		probed: ["a/gen/x.ts", "a/b/gen/x.ts"],
		ignore: ["a/b/gen/x.ts"],
	},
	{
		name: "git: one file above a repo with none (probe 1)",
		git: "work/repo",
		files: { work: ["/gen/**"] },
		session: "work/repo",
		probed: ["work/repo/gen/a.ts", "work/gen/b.ts"],
		// The matcher answers for nothing outside its root.
		ignore: [],
		ignorePaths: ["work/gen/b.ts"],
	},
	{
		name: "git: a path-bearing line above the repo reaches into it",
		git: "work/repo",
		files: { work: ["repo/gen/**"] },
		session: "work/repo",
		probed: ["work/repo/gen/a.ts", "work/repo/src/gen/a.ts"],
		ignore: ["work/repo/gen/a.ts"],
	},
	{
		name: "git: a slashless line above the repo matches at any depth",
		git: "work/repo",
		files: { work: ["*.gen.ts"] },
		session: "work/repo",
		probed: ["work/repo/x.gen.ts", "work/repo/src/y.gen.ts"],
		ignore: ["work/repo/x.gen.ts", "work/repo/src/y.gen.ts"],
	},
	{
		name: "git: a repo with its own file does not read above (#5291)",
		git: "work/repo",
		files: { work: ["*.gen.ts"], "work/repo": ["other/**"] },
		session: "work/repo",
		probed: ["work/repo/x.gen.ts", "work/repo/other/y.ts"],
		ignore: ["work/repo/other/y.ts"],
	},
	{
		name: "git: two files above a repo with none, nearest only (#5291)",
		git: "a/b/repo",
		files: { a: ["*.gen.ts"], "a/b": ["/repo/other/**"] },
		session: "a/b/repo",
		probed: ["a/b/repo/x.gen.ts", "a/b/repo/other/y.ts"],
		ignore: ["a/b/repo/other/y.ts"],
	},
	{
		name: "git: a repo with its own file and a nested package file does not read above (#5871)",
		git: "work/repo",
		files: {
			work: ["*.gen.ts"],
			"work/repo": ["root-out/**"],
			"work/repo/pkg": ["pkg-out/**"],
		},
		session: "work/repo",
		probed: [
			"work/repo/root-out/r.ts",
			"work/repo/pkg/x.gen.ts",
			"work/repo/pkg/root-out/a.ts",
			"work/repo/pkg/pkg-out/b.ts",
		],
		ignore: ["work/repo/root-out/r.ts", "work/repo/pkg/pkg-out/b.ts"],
	},
	{
		name: "git: session in a nested package with repo root config does not read above (#5871)",
		git: "work/repo",
		files: {
			work: ["*.gen.ts"],
			"work/repo": ["*.root.ts"],
			"work/repo/pkg": ["pkg-out/**"],
		},
		session: "work/repo/pkg",
		probed: [
			"work/repo/pkg/x.gen.ts",
			"work/repo/pkg/y.root.ts",
			"work/repo/pkg/pkg-out/b.ts",
		],
		ignore: ["work/repo/pkg/y.root.ts", "work/repo/pkg/pkg-out/b.ts"],
	},
	{
		name: "git: a repo with no root file but a nested package file inherits nearest outer only (#5871)",
		git: "a/b/repo",
		files: {
			a: ["*.outer.ts"],
			"a/b": ["*.near.ts"],
			"a/b/repo/pkg": ["pkg-out/**"],
		},
		session: "a/b/repo",
		probed: [
			"a/b/repo/pkg/x.outer.ts",
			"a/b/repo/pkg/y.near.ts",
			"a/b/repo/pkg/pkg-out/z.ts",
		],
		ignore: ["a/b/repo/pkg/y.near.ts", "a/b/repo/pkg/pkg-out/z.ts"],
	},
	{
		name: "no git: file at the session directory",
		files: { a: ["/gen/**"] },
		session: "a",
		probed: ["a/gen/x.ts", "a/b/gen/x.ts"],
		ignore: ["a/gen/x.ts"],
	},
	{
		name: "no git: session below the only file (probe 1)",
		files: { a: ["/gen/**"] },
		session: "a/b",
		probed: ["a/b/gen/a.ts", "a/gen/b.ts"],
		ignore: [],
		ignorePaths: ["a/gen/b.ts"],
	},
	{
		name: "no git: session below the only file, path-bearing line",
		files: { a: ["b/gen/**"] },
		session: "a/b",
		probed: ["a/b/gen/a.ts", "a/b/b/gen/a.ts"],
		ignore: ["a/b/gen/a.ts"],
	},
	{
		name: "no git: files at and above the session union (probe 2)",
		files: { a: ["*.gen.ts"], "a/b": ["gen-b/**"] },
		session: "a/b",
		probed: ["a/b/x.gen.ts", "a/b/gen-b/y.ts", "a/b/src/z.ts"],
		ignore: ["a/b/x.gen.ts", "a/b/gen-b/y.ts"],
	},
	{
		name: "no git: session two levels below both files",
		files: { a: ["/b/c/one/**"], "a/b": ["/c/two/**"] },
		session: "a/b/c",
		probed: ["a/b/c/one/x.ts", "a/b/c/two/x.ts", "a/b/c/three/x.ts"],
		ignore: ["a/b/c/one/x.ts", "a/b/c/two/x.ts"],
	},
	{
		name: "no git: file below the session",
		files: { a: ["*.gen.ts"], "a/b": ["/gen-b/**"] },
		session: "a",
		probed: ["a/b/x.gen.ts", "a/b/gen-b/y.ts", "a/gen-b/y.ts"],
		ignore: ["a/b/x.gen.ts", "a/b/gen-b/y.ts"],
	},
	{
		name: "no git: a lone legacy pi-lens.json above the session",
		files: { a: ["b/gen/**"] },
		fileName: "pi-lens.json",
		session: "a/b",
		probed: ["a/b/gen/a.ts", "a/b/b/gen/a.ts"],
		ignore: ["a/b/gen/a.ts"],
	},
];

function finding(filePath: string): Diagnostic {
	return {
		id: `r:${filePath}`,
		message: "r",
		filePath,
		severity: "warning",
		semantic: "warning",
		tool: "ast-grep",
		rule: "r",
		line: 1,
	};
}

/** Build one layout under `base`; return what each field hides of `probed`. */
function hidden(
	base: string,
	layout: Pick<Layout, "git" | "files" | "fileName" | "session" | "probed">,
): { ignore: string[]; ignorePaths: string[] } {
	if (layout.git !== undefined) {
		fs.mkdirSync(path.join(base, layout.git, ".git"), { recursive: true });
	}
	for (const [dir, lines] of Object.entries(layout.files)) {
		writeJson(
			path.join(base, dir, layout.fileName ?? ".pi-lens.json"),
			both(lines),
		);
	}
	const session = path.join(base, layout.session);
	fs.mkdirSync(session, { recursive: true });
	const absolute = layout.probed.map((rel) => path.join(base, rel));
	const matcher = getProjectIgnoreMatcher(session);
	const kept = new Set(
		applyRulePolicy(absolute.map(finding), loadProjectRulePolicy(session), {
			root: session,
			filePath: session,
		}).map((d) => d.filePath),
	);
	return {
		ignore: layout.probed.filter((_rel, i) =>
			matcher.isIgnored(absolute[i] as string, false),
		),
		ignorePaths: layout.probed.filter(
			(_rel, i) => !kept.has(absolute[i] as string),
		),
	};
}

describe("root `ignore` anchoring and merge, per layout (#5871)", () => {
	it.each(LAYOUTS)("$name", (layout) => {
		expect(hidden(tmpDir, layout)).toEqual({
			ignore: layout.ignore,
			ignorePaths: layout.ignorePaths ?? layout.ignore,
		});
	});

	// Recurrence: the property ran with no `.git`, so the git-root ceiling
	// (`ignore` stopped at the repo, `ignorePaths` read to `$HOME`) never split.
	it("both fields answer alike for any no-negation lines in a two-file chain, with or without a repo", async () => {
		const line = fc.constantFrom(
			"*.gen.ts",
			"/gen/**",
			"gen/",
			"b/gen/**",
			"/b/src/*.ts",
			"src/**",
		);
		const lines = fc.uniqueArray(line, { maxLength: 3 });
		let run = 0;
		await fc.assert(
			fc.asyncProperty(
				lines,
				lines,
				fc.constantFrom("a", "a/b", "a/b/src"),
				fc.constantFrom(undefined, "a", "a/b"),
				(outer, inner, session, git) => {
					resetProjectLensConfigCache();
					const result = hidden(path.join(tmpDir, `run${run++}`), {
						files: { a: outer, "a/b": inner },
						git,
						session,
						// Under the deepest session: the matcher answers for its
						// root only.
						probed: [
							"a/b/src/x.ts",
							"a/b/src/y.gen.ts",
							"a/b/src/gen/z.ts",
							"a/b/src/b/gen/w.ts",
						],
					});
					expect(result.ignore).toEqual(result.ignorePaths);
				},
			),
			{ numRuns: 60 },
		);
	});
});

describe("cross-file `!` in the `ignore` field (#5871)", () => {
	function matcherAt(session: string, outer: string[], inner: string[]) {
		writeJson(path.join(tmpDir, "a/.pi-lens.json"), { ignore: outer });
		writeJson(path.join(tmpDir, "a/b/.pi-lens.json"), { ignore: inner });
		return getProjectIgnoreMatcher(path.join(tmpDir, session));
	}

	it("a nearer file's `!` lifts a parent line", () => {
		const matcher = matcherAt("a/b", ["*.gen.ts"], ["!keep.gen.ts"]);
		expect(matcher.isIgnored(path.join(tmpDir, "a/b/keep.gen.ts"))).toBe(false);
		expect(matcher.isIgnored(path.join(tmpDir, "a/b/other.gen.ts"))).toBe(true);
	});

	it("a parent file's `!` does not lift a nearer line", () => {
		const matcher = matcherAt("a/b", ["!keep.gen.ts"], ["*.gen.ts"]);
		expect(matcher.isIgnored(path.join(tmpDir, "a/b/keep.gen.ts"))).toBe(true);
	});

	it("a file above the repo still lifts a root .gitignore line", () => {
		fs.mkdirSync(path.join(tmpDir, "work/repo/.git"), { recursive: true });
		fs.writeFileSync(path.join(tmpDir, "work/repo/.gitignore"), "*.gen.ts\n");
		writeJson(path.join(tmpDir, "work/.pi-lens.json"), {
			ignore: ["!keep.gen.ts"],
		});
		const root = path.join(tmpDir, "work/repo");
		const matcher = getProjectIgnoreMatcher(root);
		expect(matcher.isIgnored(path.join(root, "keep.gen.ts"))).toBe(false);
		expect(matcher.isIgnored(path.join(root, "other.gen.ts"))).toBe(true);
	});

	it("a global line stays anchored at the matcher root, below the project files", () => {
		writeJson(globalConfig, { ignore: ["/gen/**", "*.gen.ts"] });
		writeJson(path.join(tmpDir, "a/.pi-lens.json"), {
			ignore: ["!keep.gen.ts"],
		});
		const root = path.join(tmpDir, "a/b");
		fs.mkdirSync(root, { recursive: true });
		const matcher = getProjectIgnoreMatcher(root);
		expect(matcher.isIgnored(path.join(root, "gen/x.ts"))).toBe(true);
		expect(matcher.isIgnored(path.join(root, "keep.gen.ts"))).toBe(false);
		expect(matcher.isIgnored(path.join(root, "other.gen.ts"))).toBe(true);
	});
});

describe("git-root ceiling agreement between `ignore` and `ignorePaths` (#5871)", () => {
	it("a repo config that sets no ignorePaths still drops an outer file's ignorePaths", () => {
		const repo = path.join(tmpDir, "work", "repo");
		fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
		writeJson(path.join(tmpDir, "work", ".pi-lens.json"), both(["*.gen.ts"]));
		// Repo has its own config, with no `ignore` and no `rules`.
		writeJson(path.join(repo, ".pi-lens.json"), { autofix: { enabled: true } });

		const target = path.join(repo, "x.gen.ts");
		expect(getProjectIgnoreMatcher(repo).isIgnored(target, false)).toBe(false);
		const kept = applyRulePolicy(
			[finding(target)],
			loadProjectRulePolicy(repo),
			{
				root: repo,
				filePath: repo,
			},
		);
		expect(kept.map((d) => d.filePath)).toEqual([target]);
	});

	// Recurrence: counting an LSP-scoped legacy `pi-lsp.json` at the git root as
	// the repo's own project config would drop the outer file's `ignorePaths`
	// while `ignore` keeps its lines, the split #5871 closes.
	it("a legacy pi-lsp.json at the git root does not count as repo config", () => {
		const repo = path.join(tmpDir, "work", "repo");
		fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
		writeJson(path.join(tmpDir, "work", ".pi-lens.json"), both(["*.gen.ts"]));
		writeJson(path.join(repo, "pi-lsp.json"), { servers: {} });

		const target = path.join(repo, "x.gen.ts");
		const kept = applyRulePolicy(
			[finding(target)],
			loadProjectRulePolicy(repo),
			{ root: repo, filePath: repo },
		);
		expect({
			ignore: getProjectIgnoreMatcher(repo).isIgnored(target, false),
			ignorePaths: kept.length === 0,
		}).toEqual({ ignore: true, ignorePaths: true });
	});

	it("a repo with its own config still applies global ignorePaths while dropping outer files", () => {
		const repo = path.join(tmpDir, "work", "repo");
		fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
		writeJson(globalConfig, both(["*.global.ts"]));
		writeJson(path.join(tmpDir, "work", ".pi-lens.json"), both(["*.outer.ts"]));
		writeJson(path.join(repo, ".pi-lens.json"), both(["*.repo.ts"]));

		const probed = [
			path.join(repo, "a.global.ts"),
			path.join(repo, "b.outer.ts"),
			path.join(repo, "c.repo.ts"),
		];
		const matcher = getProjectIgnoreMatcher(repo);
		expect(probed.filter((p) => matcher.isIgnored(p, false))).toEqual([
			path.join(repo, "a.global.ts"),
			path.join(repo, "c.repo.ts"),
		]);
		const kept = new Set(
			applyRulePolicy(probed.map(finding), loadProjectRulePolicy(repo), {
				root: repo,
				filePath: repo,
			}).map((d) => d.filePath),
		);
		expect(probed.filter((p) => !kept.has(p))).toEqual([
			path.join(repo, "a.global.ts"),
			path.join(repo, "c.repo.ts"),
		]);
	});
});

describe("ignoreBaseDir's resolve axis per path shape", () => {
	it("a Windows-shaped root anchors its descendant file on the win32 axis, on POSIX", () => {
		// Host `path.resolve` on a POSIX host reads `C:\repo` as a relative
		// name and lands the anchor under the process cwd, not `C:\repo\pkg`
		// (#5880 r1). The assertion holds on every host after the fix; before
		// it, only a POSIX host answers the wrong anchor.
		const document = {
			file: "C:\\repo\\pkg\\.pi-lens.json",
			location: projectLocationFor("C:\\repo\\pkg\\.pi-lens.json"),
		};
		expect(ignoreBaseDir(document, "C:\\repo")).toBe("C:\\repo\\pkg");
	});
});

describe("the merged `ignore` list (#5871)", () => {
	it("the loader returns every layered file's lines, outermost first", () => {
		writeJson(path.join(tmpDir, "a/.pi-lens.json"), { ignore: ["one"] });
		writeJson(path.join(tmpDir, "a/b/.pi-lens.json"), { ignore: ["two"] });
		// Per file, outermost first: the shape the matcher matches (#5880 r1 —
		// the merged `ignore` list had no production consumer and is gone).
		expect(
			loadPiLensProjectConfig(path.join(tmpDir, "a/b")).ignoreScopes.map(
				(scope) => scope.patterns,
			),
		).toEqual([["one"], ["two"]]);
	});

	it("a nearer non-array `ignore` or non-string member drops alone", () => {
		writeJson(path.join(tmpDir, "a/.pi-lens.json"), { ignore: ["one"] });
		writeJson(path.join(tmpDir, "a/b/.pi-lens.json"), { ignore: "two" });
		writeJson(path.join(tmpDir, "a/b/c/.pi-lens.json"), {
			ignore: [3, "three"],
		});
		const session = path.join(tmpDir, "a/b/c");
		// Per file, outermost first: the nearer file's non-array drops alone,
		// and the malformed members drop with it (#5880 r1 — the merged list is
		// gone; the matcher reads these per-file lists).
		expect(
			loadPiLensProjectConfig(session).ignoreScopes.map(
				(scope) => scope.patterns,
			),
		).toEqual([["one"], [], ["three"]]);
		const matcher = getProjectIgnoreMatcher(session);
		expect(matcher.isIgnored(path.join(session, "one"))).toBe(true);
		expect(matcher.isIgnored(path.join(session, "three"))).toBe(true);
		expect(matcher.isIgnored(path.join(session, "two"))).toBe(false);
	});

	it("the global parser keeps the string members of an old list", () => {
		writeJson(globalConfig, { ignore: ["one", 2, "three"] });
		expect(getGlobalIgnorePatterns(globalConfig)).toEqual(["one", "three"]);
		writeJson(globalConfig, { ignore: "one" });
		expect(getGlobalIgnorePatterns(globalConfig)).toEqual([]);
	});

	it("a farther layered file created mid-session reaches the cached matcher", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		// Only the nearer file exists when the matcher is first built, so the
		// cached key holds the nearer file alone and the farther directory holds
		// no signature at all — creation is the axis the edit path never exercises.
		writeJson(path.join(tmpDir, "a/b/.pi-lens.json"), { ignore: ["near.ts"] });
		const session = path.join(tmpDir, "a/b");
		const verdict = (name: string) =>
			getProjectIgnoreMatcher(session).isIgnored(path.join(session, name));
		expect(verdict("near.ts")).toBe(true);
		expect(verdict("outer.ts")).toBe(false);
		// The farther file appears mid-session; the next freshness check after
		// the cadence window must see it, the same bound an edit to a farther
		// file already has.
		writeJson(path.join(tmpDir, "a/.pi-lens.json"), { ignore: ["outer.ts"] });
		vi.advanceTimersByTime(PROJECT_IGNORE_FRESHNESS_CADENCE_MS + 1);
		expect(verdict("outer.ts")).toBe(true);
		expect(verdict("near.ts")).toBe(true);
	});

	// Recurrence (#5880 r2 F5): the sweep re-statted only the candidates cached
	// at fill time, so a `.git` created in or removed from a chain directory
	// moved the loader's chain while the matcher kept serving the old one, with
	// no signature moving, unbounded. Both directions, through the production
	// matcher, with the loader's own scopes as the oracle.
	it("a .git created in the matcher root drops the farther file's lines", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		writeJson(path.join(tmpDir, "a/.pi-lens.json"), { ignore: ["out.ts"] });
		writeJson(path.join(tmpDir, "a/b/.pi-lens.json"), { ignore: ["in.ts"] });
		const session = path.join(tmpDir, "a/b");
		const verdict = (name: string) =>
			getProjectIgnoreMatcher(session).isIgnored(path.join(session, name));
		expect(verdict("out.ts")).toBe(true);
		fs.mkdirSync(path.join(session, ".git"));
		vi.advanceTimersByTime(PROJECT_IGNORE_FRESHNESS_CADENCE_MS + 1);
		// The loader stops at the new boundary, so the matcher must too.
		expect(
			loadPiLensProjectConfig(session).ignoreScopes.map((s) => s.patterns),
		).toEqual([["in.ts"]]);
		expect(verdict("out.ts")).toBe(false);
		expect(verdict("in.ts")).toBe(true);
	});

	it("a .git removed from the matcher root adds the farther file's lines", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		writeJson(path.join(tmpDir, "a/.pi-lens.json"), { ignore: ["out.ts"] });
		writeJson(path.join(tmpDir, "a/b/.pi-lens.json"), { ignore: ["in.ts"] });
		const session = path.join(tmpDir, "a/b");
		fs.mkdirSync(path.join(session, ".git"));
		const verdict = (name: string) =>
			getProjectIgnoreMatcher(session).isIgnored(path.join(session, name));
		expect(verdict("out.ts")).toBe(false);
		fs.rmdirSync(path.join(session, ".git"));
		vi.advanceTimersByTime(PROJECT_IGNORE_FRESHNESS_CADENCE_MS + 1);
		expect(
			loadPiLensProjectConfig(session).ignoreScopes.map((s) => s.patterns),
		).toEqual([["out.ts"], ["in.ts"]]);
		expect(verdict("out.ts")).toBe(true);
		expect(verdict("in.ts")).toBe(true);
	});

	// Recurrence (#5880 r2): a sweep that compares the chain wrongly reads every
	// window as a change and rebuilds the matcher each cadence, dropping its
	// verdict memo (and `getModuleSourceFiles`, which keys on matcher identity).
	it("an unchanged chain keeps the same matcher across the cadence window", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		writeJson(path.join(tmpDir, "a/.pi-lens.json"), { ignore: ["out.ts"] });
		writeJson(path.join(tmpDir, "a/b/.pi-lens.json"), { ignore: ["in.ts"] });
		const session = path.join(tmpDir, "a/b");
		const first = getProjectIgnoreMatcher(session);
		vi.advanceTimersByTime(PROJECT_IGNORE_FRESHNESS_CADENCE_MS + 1);
		expect(getProjectIgnoreMatcher(session)).toBe(first);
	});

	// Recurrence (#5880 r4): the build's chain stamp comes from the loader's
	// discovery, which returns it from a single-file branch and a layered one.
	// A stamp that differs from the sweep's fresh walk on an unchanged chain
	// rebuilds every window; the test above covers the layered branch.
	it("an unchanged single-file chain keeps the same matcher across the cadence window", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		writeJson(path.join(tmpDir, "a/b/.pi-lens.json"), { ignore: ["in.ts"] });
		const session = path.join(tmpDir, "a/b");
		const first = getProjectIgnoreMatcher(session);
		vi.advanceTimersByTime(PROJECT_IGNORE_FRESHNESS_CADENCE_MS + 1);
		expect(getProjectIgnoreMatcher(session)).toBe(first);
	});

	// Recurrence (#5880 r4, Greptile PRRT_kwDORt8rec6-Wto4): a build read the
	// loader's cached discovery, up to one cadence old, but stamped the chain
	// from a walk taken after the read. A canonical file created above the
	// discovery's tracked directories in that gap was stamped as seen without
	// being read, so no sweep ever rebuilt: the matcher never served its lines
	// while the loader did. Each cell builds the matcher on a lagging discovery
	// and asks again two cadence windows later, the bound once the chain is
	// stamped from the read; the loader's own scopes are the oracle.
	describe("a build on a lagging discovery (#5880 r4)", () => {
		const C = PROJECT_IGNORE_FRESHNESS_CADENCE_MS;
		const verdictIn =
			(session: string) =>
			(name: string): boolean =>
				getProjectIgnoreMatcher(session).isIgnored(path.join(session, name));
		const loaderScopes = (session: string) =>
			loadPiLensProjectConfig(session).ignoreScopes.map((s) => s.patterns);

		// A foreign load refreshes the discovery one window after the matcher was
		// built, so the matcher's sweep falls due 200 ms after `create` runs,
		// while the discovery it rebuilds on still predates the created file.
		function createDuringStagger(session: string, create: () => void): void {
			vi.advanceTimersByTime(C);
			loadPiLensProjectConfig(session);
			vi.advanceTimersByTime(100);
			create();
			vi.advanceTimersByTime(100);
			getProjectIgnoreMatcher(session);
			vi.advanceTimersByTime(C + 1);
		}

		it("a sweep rebuild after a foreign load serves the created file (cell A)", () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			writeJson(path.join(tmpDir, "a/b/.pi-lens.json"), { ignore: ["in.ts"] });
			const session = path.join(tmpDir, "a/b");
			const verdict = verdictIn(session);
			expect(verdict("out.ts")).toBe(false);
			createDuringStagger(session, () =>
				writeJson(path.join(tmpDir, "a/.pi-lens.json"), { ignore: ["out.ts"] }),
			);
			expect(verdict("out.ts")).toBe(true);
			expect(loaderScopes(session)).toEqual([["out.ts"], ["in.ts"]]);
		});

		it("a first build on a discovery older than the created file serves it (cell E)", () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			writeJson(path.join(tmpDir, "a/b/.pi-lens.json"), { ignore: ["in.ts"] });
			const session = path.join(tmpDir, "a/b");
			const verdict = verdictIn(session);
			loadPiLensProjectConfig(session);
			vi.advanceTimersByTime(10);
			writeJson(path.join(tmpDir, "a/.pi-lens.json"), { ignore: ["out.ts"] });
			vi.advanceTimersByTime(10);
			verdict("out.ts");
			vi.advanceTimersByTime(C + 1);
			expect(verdict("out.ts")).toBe(true);
			expect(loaderScopes(session)).toEqual([["out.ts"], ["in.ts"]]);
		});

		it("a rebuild for an edited nearest file, with no sweep due, serves the created file (cell M)", () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const nearest = path.join(tmpDir, "a/b/.pi-lens.json");
			writeJson(nearest, { ignore: ["in.ts"] });
			const session = path.join(tmpDir, "a/b");
			const verdict = verdictIn(session);
			expect(verdict("out.ts")).toBe(false);
			vi.advanceTimersByTime(100);
			writeJson(path.join(tmpDir, "a/.pi-lens.json"), { ignore: ["out.ts"] });
			vi.advanceTimersByTime(100);
			// An in-place edit moves the nearest file's key but no directory mtime.
			writeJson(nearest, { ignore: ["in.ts", "y.ts"] });
			vi.advanceTimersByTime(100);
			expect(verdict("y.ts")).toBe(true);
			vi.advanceTimersByTime(C + 1);
			expect(verdict("out.ts")).toBe(true);
			expect(loaderScopes(session)).toEqual([["out.ts"], ["in.ts", "y.ts"]]);
		});

		it("a file created above a layered chain's outermost file is served (cell L)", () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			writeJson(path.join(tmpDir, "c/a/b/.pi-lens.json"), {
				ignore: ["in.ts"],
			});
			writeJson(path.join(tmpDir, "c/a/.pi-lens.json"), { ignore: ["mid.ts"] });
			const session = path.join(tmpDir, "c/a/b");
			const verdict = verdictIn(session);
			expect(verdict("top.ts")).toBe(false);
			createDuringStagger(session, () =>
				writeJson(path.join(tmpDir, "c/.pi-lens.json"), { ignore: ["top.ts"] }),
			);
			expect(verdict("top.ts")).toBe(true);
			expect(verdict("mid.ts")).toBe(true);
			expect(loaderScopes(session)).toEqual([
				["top.ts"],
				["mid.ts"],
				["in.ts"],
			]);
		});

		it("a canonical file created above a legacy nearest file replaces its lines (cell F)", () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			writeJson(path.join(tmpDir, "a/b/pi-lens.json"), {
				ignore: ["legacy.ts"],
			});
			const session = path.join(tmpDir, "a/b");
			const verdict = verdictIn(session);
			expect(verdict("legacy.ts")).toBe(true);
			createDuringStagger(session, () =>
				writeJson(path.join(tmpDir, "a/.pi-lens.json"), { ignore: ["out.ts"] }),
			);
			// #5740: once a canonical file is in the chain, the legacy one loses.
			expect(verdict("out.ts")).toBe(true);
			expect(verdict("legacy.ts")).toBe(false);
			expect(loaderScopes(session)).toEqual([["out.ts"]]);
		});
	});

	it("an edit to a farther layered file reaches the cached matcher", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const outer = path.join(tmpDir, "a/.pi-lens.json");
		writeJson(outer, { ignore: ["old.ts"] });
		writeJson(path.join(tmpDir, "a/b/.pi-lens.json"), {
			ignore: ["near.ts"],
		});
		const session = path.join(tmpDir, "a/b");
		const verdict = (name: string) =>
			getProjectIgnoreMatcher(session).isIgnored(path.join(session, name));
		expect(verdict("old.ts")).toBe(true);
		writeJson(outer, { ignore: ["newer-name.ts"] });
		vi.advanceTimersByTime(PROJECT_IGNORE_FRESHNESS_CADENCE_MS + 1);
		expect(verdict("newer-name.ts")).toBe(true);
		expect(verdict("near.ts")).toBe(true);
	});
});
