// flake-shape: real-process-spawn — hideSpawns patches node:child_process for a
// whole process (#6475); only a real child shows that named ESM imports take it.
/**
 * The linter nightly's selection and verdicts (#6475). Its recurrence is the
 * shape of #6733: a check that passed because the tool ran, not because it
 * found the error, so an excluded or unconfigured file read checked and clean.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { RunnerRegistry } from "../../clients/dispatch/dispatcher.js";
import { registerDefaultRunners } from "../../clients/dispatch/runners/index.js";
import { mergeWindowsEnvironment } from "../../clients/safe-spawn.js";
import { shouldAutoInstallTool } from "../../clients/tool-policy.js";
import { parseOptions, UsageError } from "../../scripts/lib/local-nightly.mjs";
import { absentEnv } from "../../scripts/lib/smoke-absent.mjs";
import {
	CACHE_FOLDERS,
	changedPaths,
	DECLARED_SKIPS,
	declare,
	judgeAutofix,
	judgeEvent,
	judgeFolder,
	KNOWN_DEFECTS,
	LINTER_EVENTS,
	linterNames,
	NOT_LINTERS,
	type Observation,
} from "../../scripts/lib/smoke-linter-events.mjs";
import { SCANNER_EVENTS } from "../../scripts/lib/smoke-scanner-events.mjs";
import { observe } from "../../scripts/lib/smoke-scanner-run.mjs";
import {
	AUTOFIX_FIXTURES,
	FIXTURES,
	runLinterEvents,
	snapshotTree,
} from "../../scripts/smoke-tools.mjs";
import { setupTestEnvironment } from "../clients/test-utils.js";

const clean: Observation = { status: "succeeded", diagnostics: [] };
const found: Observation = {
	status: "failed",
	failureKind: "blocking_diagnostics",
	diagnostics: [{ rule: "F401" }],
};
const absent: Observation = {
	status: "skipped",
	skipReason: "not-installed",
	diagnostics: [],
};
const refused: Observation = {
	status: "skipped",
	skipFault: "rejected-invocation",
	diagnostics: [],
};

const stopped: Observation = {
	status: "skipped",
	skipFault: "did-not-run",
	diagnostics: [],
};
const failedWith = (failureKind: string): Observation => ({
	status: "failed",
	failureKind,
	diagnostics: [{}],
});
const skippedWith = (skipReason: string): Observation => ({
	status: "skipped",
	skipReason,
	diagnostics: [],
});
const crashed = failedWith("exception");
const cutShort: Observation = { ...found, failureKind: "did-not-run" };
const excluded: Observation = {
	status: "skipped",
	skipReason: "no-files-matched",
	diagnostics: [],
};

describe("--linters selection", () => {
	it("runs the named linters in their own layer", () => {
		expect(parseOptions(["--linters=ruff-lint,yamllint"])).toMatchObject({
			layers: ["linters"],
			linters: ["ruff-lint", "yamllint"],
			names: ["ruff-lint", "yamllint"],
		});
		expect(parseOptions(["--linters=all"])).toMatchObject({
			layers: ["linters"],
			names: [],
		});
	});

	// A mistyped name that ran nothing would read as a green night.
	it("refuses an unknown name and lists the valid ones", () => {
		expect(() => parseOptions(["--linters=rufff"])).toThrow(UsageError);
		expect(() => parseOptions(["--linters=rufff"])).toThrow(/ruff-lint/);
	});

	it.each([
		["--all", ["--linters=all", "--all"]],
		["a server name", ["--linters=all", "go"]],
		["--layers", ["--linters=all", "--layers=lsp"]],
	])("refuses %s beside it", (_label, argv) => {
		expect(() => parseOptions(argv)).toThrow(UsageError);
	});
});

describe("the rows", () => {
	// A linter given a fixture row but no events would never be asked whether
	// its clean is honest.
	it("has events for exactly the linters that have a fixture row", () => {
		const targets = new Set(FIXTURES.flatMap((f) => f.targets ?? []));
		targets.delete("lsp");
		expect([...targets].sort()).toEqual(linterNames().sort());
	});

	// #6475: a new runner must not arrive without events, or its clean verdict
	// is never asked for. Events for a name no runner has would never run.
	it("has events or a stated reason for every registered runner", () => {
		const registry = new RunnerRegistry();
		registerDefaultRunners(registry);
		const registered = registry.list().map((runner) => runner.id);
		const covered = [...linterNames(), ...Object.keys(NOT_LINTERS)];
		expect([...covered].sort()).toEqual([...registered].sort());
		for (const reason of Object.values(NOT_LINTERS)) {
			expect(reason).not.toBe("");
		}
	});

	it("names a fixture row and an autofix row that exist", () => {
		for (const [name, spec] of Object.entries(LINTER_EVENTS)) {
			const main = FIXTURES.find(
				(f) => f.lang === spec.row && f.targets?.includes(name),
			);
			expect(main, name).toBeDefined();
			if ("row" in spec.autofix) {
				const lang = spec.autofix.row;
				const fx = AUTOFIX_FIXTURES.find((f) => f.lang === lang);
				expect(fx?.expected, name).toBeTypeOf("string");
			}
		}
	});

	it("keys every known defect and declared skip to a linter", () => {
		for (const key of Object.keys(KNOWN_DEFECTS)) {
			expect(linterNames()).toContain(key.split("/")[0]);
		}
		for (const name of Object.keys(DECLARED_SKIPS)) {
			expect(linterNames()).toContain(name);
		}
	});
});

describe("judging an event", () => {
	it.each([
		["planted", found, "F401", "ok"],
		["planted", found, "E501", "wrong"],
		["planted", clean, undefined, "wrong"],
		["planted", absent, "F401", "skip"],
		["planted", refused, "F401", "wrong"],
		["fixed", clean, undefined, "ok"],
		["fixed", found, undefined, "wrong"],
		["fixed", absent, undefined, "skip"],
		["ignored", clean, undefined, "wrong"],
		// #6736 review: each of these passed as "not clean" without an answer.
		["ignored", absent, undefined, "skip"],
		["ignored", undefined, undefined, "skip"],
		["ignored", stopped, undefined, "skip"],
		["broken", stopped, undefined, "skip"],
		["broken", cutShort, undefined, "skip"],
		["ignored", excluded, undefined, "ok"],
		["broken", clean, undefined, "wrong"],
		["broken", refused, undefined, "ok"],
		[
			"broken",
			{ ...clean, inconclusive: true } as Observation,
			undefined,
			"skip",
		],
		["broken", crashed, undefined, "skip"],
		["planted", crashed, "F401", "skip"],
		["broken", failedWith("timeout"), undefined, "skip"],
		["broken", skippedWith("not-compiled"), undefined, "skip"],
		["broken", failedWith("parser_error"), "F401", "ok"],
		[
			"broken",
			{ ...found, failureKind: "unconfirmed_output" } as Observation,
			"F401",
			"ok",
		],
		["broken", skippedWith("probe-rejected"), undefined, "ok"],
		["broken", skippedWith("build-failed"), undefined, "ok"],
		// The tool dropped the config and linted with its defaults.
		["broken", found, "F401", "wrong"],
		["ignored", found, "F401", "ok"],
	])("%s on %o (rule %s) is %s", (event, seen, rule, kind) => {
		expect(judgeEvent(event, seen, { rule }).kind).toBe(kind);
	});

	// PR #6747 review: a killed tool reads `did-not-run` too, and passed the row.
	it.each([
		["ruff exited 2: no such plugin", "ok"],
		["ruff was killed by SIGTERM", "skip"],
		[undefined, "skip"],
	])("takes a stop only with the declared words (%s: %s)", (notRun, kind) => {
		const context = { didNotRun: "no such plugin", notRun };
		expect(judgeEvent("broken", stopped, context).kind).toBe(kind);
	});

	// helm reports a broken chart and a broken template under one id.
	it("takes the planted rule on a broken config only where the row says so", () => {
		const context = { rule: "F401", sameRule: true };
		expect(judgeEvent("broken", found, context).kind).toBe("ok");
	});

	// Without a corrected file that reads clean, "not clean" says nothing
	// about the ignore setting or the broken config.
	it.each(["ignored", "broken"])("%s proves nothing unproven", (event) => {
		expect(judgeEvent(event, found, { proven: false }).kind).toBe("skip");
	});

	it.each([
		[true, "x\n", "ok"],
		[true, "x\ny\n", "wrong"],
		[false, "x\n", "skip"],
	])("autofix attempted=%s leaving %j is %s", (attempted, after, kind) => {
		expect(judgeAutofix({ attempted, after, expected: "x\n" }).kind).toBe(kind);
	});
});

describe("declaring a row", () => {
	const wrong = {
		kind: "wrong",
		detail: "reads clean",
		got: "clean",
	} as const;
	const ok = { kind: "ok", detail: "found" } as const;
	const skip = { kind: "skip", detail: "not installed" } as const;
	const lists = {
		known: { "a/broken": { issue: 1, got: "clean" as const } },
		skips: { b: "no toolchain" },
	};

	it("passes, fails or marks a known defect", () => {
		expect(declare("a", "fixed", ok, lists).state).toBe("pass");
		expect(declare("a", "fixed", wrong, lists).state).toBe("fail");
		expect(declare("a", "broken", wrong, lists)).toEqual({
			state: "known-defect",
			detail: "known defect #1: reads clean",
		});
	});

	it("reds a crash on a known defect and keeps its text", () => {
		const threw = { kind: "threw", detail: "dispatch threw: boom" } as const;
		const judged = declare("a", "broken", threw, lists);
		expect(judged.state).toBe("fail");
		expect(judged.detail).toContain("boom");
	});

	// A fixed defect left in the list would hide its own regression.
	it("reds a known defect that now passes", () => {
		const judged = declare("a", "broken", ok, lists);
		expect(judged.state).toBe("fail");
		expect(judged.detail).toContain("stale");
	});

	// A tool that did not run is not a pass, listed defect or not.
	it("reds a skip unless the linter's skip is declared", () => {
		expect(declare("a", "fixed", skip, lists).state).toBe("fail");
		expect(declare("a", "broken", skip, lists).state).toBe("fail");
		expect(declare("b", "fixed", skip, lists).state).toBe("skip");
	});
});

// #6744: a `.prisma` edit with no prisma reached `npx --no prisma`, and no
// nightly event hid a tool, so nothing showed what a linter says without one.
// Recurrence (#6475): the Windows nightly read the vitest entry as stale, the
// Linux one still needed it.
describe("a defect of one platform", () => {
	const known = {
		"a/failing": { issue: 1, got: "clean" as const, platforms: ["linux"] },
	};
	const ok = { kind: "ok" as const, detail: "good" };
	const wrong = {
		kind: "wrong" as const,
		got: "clean" as const,
		detail: "bad",
	};
	const on = (platform: string, judged: typeof ok | typeof wrong) =>
		declare("a", "failing", judged, { skips: {}, known, platform }).state;

	it("excuses its answer there and nowhere else", () => {
		expect(on("linux", wrong)).toBe("known-defect");
		expect(on("win32", wrong)).toBe("fail");
	});

	it("is stale only where it holds", () => {
		expect(on("linux", ok)).toBe("fail");
		expect(on("win32", ok)).toBe("pass");
	});
});

// Recurrence (#6475): govulncheck read a corrected project as failing for four
// standard-library advisories of the runner's toolchain.
describe("a live advisory database's clean read", () => {
	const planted = "govulncheck:GO-1";
	const read = (rules: string[], event = "fixed") =>
		observe(
			{
				text: "go.mod",
				ran: true,
				diagnostics: rules.map((rule) => ({
					rule,
					filePath: "/p/go.mod",
				})),
			},
			{ event, root: "/p", advisories: { tool: "govulncheck", planted } },
		);

	it.each(["fixed", "ignored"])(
		"%s: names another advisory and reads clean",
		(event) => {
			const seen = read(["govulncheck:GO-2"], event);
			expect(seen.unplanted).toEqual(["govulncheck:GO-2"]);
			expect(judgeEvent("fixed", seen).kind).toBe("ok");
		},
	);

	it.each([
		["the planted id", planted],
		["another kind of finding", "trivy-secret:github-pat"],
	])("still fails on %s", (_name, rule) => {
		const seen = read(["govulncheck:GO-2", rule]);
		expect(judgeEvent("fixed", seen).kind).toBe("wrong");
	});

	it("drops nothing from a row that must find", () => {
		expect(read(["govulncheck:GO-2"], "planted").unplanted).toEqual([]);
	});

	it("is declared by the scanners that fetch their database", () => {
		expect(
			Object.entries(SCANNER_EVENTS)
				.filter(([, spec]) => spec.liveAdvisories)
				.map(([tool]) => tool),
		).toEqual(["trivy", "govulncheck"]);
	});
});

describe("the absent event", () => {
	/** Linters whose installer id is not their runner id. */
	const TOOL_OF: Record<string, string> = {
		"ruff-lint": "ruff",
		"helm-lint": "helm",
		"helm-render": "helm",
		"biome-check-json": "biome",
		"trivy-config": "trivy",
	};

	it("is declared for every linter pi-lens does not install", () => {
		for (const [name, spec] of Object.entries(LINTER_EVENTS)) {
			expect("hide" in spec.absent, name).toBe(
				!shouldAutoInstallTool(TOOL_OF[name] ?? name),
			);
		}
	});

	it.each([
		["ok", absent],
		["wrong", clean],
		["wrong", found],
		["wrong", excluded],
		["wrong", refused],
		["wrong", skippedWith("install-disabled")],
	] as const)("judges %s", (kind, seen) => {
		expect(judgeEvent("absent", seen).kind).toBe(kind);
	});

	// lane: Unit tests (Linux). Skipped on Windows: the shadow PATH is built from
	// file symlinks, which need a privilege there.
	it.skipIf(process.platform === "win32")(
		"takes the command off PATH and leaves the rest and the install",
		() => {
			const env = setupTestEnvironment("pi-lens-absent-");
			try {
				const bin = path.join(env.tmpDir, "bin");
				fs.mkdirSync(bin);
				for (const name of ["typos", "node"])
					fs.writeFileSync(path.join(bin, name), "", { mode: 0o755 });
				const child = absentEnv(
					{ PATH: bin, HOME: "/h" },
					["typos"],
					path.join(env.tmpDir, "root"),
					mergeWindowsEnvironment,
				);
				expect(fs.readdirSync(child.PATH)).toEqual(["node"]);
				expect(fs.readdirSync(bin).sort()).toEqual(["node", "typos"]);
				expect(child.PI_LENS_DISABLE_TOOL_INSTALL).toBe("1");
				expect(child.HOME.startsWith(env.tmpDir)).toBe(true);
			} finally {
				env.cleanup();
			}
		},
	);
});

// #6475: GitHub's runner had `go` at a path go-client.ts spells out, so taking
// it off PATH did not hide it and the `absent` row ran it.
describe("a hidden command, spawned by its full path", () => {
	it.each([
		["node", "ENOENT ENOENT ENOENT false true false"],
		["go", "ran ran ran true true false"],
	])("with %s hidden reads %s", (hidden, expected) => {
		const lib = pathToFileURL(
			path.resolve("scripts/lib/smoke-absent.mjs"),
		).href;
		const env = setupTestEnvironment("pi-lens-hidden-");
		const named = path.join(env.tmpDir, hidden);
		fs.mkdirSync(named);
		const code = `
			import { spawn, spawnSync, execFileSync } from "node:child_process";
			import fs, { existsSync, writeFileSync } from "node:fs";
			import { hideSpawns } from ${JSON.stringify(lib)};
			hideSpawns([${JSON.stringify(hidden)}]);
			const node = process.execPath;
			const sync = spawnSync(node, ["-e", ""]).error?.code ?? "ran";
			let file = "ran";
			try { execFileSync(node, ["-e", ""]); } catch (e) { file = e.code; }
			const async = await new Promise((done) => {
				spawn(node, ["-e", ""])
					.on("error", (e) => done(e.code))
					.on("exit", () => done("ran"));
			});
			const dir = ${JSON.stringify(named)};
			const seen = [sync, file, async, existsSync(node), existsSync(dir)];
			// A hidden file that cannot be stat'ed stays hidden (#6475, Windows).
			const locked = dir + "/" + ${JSON.stringify(hidden)};
			writeFileSync(locked, "");
			fs.statSync = () => { throw new Error("EACCES"); };
			process.stdout.write([...seen, existsSync(locked)].join(" "));
		`;
		const out = spawnSync(
			process.execPath,
			["--input-type=module", "-e", code],
			{ encoding: "utf8" },
		);
		env.cleanup();
		expect(out.stdout).toBe(expected);
	});
});

// #6475 (CodeRabbit on #6773): a scan that never started the planted dying
// binary, or that answered as usual, passed the `crash` row.
describe("a scanner's crash and broken rows", () => {
	const scan = { text: "", ran: false, diagnostics: [] };
	const refusal = ["failed: x exited 139", "crashed on purpose"];
	const said = "failed: x exited 139: crashed on purpose";
	const see = (event: string, extra: Record<string, unknown>) => () =>
		observe({ ...scan, ...extra }, { event, root: "/p", refusal });

	it("counts the named failure the planted binary caused", () => {
		expect(see("crash", { shimRan: true, refused: said })()).toMatchObject({
			status: "failed",
		});
		expect(see("broken", { refused: said })()).toMatchObject({
			status: "failed",
		});
	});

	it.each([
		["a crash without the planted binary", "crash", { refused: said }],
		["a normal scan", "crash", { shimRan: true }],
		["another refusal", "crash", { shimRan: true, refused: "cold: x" }],
		["half the refusal", "broken", { refused: "failed: x exited 139" }],
		["a normal scan of a broken config", "broken", {}],
	])("refuses %s", (_name, event, extra) => {
		expect(see(event, extra)).toThrow("expected the refusal");
	});

	// A known row says `clean`; a finding at another file is not that.
	it("tells a finding at another file apart from clean", () => {
		const seen = observe(
			{
				text: "other.go",
				ran: true,
				diagnostics: [{ rule: "V1", filePath: "/p/other.go", line: 3 }],
			},
			{ event: "planted", root: "/p", file: "main.go" },
		);
		expect(seen.diagnostics).toMatchObject([{ rule: "V1 in other.go" }]);
		expect(judgeEvent("planted", seen, { rule: "V1" })).toMatchObject({
			got: "elsewhere",
		});
	});
});

// #6475: a linter check that passes because the tool ran, while the line, the
// severity, the project folder or the root config was wrong.
describe("the planted, awkward and above events", () => {
	const finding = {
		rule: "F401",
		line: 3,
		severity: "error",
		semantic: "blocking",
	} as const;
	const told = (...diagnostics: object[]): Observation => ({
		status: "failed",
		failureKind: "blocking_diagnostics",
		diagnostics: diagnostics as Observation["diagnostics"],
	});
	const expected = { line: 3, severity: "error" } as const;
	const off = { rule: "E501" };

	const cells: [string, Observation | undefined, string][] = [
		["right", told(finding), "ok"],
		["wrong severity", told({ ...finding, severity: "warning" }), "wrong"],
		[
			"an error that does not block",
			told({ ...finding, semantic: "warning" }),
			"wrong",
		],
		["wrong line", told({ ...finding, line: 1 }), "wrong"],
		["finding lost", clean, "wrong"],
		["config ignored", told(finding, { ...finding, rule: "E501" }), "wrong"],
		["linter skipped", absent, "skip"],
		["linter crashed", crashed, "skip"],
		["no answer", undefined, "skip"],
		["tool refused the run", refused, "wrong"],
	];
	describe.each(["planted", "awkward", "above"])("%s", (event) => {
		it.each(cells)("%s", (_cell, seen, kind) => {
			expect(
				judgeEvent(event, seen, { rule: "F401", expected, off }).kind,
			).toBe(kind);
		});
	});

	it.each([
		["a warning that does not block", "warning", "warning", "ok"],
		["a warning that blocks", "warning", "blocking", "wrong"],
	] as const)("%s", (_name, severity, semantic, kind) => {
		const judged = judgeEvent(
			"planted",
			told({ rule: "F401", line: 3, severity, semantic }),
			{ expected: { line: 3, severity } },
		);
		expect(judged.kind).toBe(kind);
	});

	it.each([
		["warning", "ok"],
		["blocking", "wrong"],
	] as const)("an advisory error told as %s is %s", (semantic, kind) => {
		const judged = judgeEvent("planted", told({ ...finding, semantic }), {
			expected: { ...expected, advisory: "no project context" },
		});
		expect(judged.kind).toBe(kind);
	});

	it("reds a finding on the wrong line", () => {
		const seen = told({ ...finding, line: 1 });
		expect(judgeEvent("planted", seen, { expected }).kind).toBe("wrong");
	});

	it("reds a finding at the wrong severity", () => {
		const seen = told({ ...finding, severity: "warning" });
		expect(judgeEvent("planted", seen, { expected }).kind).toBe("wrong");
	});

	it("reds a rule the root config turned off", () => {
		const seen = told(finding, { ...finding, rule: "E501" });
		const judged = judgeEvent("above", seen, { expected, off });
		expect(judged.kind).toBe("wrong");
	});

	it("compares only the line for a tool with no levels", () => {
		const judged = judgeEvent(
			"planted",
			told({ ...finding, severity: "warning", semantic: "warning" }),
			{ expected: { line: 3 } },
		);
		expect(judged.kind).toBe("ok");
	});

	it("takes the expected rule over the row's", () => {
		const judged = judgeEvent("planted", told({ ...finding, rule: "KSV" }), {
			rule: "F401",
			expected: { ...expected, rule: "KSV" },
		});
		expect(judged.kind).toBe("ok");
	});

	it("reads a turned-off line as the root config being ignored", () => {
		const judged = judgeEvent("above", told(finding, { ...finding, line: 9 }), {
			expected,
			off: { line: 9 },
		});
		expect(judged.kind).toBe("wrong");
	});

	it("takes another line's finding under a turned-off line", () => {
		const judged = judgeEvent("above", told(finding), {
			expected,
			off: { line: 9 },
		});
		expect(judged.kind).toBe("ok");
	});

	it("proves nothing above a root config the rule was not told without", () => {
		const judged = judgeEvent("above", told(finding), {
			expected,
			proven: false,
		});
		expect(judged.kind).toBe("wrong");
	});

	// SpotBugs under `[1]` wrote an empty report, and a skip cannot be listed
	// as a known defect.
	it.each([
		["awkward", "wrong"],
		["planted", "skip"],
	])("takes an unreadable report on %s as %s", (event, kind) => {
		const seen: Observation = {
			status: "skipped",
			skipFault: "report-unreadable",
			diagnostics: [],
		};
		expect(judgeEvent(event as "awkward", seen).kind).toBe(kind);
	});

	// A row added without a stated line or a root config would be asked nothing.
	it("is declared for every linter, with a source", () => {
		for (const [name, spec] of Object.entries(LINTER_EVENTS)) {
			const planted = [
				spec.planted,
				...Object.values(spec.otherPlanted ?? {}),
				...Object.values(spec.alsoPlanted ?? {}).map((row) => row.planted),
			];
			for (const row of planted) {
				expect(row.line, name).toBeGreaterThan(0);
				expect(row.source, name).not.toBe("");
			}
			if ("none" in spec.above) expect(spec.above.none, name).not.toBe("");
			else expect(spec.above.from, name).not.toBe("");
		}
	});
});

describe("the folder event", () => {
	const tree = () =>
		new Map([
			["a.py", "1"],
			["b.py", "2"],
		]);

	it.each([
		["right", tree(), []],
		["file changed", tree().set("b.py", "3"), ["rewritten b.py"]],
		["file added", tree().set("c.py", "3"), ["added c.py"]],
		["file removed", new Map([["a.py", "1"]]), ["removed b.py"]],
	])("%s", (_cell, after, changes) => {
		expect(changedPaths(tree(), after, "ruff-lint")).toEqual(changes);
		expect(judgeFolder(changes, 1).kind).toBe(changes.length ? "wrong" : "ok");
	});

	it("reds a rewritten file", () => {
		expect(judgeFolder(["rewritten a.py"], 1).kind).toBe("wrong");
	});

	it("lets autofix change only its file", () => {
		const after = tree().set("a.py", "9").set("b.py", "9");
		expect(changedPaths(tree(), after, "ruff-lint", ["a.py"])).toEqual([
			"rewritten b.py",
		]);
	});

	// A cache allowed for one linter is a written file from any other.
	it("allows a cache folder by its exact name and for its linter only", () => {
		const after = tree().set(".ruff_cache/0", "1");
		expect(changedPaths(tree(), after, "ruff-lint")).toEqual([]);
		expect(changedPaths(tree(), after, "yamllint")).toEqual([
			"added .ruff_cache/0",
		]);
		expect(
			changedPaths(tree(), tree().set("my.ruff_cache/0", "1"), "ruff-lint"),
		).toEqual(["added my.ruff_cache/0"]);
		for (const [name, folders] of Object.entries(CACHE_FOLDERS)) {
			expect(linterNames()).toContain(name);
			for (const reason of Object.values(folders)) expect(reason).not.toBe("");
		}
	});

	it("sees a rewritten file and an added empty folder", () => {
		const env = setupTestEnvironment("pi-lens-tree-");
		try {
			const file = path.join(env.tmpDir, "a.txt");
			fs.writeFileSync(file, "one");
			const before = snapshotTree(env.tmpDir);
			fs.writeFileSync(file, "two");
			fs.mkdirSync(path.join(env.tmpDir, "d"));
			expect(changedPaths(before, snapshotTree(env.tmpDir), "mypy")).toEqual([
				"rewritten a.txt",
				"added d/",
			]);
		} finally {
			env.cleanup();
		}
	});
});

// #6761 recurrence: a known defect covered any wrong answer of its row, so a
// linter that found nothing stayed green.
describe("a known defect", () => {
	const known = {
		"a/planted": {
			issue: 7,
			got: { line: 1, severity: "warning", blocking: false },
		},
		"a/awkward": { issue: 7, got: "clean" as const },
		"a/above": { issue: 7, got: "clean" as const },
	};
	const at = (line: number, severity = "warning"): Observation => ({
		status: "succeeded",
		diagnostics: [{ rule: "R", line, severity, semantic: "warning" }],
	});
	const expected = { line: 4 };
	const state = (event: string, seen: Observation | undefined) =>
		declare("a", event, judgeEvent(event, seen, { rule: "R", expected }), {
			known,
			skips: {},
		}).state;

	const twoLines: Observation = {
		status: "succeeded",
		diagnostics: [...at(1).diagnostics, ...at(2).diagnostics],
	};
	const blocking: Observation = {
		status: "succeeded",
		diagnostics: at(1).diagnostics.map((d) => ({
			...d,
			semantic: "blocking",
		})),
	};
	// Only another rule told: that is not "no finding".
	const otherRule: Observation = {
		status: "succeeded",
		diagnostics: [{ rule: "X", line: 4, semantic: "warning" }],
	};

	it.each([
		["planted", "its line", at(1), "known-defect"],
		["planted", "another line", at(2), "fail"],
		["planted", "another severity", at(1, "error"), "fail"],
		["planted", "a blocking one", blocking, "fail"],
		["planted", "no finding", clean, "fail"],
		["planted", "an absent tool", absent, "fail"],
		["planted", "no run", undefined, "fail"],
		["planted", "the right answer", at(4), "fail"],
		["planted", "two lines", twoLines, "fail"],
		["awkward", "no finding", clean, "known-defect"],
		["awkward", "a finding", at(1), "fail"],
		["awkward", "a crash", crashed, "fail"],
		["awkward", "another rule", otherRule, "fail"],
		["awkward", "a skip", skippedWith("probe-rejected"), "fail"],
	] as const)("%s with %s", (event, _name, seen, expectedState) => {
		expect(state(event, seen)).toBe(expectedState);
	});

	it("never covers an above whose control told nothing", () => {
		const judged = judgeEvent("above", clean, { proven: false });
		expect(declare("a", "above", judged, { known, skips: {} }).state).toBe(
			"fail",
		);
	});

	it("names an answer for every listed row", () => {
		for (const [key, entry] of Object.entries(KNOWN_DEFECTS)) {
			expect(entry.got, key).toBeTruthy();
			expect(entry.issue, key).toBeGreaterThan(0);
		}
	});
});

// The folder row once saw only the absent and autofix runs: a linter that wrote
// into the project on any other event passed it.
describe("the folder row of a linter's runs", () => {
	const run = async (write: number) => {
		const rows: Parameters<typeof runLinterEvents>[1]["rows"] = [];
		let calls = 0;
		await runLinterEvents("yamllint", {
			dispatchLintDetailed: async (_file, cwd) => {
				if (calls++ === write) fs.writeFileSync(path.join(cwd, "PLANTED"), "x");
				return { runners: [] };
			},
			ledger: {
				resetDegradationLedger: () => {},
				getDegradationSummary: () => [],
			},
			rows,
			expected: [],
			absent: async () => ({
				seen: undefined,
				trees: { before: [], after: [] },
			}),
		});
		return { calls, folder: rows.find((r) => r.runner === "folder") };
	};

	it("reds a file written on any one dispatch, the control included", async () => {
		const clean = await run(-1);
		expect(clean.folder?.state).toBe("pass");
		expect(clean.calls).toBeGreaterThan(4);
		for (let at = 0; at < clean.calls; at += 1) {
			const { folder } = await run(at);
			expect(folder?.detail, `dispatch ${at}`).toContain(
				"the run changed added ",
			);
			expect(folder?.state).toBe("fail");
		}
	});

	it("does not pass a folder nothing was compared in", () => {
		expect(judgeFolder([], 0).kind).toBe("skip");
	});
});

// #6762 recurrence: dropping the `absent` or `autofix` run's note() left every
// test green, so a write on either run went unreported.
describe("the folder row of the absent and autofix runs", () => {
	const folder = async (written: "absent" | "autofix") => {
		const rows: Parameters<typeof runLinterEvents>[1]["rows"] = [];
		await runLinterEvents("rust-clippy", {
			dispatchLintDetailed: async () => ({ runners: [] }),
			ledger: {
				resetDegradationLedger: () => {},
				getDegradationSummary: () => [],
			},
			rows,
			expected: [],
			absent: async () => ({
				seen: undefined,
				trees: {
					before: [],
					after: written === "absent" ? [["PLANTED", "1"]] : [],
				},
			}),
			autofix: {},
			autofixed: async () => ({
				before: "",
				after: "",
				result: { attemptedTools: [] },
				trees: {
					before: new Map(),
					after: new Map(written === "autofix" ? [["PLANTED", "1"]] : []),
				},
			}),
		});
		return rows.find((r) => r.runner === "folder");
	};

	it.each(["absent", "autofix"] as const)(
		"reds a file written on the %s run",
		async (written) => {
			const row = await folder(written);
			expect(row?.state).toBe("fail");
			expect(row?.detail).toContain("added PLANTED (".concat(written, ")"));
		},
	);
});

// Matched by name at any depth, `Cargo.lock` hid a rewritten committed lock
// file of a nested crate (#6762).
describe("a tool's cache place", () => {
	it("is where the tool writes, not the name at any depth", () => {
		const after = new Map([
			["Cargo.lock", "1"],
			["target/debug/x", "1"],
			["vendor/dep/Cargo.lock", "1"],
			["src/target/x", "1"],
		]);
		expect(changedPaths(new Map(), after, "rust-clippy")).toEqual([
			"added src/target/x",
			"added vendor/dep/Cargo.lock",
		]);
	});
});

// gleam's own build folder is named `build`, and so is the parent of the
// awkward copy: matched there, the cache row would hide every awkward write.
describe("the awkward copy's folder", () => {
	it("is no cache folder", () => {
		const after = new Map([
			["build/awk [1] dir/PLANTED", "1"],
			["build/awk [1] dir/build/lock", "1"],
		]);
		expect(changedPaths(new Map(), after, "gleam-check")).toEqual([
			"added build/awk [1] dir/PLANTED",
		]);
	});
});
