/**
 * The linter nightly's selection and verdicts (#6475). Its recurrence is the
 * shape of #6733: a check that passed because the tool ran, not because it
 * found the error, so an excluded or unconfigured file read checked and clean.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { RunnerRegistry } from "../../clients/dispatch/dispatcher.js";
import { registerDefaultRunners } from "../../clients/dispatch/runners/index.js";
import { mergeWindowsEnvironment } from "../../clients/safe-spawn.js";
import { shouldAutoInstallTool } from "../../clients/tool-policy.js";
import { parseOptions, UsageError } from "../../scripts/lib/local-nightly.mjs";
import { absentEnv } from "../../scripts/lib/smoke-absent.mjs";
import {
	DECLARED_SKIPS,
	declare,
	judgeAutofix,
	judgeEvent,
	KNOWN_DEFECTS,
	LINTER_EVENTS,
	linterNames,
	NOT_LINTERS,
	type Observation,
} from "../../scripts/lib/smoke-linter-events.mjs";
import { AUTOFIX_FIXTURES, FIXTURES } from "../../scripts/smoke-tools.mjs";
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
	const wrong = { kind: "wrong", detail: "reads clean" } as const;
	const ok = { kind: "ok", detail: "found" } as const;
	const skip = { kind: "skip", detail: "not installed" } as const;
	const lists = { known: { "a/broken": 1 }, skips: { b: "no toolchain" } };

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
