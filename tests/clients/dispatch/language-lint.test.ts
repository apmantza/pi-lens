/**
 * `languages.<id>.lint` and `languages.<id>.format` (#195): the dispatch and
 * formatter halves of the per-language tool policy.
 *
 * Production path: real config files on disk (global via `PI_LENS_HOME`,
 * project via `.pi-lens.json`), the real `resolvePiLensConfig`, the real
 * `createDispatchContext` and `dispatchForFile`, the real lint policy owners,
 * the real covers seam, and the real `getFormattersForFile`. Only the dispatch
 * runners are stand-ins (they count their own `when`/`run` calls), with a
 * policy-free control arm proving the counters see a run.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePiLensConfig } from "../../../clients/config-resolve.js";
import { resetDegradationLedger } from "../../../clients/degradation-ledger.js";
import {
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import {
	observeRunnerLatency,
	resetObservedRunnerLatency,
} from "../../../clients/dispatch/collect-later-tier.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import { resetPendingRunnerFindings } from "../../../clients/dispatch/pending-runner-findings.js";
import {
	registerRunnerId,
	resetRunnerIdentityForTests,
} from "../../../clients/dispatch/known-runner-ids.js";
import {
	configuredLintForFile,
	NOT_CONFIGURED_FOR_LANGUAGE_SKIP_REASON,
	orderLintFallback,
} from "../../../clients/dispatch/language-lint.js";
import { lspPrimaryCoversFile } from "../../../clients/dispatch/runners/utils/runner-helpers.js";
import type {
	DispatchContext,
	RunnerDefinition,
	RunnerGroup,
	RunnerResult,
} from "../../../clients/dispatch/types.js";
import {
	effectiveConfig,
	type EffectiveConfigView,
	type EffectiveFileView,
} from "../../../clients/effective-config.js";
import { getFormattersForFile } from "../../../clients/formatters.js";
import { languagePolicyForFilePath } from "../../../clients/language-policy-for-file.js";
import {
	getJstsLintPolicyForCwd,
	getLinterPolicyForCwd,
	LINT_RUNNER_NAMES,
	projectLintChoice,
} from "../../../clients/tool-policy.js";
import { useLanguageConfigFixture } from "../../support/language-config-fixture.js";
import { asRunner } from "../../support/runner-double.js";

const fx = useLanguageConfigFixture("pi-lens-language-lint-");

interface Counters {
	whenCalls: number;
	runCalls: number;
}

const SUCCEEDED: RunnerResult = {
	status: "succeeded",
	diagnostics: [],
	semantic: "none",
};
const NOT_INSTALLED: RunnerResult = {
	status: "skipped",
	diagnostics: [],
	semantic: "none",
	skipReason: "not-installed",
};
/** A run that completed and whose own findings failed the check. */
const FINDINGS: RunnerResult = {
	status: "failed",
	failureKind: "blocking_diagnostics",
	semantic: "blocking",
	diagnostics: [
		{
			id: "no-x",
			message: "x",
			filePath: "a.ts",
			severity: "error",
			semantic: "blocking",
			tool: "oxlint",
			rule: "no-x",
			line: 1,
		},
	],
};
/** A run that broke (no findings kind): not an answer. */
const BROKE: RunnerResult = {
	status: "failed",
	diagnostics: [],
	semantic: "none",
};

function countingRunner(
	id: string,
	result: RunnerResult,
): { runner: RunnerDefinition; counters: Counters } {
	const counters: Counters = { whenCalls: 0, runCalls: 0 };
	return {
		counters,
		runner: asRunner({
			id,
			appliesTo: ["jsts"],
			priority: 10,
			when() {
				counters.whenCalls += 1;
				return true;
			},
			async run() {
				counters.runCalls += 1;
				return result;
			},
		}),
	};
}

const { writeGlobal, writeProject, writeFile } = fx;

function resolutionAt(dir: string) {
	return resolvePiLensConfig({
		cwd: dir,
		globalDir: fx.globalDir,
		globalConfigPath: path.join(fx.globalDir, "config.json"),
		homeDir: fx.home,
	});
}

function contextFor(file = "a.ts", facts = new FactStore()) {
	return createDispatchContext(
		path.join(fx.projectDir, file),
		fx.projectDir,
		{ getFlag: () => false },
		facts,
		false,
	);
}

/** A post-write dispatch: the only kind that defers a slow runner. */
function postWriteContext(file = "a.ts") {
	return createDispatchContext(
		path.join(fx.projectDir, file),
		fx.projectDir,
		{ getFlag: () => false },
		new FactStore(),
		false,
		[{ start: 1, end: 1 }],
		fx.projectDir,
		1,
	);
}

/** The JS/TS lint fallback group the capability matrix plans for jsts. */
const JSTS_LINT_GROUP: RunnerGroup[] = [
	{ mode: "all", runnerIds: ["tree-sitter"] },
	{ mode: "fallback", runnerIds: ["eslint", "oxlint", "biome-check-json"] },
];

/** Two linters in two parallel groups (the shape `ruff-lint` and `mypy` have). */
const SPLIT_LINT_GROUPS: RunnerGroup[] = [
	{ mode: "all", runnerIds: ["tree-sitter"] },
	{ mode: "fallback", runnerIds: ["eslint"] },
	{ mode: "fallback", runnerIds: ["oxlint"] },
];

function jstsRegistry(results: Record<string, RunnerResult> = {}) {
	const registry = new RunnerRegistry();
	const counters = new Map<string, Counters>();
	for (const id of ["tree-sitter", "eslint", "oxlint", "biome-check-json"]) {
		const { runner, counters: c } = countingRunner(
			id,
			results[id] ?? SUCCEEDED,
		);
		registry.register(runner);
		counters.set(id, c);
	}
	const runs = (id: string): number => counters.get(id)?.runCalls ?? -1;
	const whens = (id: string): number => counters.get(id)?.whenCalls ?? -1;
	return { registry, runs, whens };
}

beforeEach(() => {
	resetDegradationLedger();
	resetRunnerIdentityForTests();
	for (const id of [
		"tree-sitter",
		"eslint",
		"oxlint",
		"biome-check-json",
		"ruff-lint",
		"shellcheck",
	])
		registerRunnerId(id);
});

afterEach(() => {
	resetRunnerIdentityForTests();
});

describe("languages.<id>.lint — resolution", () => {
	it("is undefined on the default path: no policy, or a policy without lint tools", () => {
		writeProject({ languages: { typescript: { format: { enabled: false } } } });
		const ts = writeFile("a.ts", "export {};\n");
		expect(configuredLintForFile(resolutionAt(fx.projectDir), ts).lint).toBe(
			undefined,
		);
		writeProject({ languages: { typescript: { lint: { mode: "fallback" } } } });
		expect(
			configuredLintForFile(resolutionAt(fx.projectDir), ts).lint,
		).toBeUndefined();
	});

	it("keys by the registry language: typescript does not cover javascript", () => {
		writeProject({
			languages: { typescript: { lint: { tools: ["oxlint"] } } },
		});
		const js = writeFile("a.js", "1;\n");
		expect(
			configuredLintForFile(resolutionAt(fx.projectDir), js).lint,
		).toBeUndefined();
	});

	it("drops an unregistered id and a non-linter runner, keeping order", () => {
		writeProject({
			languages: {
				typescript: {
					lint: {
						tools: ["oxlnt", "oxlint", "tree-sitter", "eslint"],
						mode: "all",
					},
				},
			},
		});
		const file = writeFile("a.ts", "export {};\n");
		const resolved = configuredLintForFile(resolutionAt(fx.projectDir), file);
		expect(resolved.lint).toEqual({ tools: ["oxlint", "eslint"], mode: "all" });
		expect(resolved.records.map((record) => record.key)).toEqual([
			"/languages/typescript/lint/tools/0",
			"/languages/typescript/lint/tools/2",
		]);
		expect(resolved.records[0]?.reason).toContain("not a registered");
		expect(resolved.records[1]?.reason).toContain("not a selectable linter");
		expect(resolved.records.some((r) => r.reason.includes("oxlnt"))).toBe(
			false,
		);
	});

	it("reads enabled: false as no linters, even over tools from another tier", () => {
		writeGlobal({
			languages: { typescript: { lint: { tools: ["eslint"] } } },
		});
		writeProject({ languages: { typescript: { lint: { enabled: false } } } });
		const file = writeFile("a.ts", "export {};\n");
		expect(
			configuredLintForFile(resolutionAt(fx.projectDir), file).lint,
		).toEqual({
			tools: [],
			mode: "all",
		});
	});

	it("takes the nearest list whole: a project's tools replace the global ones", () => {
		writeGlobal({
			languages: { typescript: { lint: { tools: ["eslint", "oxlint"] } } },
		});
		writeProject({
			languages: { typescript: { lint: { tools: ["biome-check-json"] } } },
		});
		const file = writeFile("a.ts", "export {};\n");
		expect(
			configuredLintForFile(resolutionAt(fx.projectDir), file).lint?.tools,
		).toEqual(["biome-check-json"]);
	});

	it("merges field by field: a project mode with global tools", () => {
		writeGlobal({
			languages: { typescript: { lint: { tools: ["eslint", "oxlint"] } } },
		});
		writeProject({
			languages: { typescript: { lint: { mode: "fallback" } } },
		});
		const file = writeFile("a.ts", "export {};\n");
		expect(
			configuredLintForFile(resolutionAt(fx.projectDir), file).lint,
		).toEqual({
			tools: ["eslint", "oxlint"],
			mode: "fallback",
		});
	});
});

describe("languages.<id>.lint — dispatch", () => {
	it("control: with no policy the fallback lint group stops at its first success", async () => {
		writeFile("a.ts", "export {};\n");
		const { registry, runs } = jstsRegistry();
		await dispatchForFile(contextFor(), JSTS_LINT_GROUP, registry);
		expect(runs("tree-sitter")).toBe(1);
		expect(runs("eslint")).toBe(1);
		expect(runs("oxlint")).toBe(0);
		expect(runs("biome-check-json")).toBe(0);
	});

	it("mode all: runs every listed linter and never starts the rest", async () => {
		writeProject({
			languages: {
				typescript: {
					lint: { tools: ["oxlint", "biome-check-json"], mode: "all" },
				},
			},
		});
		writeFile("a.ts", "export {};\n");
		const { registry, runs, whens } = jstsRegistry();
		const result = await dispatchForFile(
			contextFor(),
			JSTS_LINT_GROUP,
			registry,
		);
		expect(runs("tree-sitter")).toBe(1);
		expect(whens("eslint")).toBe(0);
		expect(runs("eslint")).toBe(0);
		expect(runs("oxlint")).toBe(1);
		expect(runs("biome-check-json")).toBe(1);
		expect(
			result.latencyReport?.runners.find((r) => r.runnerId === "eslint"),
		).toMatchObject({
			status: "skipped",
			skipReason: NOT_CONFIGURED_FOR_LANGUAGE_SKIP_REASON,
		});
		expect(result.inconclusiveSources?.runnerIds ?? []).not.toContain("eslint");
	});

	it("mode fallback: runs the first listed linter, in the listed order, across groups", async () => {
		writeProject({
			languages: {
				typescript: { lint: { tools: ["oxlint", "eslint"], mode: "fallback" } },
			},
		});
		writeFile("a.ts", "export {};\n");
		const { registry, runs } = jstsRegistry();
		await dispatchForFile(contextFor(), SPLIT_LINT_GROUPS, registry);
		// The plan has eslint and oxlint in separate parallel groups: without
		// the reordering both would run.
		expect(runs("oxlint")).toBe(1);
		expect(runs("eslint")).toBe(0);
		expect(runs("tree-sitter")).toBe(1);
	});

	it("mode fallback: moves on when the first listed linter is not installed", async () => {
		writeProject({
			languages: {
				typescript: { lint: { tools: ["oxlint", "eslint"], mode: "fallback" } },
			},
		});
		writeFile("a.ts", "export {};\n");
		const { registry, runs } = jstsRegistry({ oxlint: NOT_INSTALLED });
		await dispatchForFile(contextFor(), SPLIT_LINT_GROUPS, registry);
		expect(runs("oxlint")).toBe(1);
		expect(runs("eslint")).toBe(1);
	});

	it("mode fallback: stops at a listed linter that answered with findings, and moves past one that broke", async () => {
		writeProject({
			languages: {
				typescript: { lint: { tools: ["oxlint", "eslint"], mode: "fallback" } },
			},
		});
		writeFile("a.ts", "export {};\n");
		const found = jstsRegistry({ oxlint: FINDINGS });
		await dispatchForFile(contextFor(), SPLIT_LINT_GROUPS, found.registry);
		expect(found.runs("oxlint")).toBe(1);
		expect(found.runs("eslint")).toBe(0);
		const broke = jstsRegistry({ oxlint: BROKE });
		await dispatchForFile(contextFor(), SPLIT_LINT_GROUPS, broke.registry);
		expect(broke.runs("eslint")).toBe(1);
	});

	it("mode fallback: stops at a listed linter deferred to turn end", async () => {
		writeProject({
			languages: {
				typescript: { lint: { tools: ["oxlint", "eslint"], mode: "fallback" } },
			},
		});
		writeFile("a.ts", "export {};\n");
		observeRunnerLatency({
			projectRoot: fx.projectDir,
			runnerId: "oxlint",
			durationMs: 60_000,
		});
		try {
			const { registry, runs } = jstsRegistry();
			const result = await dispatchForFile(
				postWriteContext(),
				SPLIT_LINT_GROUPS,
				registry,
			);
			expect(result.inconclusiveSources?.collectLaterRunnerIds).toEqual([
				"oxlint",
			]);
			expect(runs("eslint")).toBe(0);
		} finally {
			resetObservedRunnerLatency();
			resetPendingRunnerFindings();
		}
	});

	it("control: the plan's own fallback group still advances past a deferred member", async () => {
		writeFile("a.ts", "export {};\n");
		observeRunnerLatency({
			projectRoot: fx.projectDir,
			runnerId: "eslint",
			durationMs: 60_000,
		});
		try {
			const { registry, runs } = jstsRegistry();
			await dispatchForFile(postWriteContext(), JSTS_LINT_GROUP, registry);
			expect(runs("oxlint")).toBe(1);
		} finally {
			resetObservedRunnerLatency();
			resetPendingRunnerFindings();
		}
	});

	// Recurrence these two cells name: `endsLintFallbackWhenDeferred` ends a
	// group at a deferred runner, and the policy's `mode: "fallback"` is the
	// operator's choice for the listed linters only. A deferred member that is
	// not listed, or one in a group that runs every member, must not end
	// somebody else's group. No default plan holds either shape today (#5838
	// verify V3); a plan that adds one (a semantic `all` group of linters, a
	// fallback group beside an unlisted slow runner) would lose its later
	// members silently.
	it("mode fallback: a deferred runner the policy does not list does not end its group", async () => {
		writeProject({
			languages: {
				typescript: { lint: { tools: ["eslint"], mode: "fallback" } },
			},
		});
		writeFile("a.ts", "export {};\n");
		observeRunnerLatency({
			projectRoot: fx.projectDir,
			runnerId: "tree-sitter",
			durationMs: 60_000,
		});
		try {
			const { registry, runs } = jstsRegistry();
			const result = await dispatchForFile(
				postWriteContext(),
				[
					{
						mode: "fallback",
						semantic: "none",
						runnerIds: ["tree-sitter", "eslint"],
					},
				],
				registry,
			);
			expect(result.inconclusiveSources?.collectLaterRunnerIds).toEqual([
				"tree-sitter",
			]);
			expect(runs("eslint")).toBe(1);
		} finally {
			resetObservedRunnerLatency();
			resetPendingRunnerFindings();
		}
	});

	it("mode fallback: a deferred listed linter does not end a group that runs every member", async () => {
		writeProject({
			languages: {
				typescript: { lint: { tools: ["eslint", "oxlint"], mode: "fallback" } },
			},
		});
		writeFile("a.ts", "export {};\n");
		observeRunnerLatency({
			projectRoot: fx.projectDir,
			runnerId: "eslint",
			durationMs: 60_000,
		});
		try {
			const { registry, runs } = jstsRegistry();
			const result = await dispatchForFile(
				postWriteContext(),
				[{ mode: "all", semantic: "none", runnerIds: ["eslint", "oxlint"] }],
				registry,
			);
			expect(result.inconclusiveSources?.collectLaterRunnerIds).toEqual([
				"eslint",
			]);
			expect(runs("oxlint")).toBe(1);
		} finally {
			resetObservedRunnerLatency();
			resetPendingRunnerFindings();
		}
	});

	it("control: the plan's own fallback group keeps going past findings", async () => {
		writeFile("a.ts", "export {};\n");
		const { registry, runs } = jstsRegistry({ eslint: FINDINGS });
		await dispatchForFile(contextFor(), JSTS_LINT_GROUP, registry);
		expect(runs("eslint")).toBe(1);
		expect(runs("oxlint")).toBe(1);
	});

	it("runs no linter for enabled: false", async () => {
		writeProject({ languages: { typescript: { lint: { enabled: false } } } });
		writeFile("a.ts", "export {};\n");
		const { registry, runs } = jstsRegistry();
		await dispatchForFile(contextFor(), JSTS_LINT_GROUP, registry);
		expect(runs("tree-sitter")).toBe(1);
		for (const id of ["eslint", "oxlint", "biome-check-json"])
			expect(runs(id)).toBe(0);
	});

	it("keeps a disabled runner off even when the policy lists it", async () => {
		writeProject({
			dispatch: { disabledRunners: ["oxlint"] },
			languages: {
				typescript: { lint: { tools: ["oxlint", "eslint"], mode: "all" } },
			},
		});
		writeFile("a.ts", "export {};\n");
		const { registry, runs } = jstsRegistry();
		const result = await dispatchForFile(
			contextFor(),
			JSTS_LINT_GROUP,
			registry,
		);
		expect(runs("oxlint")).toBe(0);
		expect(runs("eslint")).toBe(1);
		expect(
			result.latencyReport?.runners.find((r) => r.runnerId === "oxlint")
				?.skipReason,
		).toBe("disabled-by-config");
	});
});

/**
 * PHP's plan shape: a language server and a syntax check (neither a selectable
 * linter) ahead of the one listed linter, in one fallback group (#5838 r6 G1).
 */
const PHP_LINT_GROUPS: RunnerGroup[] = [
	{ mode: "fallback", runnerIds: ["lsp", "php-lint", "phpstan"] },
	{ mode: "all", runnerIds: ["tree-sitter"], filterKinds: ["php"] },
];

describe("orderLintFallback mode all", () => {
	it("lifts a listed linter behind a non-linter into its own all group, other runners keep their order", () => {
		expect(
			orderLintFallback(PHP_LINT_GROUPS, { tools: ["phpstan"], mode: "all" }),
		).toEqual([
			{ mode: "fallback", runnerIds: ["lsp", "php-lint"] },
			{ mode: "all", runnerIds: ["tree-sitter"], filterKinds: ["php"] },
			{ mode: "all", runnerIds: ["phpstan"] },
		]);
	});

	it("keeps the lifted group's filterKinds", () => {
		expect(
			orderLintFallback(
				[
					{
						mode: "fallback",
						runnerIds: ["lsp", "phpstan"],
						filterKinds: ["php"],
					},
				],
				{ tools: ["phpstan"], mode: "all" },
			),
		).toEqual([
			{ mode: "fallback", runnerIds: ["lsp"], filterKinds: ["php"] },
			{ mode: "all", runnerIds: ["phpstan"], filterKinds: ["php"] },
		]);
	});

	// G1a/G1e: a plan with no listed linter behind a non-linter, and every
	// call with no policy, comes back exactly as given.
	it("returns the plan unchanged with no policy, with an empty list, and when no listed linter sits behind a non-linter", () => {
		expect(orderLintFallback(PHP_LINT_GROUPS, undefined)).toEqual(
			PHP_LINT_GROUPS,
		);
		expect(
			orderLintFallback(PHP_LINT_GROUPS, { tools: [], mode: "all" }),
		).toEqual(PHP_LINT_GROUPS);
		expect(
			orderLintFallback(PHP_LINT_GROUPS, { tools: ["mypy"], mode: "all" }),
		).toEqual(PHP_LINT_GROUPS);
		const linterFirst: RunnerGroup[] = [
			{ mode: "fallback", runnerIds: ["phpstan", "lsp"] },
		];
		expect(
			orderLintFallback(linterFirst, { tools: ["phpstan"], mode: "all" }),
		).toEqual(linterFirst);
	});

	it("leaves a semantic group and a non-fallback group alone", () => {
		const groups: RunnerGroup[] = [
			{ mode: "fallback", runnerIds: ["lsp", "phpstan"], semantic: "blocking" },
			{ mode: "all", runnerIds: ["lsp", "mypy"] },
		];
		expect(
			orderLintFallback(groups, { tools: ["phpstan", "mypy"], mode: "all" }),
		).toEqual(groups);
	});
});

describe("orderLintFallback", () => {
	it("is the plan unchanged without a fallback policy", () => {
		expect(orderLintFallback(SPLIT_LINT_GROUPS, undefined)).toEqual(
			SPLIT_LINT_GROUPS,
		);
		expect(
			orderLintFallback(SPLIT_LINT_GROUPS, {
				tools: ["oxlint", "eslint"],
				mode: "all",
			}),
		).toEqual(SPLIT_LINT_GROUPS);
	});

	it("moves listed linters into one group in the listed order, dropping emptied groups", () => {
		expect(
			orderLintFallback(SPLIT_LINT_GROUPS, {
				tools: ["oxlint", "eslint", "mypy"],
				mode: "fallback",
			}),
		).toEqual([
			{ mode: "all", runnerIds: ["tree-sitter"] },
			{ mode: "fallback", runnerIds: ["oxlint", "eslint"] },
		]);
	});

	it("leaves a linter in place when its group states a semantic", () => {
		const groups: RunnerGroup[] = [
			{ mode: "fallback", runnerIds: ["eslint"], semantic: "blocking" },
			{ mode: "fallback", runnerIds: ["oxlint"] },
		];
		expect(
			orderLintFallback(groups, {
				tools: ["eslint", "oxlint"],
				mode: "fallback",
			}),
		).toEqual([
			{ mode: "fallback", runnerIds: ["eslint"], semantic: "blocking" },
			{ mode: "fallback", runnerIds: ["oxlint"] },
		]);
	});
});

describe("languages.<id>.lint — the preference owners", () => {
	it("replaces the JS/TS preference with the list it is handed", () => {
		// No tool config at all: eslint is config-first, so the default path
		// never prefers it here.
		expect(
			getJstsLintPolicyForCwd(fx.projectDir).preferredRunners,
		).not.toContain("eslint");
		const policy = getJstsLintPolicyForCwd(fx.projectDir, ["oxlint", "eslint"]);
		expect(policy.preferredRunners).toEqual(["oxlint", "eslint"]);
		expect(policy.hasExplicitNonBiomeLinter).toBe(true);
		expect(
			getJstsLintPolicyForCwd(fx.projectDir, ["biome-check-json"])
				.hasExplicitNonBiomeLinter,
		).toBe(false);
	});

	it("replaces a language policy's preference with the listed tools among its runners", () => {
		const file = writeFile("a.py", "x = 1\n");
		expect(getLinterPolicyForCwd(file, fx.projectDir)?.runnerNames).toContain(
			"ruff-lint",
		);
		expect(
			getLinterPolicyForCwd(file, fx.projectDir, [])?.preferredRunners,
		).toEqual([]);
		expect(
			getLinterPolicyForCwd(file, fx.projectDir, ["eslint", "ruff-lint"])
				?.preferredRunners,
		).toEqual(["ruff-lint"]);
		// The linter_selected record names a runner the list still runs.
		expect(
			getLinterPolicyForCwd(file, fx.projectDir, ["mypy"])?.defaultRunner,
		).toBe("mypy");
		expect(
			getLinterPolicyForCwd(file, fx.projectDir, [])?.defaultRunner,
		).toBeUndefined();
	});
});

describe("languages.<id>.lint — a listed linter beats covers", () => {
	// taplo on TOML: a pair the toml server covers and the taplo runner can
	// lint, so a claim removed here is a linter that runs (#195 review).
	const coveringServer = (tools?: string[]) =>
		lspPrimaryCoversFile(
			{
				filePath: writeFile("a.toml", "x = 1\n"),
				pi: { getFlag: () => false },
				...(tools === undefined
					? {}
					: { configuredLint: { tools, mode: "all" } }),
			} as unknown as DispatchContext,
			"taplo",
		)?.serverId;

	it("control: with no policy, the toml server covers taplo", () => {
		expect(coveringServer()).toBe("toml");
	});

	it("leaves a listed linter uncovered, so it runs", () => {
		expect(coveringServer(["taplo"])).toBeUndefined();
	});

	it("keeps the default covers answer for an unlisted linter", () => {
		expect(coveringServer(["shellcheck"])).toBe("toml");
	});
});

describe("languages.<id>.format", () => {
	const names = async (file: string) =>
		(await getFormattersForFile(file, fx.projectDir)).map((f) => f.name);

	it("leaves a file the policy does not govern on the default path", async () => {
		const control = path.join(fx.home, "control");
		fs.mkdirSync(control, { recursive: true });
		fs.writeFileSync(path.join(control, "x.zsh"), "echo\n");
		writeProject({ languages: { python: { format: { formatter: "ruff" } } } });
		const ours = await names(writeFile("x.zsh", "echo\n"));
		const theirs = (
			await getFormattersForFile(path.join(control, "x.zsh"), control)
		).map((f) => f.name);
		expect(ours).toEqual(theirs);
	});

	// shfmt claims `.sh`/`.bash` only, so by default `.zsh` and `.zshrc` get none.
	it.each([
		["by dialect, whatever its extension list", {}, "x.zsh", "echo\n"],
		[
			"for a `files`-pattern file",
			{ files: [".zshrc"] },
			".zshrc",
			"setopt x\n",
		],
	])("applies the named formatter %s", async (_, extra, name, content) => {
		writeProject({
			languages: { zsh: { ...extra, format: { formatter: "shfmt" } } },
		});
		expect(await names(writeFile(name, content))).toEqual(["shfmt"]);
	});

	it.each([
		["an unknown name", undefined, { formatter: "ruf" }],
		[
			"enabled: false over another tier's formatter",
			{ formatter: "ruff" },
			{ enabled: false },
		],
	])("formats nothing for %s", async (_, global, project) => {
		if (global) writeGlobal({ languages: { python: { format: global } } });
		writeProject({ languages: { python: { format: project } } });
		expect(await names(writeFile("x.py", "x=1\n"))).toEqual([]);
		if ("formatter" in project) {
			const notice = fx.notified.find((m) =>
				m.includes("languages.python.format.formatter"),
			);
			expect(notice).toContain("[PILENS_CFG_0005]");
			expect(notice).not.toContain('"ruf"');
		}
	});

	it("never serves a governed file's answer to an ungoverned one through the cache", async () => {
		writeProject({ languages: { zsh: { format: { formatter: "shfmt" } } } });
		expect(await names(writeFile("x.zsh", "echo\n"))).toEqual(["shfmt"]);
		// Same cwd and extension, but bash by directive: the default path.
		expect(
			await names(writeFile("y.zsh", "# shellcheck shell=bash\necho\n")),
		).toEqual([]);
	});
});

describe("languages.<id>.lint — effective_config", () => {
	it("names an unlisted linter not-configured-for-language, with the lint domain's provenance", async () => {
		writeProject({
			languages: {
				typescript: { lint: { tools: ["oxlint"], mode: "all" } },
			},
		});
		const file = writeFile("a.ts", "export {};\n");
		const view = (await effectiveConfig({
			cwd: fx.projectDir,
			homeDir: fx.home,
			redact: true,
			file,
		})) as EffectiveConfigView;
		const fileView = view.file as EffectiveFileView;
		expect(fileView.languagePolicy).toMatchObject({
			key: "typescript",
			domains: { lint: { tools: ["oxlint"], mode: "all" } },
		});
		const eslint = fileView.tools.find((tool) => tool.id === "eslint");
		expect(eslint).toMatchObject({
			selected: false,
			reason: "not-configured-for-language",
		});
		expect(eslint?.decidedBy?.tier).toBe("project");
		expect(
			fileView.tools.find((tool) => tool.id === "tree-sitter")?.reason,
		).not.toBe("not-configured-for-language");
	});

	it("attributes an excluded linter to the file that set lint.tools, not lint.mode", async () => {
		writeGlobal({ languages: { typescript: { lint: { tools: ["oxlint"] } } } });
		writeProject({ languages: { typescript: { lint: { mode: "fallback" } } } });
		const file = writeFile("a.ts", "export {};\n");
		const view = (await effectiveConfig({
			cwd: fx.projectDir,
			homeDir: fx.home,
			redact: true,
			file,
		})) as EffectiveConfigView;
		const eslint = (view.file as EffectiveFileView).tools.find(
			(tool) => tool.id === "eslint",
		);
		expect(eslint?.reason).toBe("not-configured-for-language");
		expect(eslint?.decidedBy?.tier).toBe("global");
	});

	// Recurrence (#5838 r4 F7): the exclusion was credited from the LSP
	// loader's resolution, which still merges a legacy `pi-lens.json` that the
	// dispatch drops beside a canonical `.pi-lens.json`.
	// The second row's legacy entry names the file through `files` under
	// another key, so the LSP loader's match is that entry, not the dispatch's.
	it.each([
		["the same key", { typescript: { lint: { tools: ["oxlint"] } } }],
		[
			"another key that names the file",
			{ javascript: { files: ["a.ts"], lint: { tools: ["oxlint"] } } },
		],
	])(
		"credits an excluded linter to the file the dispatch read, never an ignored legacy file (%s)",
		async (_, legacy) => {
			writeGlobal({
				languages: { typescript: { lint: { tools: ["eslint"] } } },
			});
			fs.writeFileSync(
				path.join(fx.projectDir, "pi-lens.json"),
				JSON.stringify({ languages: legacy }),
			);
			writeProject({});
			const file = writeFile("a.ts", "export {};\n");
			const view = (await effectiveConfig({
				cwd: fx.projectDir,
				homeDir: fx.home,
				redact: true,
				file,
			})) as EffectiveConfigView;
			const oxlint = (view.file as EffectiveFileView).tools.find(
				(tool) => tool.id === "oxlint",
			);
			expect(oxlint?.reason).toBe("not-configured-for-language");
			expect(oxlint?.decidedBy).toMatchObject({
				key: "/languages/typescript/lint/tools",
				tier: "global",
			});
		},
	);

	// Recurrence (#5838 r6 G3): `languagePolicy.domains` read the LSP loader's
	// wider resolution, so a legacy `pi-lens.json` shadowed by a canonical
	// `.pi-lens.json` showed its lint, format and autofix choices as applied
	// while dispatch took the default path for all three. The `lsp` half keeps
	// the loader's resolution (docs/languages.md): the LSP gate still reads the
	// legacy file. The independent witness is the dispatch-side reader
	// (`languagePolicyForFilePath`, the one the formatter and autofix seams use).
	describe("a legacy pi-lens.json beside a canonical .pi-lens.json (#5838 r6 G3)", () => {
		const PYTHON = {
			lsp: { server: "python-jedi" },
			lint: { tools: ["mypy"], mode: "all" },
			format: { formatter: "black" },
			autofix: { tools: ["ruff"] },
		};
		const viewOf = async (file: string) =>
			(
				(await effectiveConfig({
					cwd: fx.projectDir,
					homeDir: fx.home,
					redact: true,
					file,
				})) as EffectiveConfigView
			).file as EffectiveFileView;
		const writeLegacy = (languages: unknown) =>
			fs.writeFileSync(
				path.join(fx.projectDir, "pi-lens.json"),
				JSON.stringify({ languages }),
			);

		// G3b
		it("shows only the lsp domain as applied; lint, format and autofix take the default path", async () => {
			writeProject({});
			writeLegacy({ python: PYTHON });
			const file = writeFile("x.py", "print(1)\n");
			expect(languagePolicyForFilePath(file)).toBeUndefined();
			const { languagePolicy } = await viewOf(file);
			expect(languagePolicy?.key).toBe("python");
			expect(Object.keys(languagePolicy?.domains ?? {})).toEqual(["lsp"]);
			expect(languagePolicy?.domains.lsp).toMatchObject({
				server: "python-jedi",
			});
			expect(languagePolicy?.yieldsTo?.lint).toBeUndefined();
		});

		it("shows no policy at all when the legacy entry sets only dispatch-side domains", async () => {
			writeProject({});
			writeLegacy({
				python: {
					lint: PYTHON.lint,
					format: PYTHON.format,
					autofix: PYTHON.autofix,
				},
			});
			const file = writeFile("x.py", "print(1)\n");
			expect(languagePolicyForFilePath(file)).toBeUndefined();
			expect((await viewOf(file)).languagePolicy).toBeUndefined();
		});

		// G3a: the canonical file's entry is the one the dispatch reads, so
		// every domain shows.
		it("shows every domain when the canonical file holds the entry", async () => {
			writeProject({ languages: { python: PYTHON } });
			const file = writeFile("x.py", "print(1)\n");
			expect(languagePolicyForFilePath(file)?.match.policy.key).toBe("python");
			const { languagePolicy } = await viewOf(file);
			expect(Object.keys(languagePolicy?.domains ?? {}).sort()).toEqual([
				"autofix",
				"format",
				"lint",
				"lsp",
			]);
		});

		// G3c: with no canonical file the legacy one is read by every consumer.
		it("shows every domain when only the legacy file exists", async () => {
			writeLegacy({ python: PYTHON });
			const file = writeFile("x.py", "print(1)\n");
			expect(languagePolicyForFilePath(file)?.match.policy.key).toBe("python");
			const { languagePolicy } = await viewOf(file);
			expect(Object.keys(languagePolicy?.domains ?? {}).sort()).toEqual([
				"autofix",
				"format",
				"lint",
				"lsp",
			]);
		});
	});

	// docs/languages.md "What counts as the project choosing": a lint area
	// names the tool and the file that shows it; a format area names the tool
	// only (#195 review F5, a stated residual).
	it("names the project's tool and the file that shows it for a lint area, the tool only for format", async () => {
		writeGlobal({
			languages: {
				typescript: {
					lint: { tools: ["oxlint"] },
					format: { formatter: "biome" },
				},
			},
		});
		writeFile("eslint.config.js", "export default [];\n");
		writeFile(".prettierrc", "{}\n");
		const file = writeFile("a.ts", "export {};\n");
		const view = (await effectiveConfig({
			cwd: fx.projectDir,
			homeDir: fx.home,
			redact: true,
			file,
		})) as EffectiveConfigView;
		const yieldsTo = (view.file as EffectiveFileView).languagePolicy?.yieldsTo;
		expect(yieldsTo?.lint?.tool).toBe("eslint");
		expect(path.basename(yieldsTo?.lint?.file ?? "")).toBe("eslint.config.js");
		expect(yieldsTo?.format?.tool).toBe("prettier");
		expect(yieldsTo?.format?.file).toBeUndefined();
	});
});

describe("languages.<id> apply — a project's own tool config (#5840)", () => {
	const lintAt = (file: string) =>
		configuredLintForFile(resolutionAt(fx.projectDir), file).lint;
	const eslintProject = () =>
		writeFile("eslint.config.js", "export default [];\n");

	it("steps a global lint choice aside for the project's own linter config", () => {
		writeGlobal({ languages: { typescript: { lint: { tools: ["oxlint"] } } } });
		eslintProject();
		expect(lintAt(writeFile("a.ts", "export {};\n"))).toBeUndefined();
	});

	it("applies a global lint choice in a project with no linter config", () => {
		writeGlobal({ languages: { typescript: { lint: { tools: ["oxlint"] } } } });
		expect(lintAt(writeFile("a.ts", "export {};\n"))?.tools).toEqual([
			"oxlint",
		]);
	});

	it("applies a global lint choice marked apply: always over the project's config", () => {
		writeGlobal({
			languages: {
				typescript: { lint: { tools: ["oxlint"], apply: "always" } },
			},
		});
		eslintProject();
		expect(lintAt(writeFile("a.ts", "export {};\n"))?.tools).toEqual([
			"oxlint",
		]);
	});

	it("applies a project lint choice over the project's own config by default", () => {
		writeProject({
			languages: { typescript: { lint: { tools: ["oxlint"] } } },
		});
		eslintProject();
		expect(lintAt(writeFile("a.ts", "export {};\n"))?.tools).toEqual([
			"oxlint",
		]);
	});

	it("lets a project choice marked apply: unconfigured step aside", () => {
		writeProject({
			languages: {
				typescript: { lint: { tools: ["oxlint"], apply: "unconfigured" } },
			},
		});
		eslintProject();
		expect(lintAt(writeFile("a.ts", "export {};\n"))).toBeUndefined();
	});

	it("never steps a global enabled: false aside", () => {
		writeGlobal({ languages: { typescript: { lint: { enabled: false } } } });
		eslintProject();
		expect(lintAt(writeFile("a.ts", "export {};\n"))?.tools).toEqual([]);
	});

	it("never steps enabled: false aside, even beside a tool choice from another file", () => {
		writeGlobal({ languages: { typescript: { lint: { tools: ["oxlint"] } } } });
		writeProject({ languages: { typescript: { lint: { enabled: false } } } });
		eslintProject();
		expect(lintAt(writeFile("a.ts", "export {};\n"))?.tools).toEqual([]);
	});

	it("steps aside for a ktlint the project chose through Spotless", () => {
		writeGlobal({ languages: { kotlin: { lint: { tools: ["detekt"] } } } });
		writeFile("build.gradle.kts", "spotless { kotlin { ktlint() } }\n");
		expect(lintAt(writeFile("A.kt", "fun a() {}\n"))).toBeUndefined();
	});

	it("yields to a Gradle ktlint plugin", () => {
		writeGlobal({ languages: { kotlin: { lint: { tools: ["detekt"] } } } });
		writeFile(
			"build.gradle.kts",
			'plugins { id("org.jlleitschuh.gradle.ktlint") version "12.1.0" }\n',
		);
		expect(lintAt(writeFile("A.kt", "fun a() {}\n"))).toBeUndefined();
	});

	it("yields to a project vale", () => {
		registerRunnerId("markdownlint");
		writeGlobal({
			languages: { markdown: { lint: { tools: ["markdownlint"] } } },
		});
		writeFile(".vale.ini", "StylesPath = styles\n");
		expect(lintAt(writeFile("a.md", "# a\n"))).toBeUndefined();
	});

	// Recurrence (#195 review B8): `projectLintChoice` read a hand-kept
	// runner-to-config map, and ktlint and vale were missing from it, so a
	// global `unconfigured` choice overrode a project that had chosen them. The
	// table below is the test's own: each runner with a config convention, a
	// file the runner lints, and the config that shows the project chose it. A
	// runner added to `LINT_RUNNER_NAMES` owes a row or a stated exemption.
	const PROJECT_CONFIGS: Record<string, [file: string, config: string]> = {
		eslint: ["a.ts", "eslint.config.js"],
		oxlint: ["a.ts", ".oxlintrc.json"],
		"biome-check-json": ["a.ts", "biome.json"],
		"ruff-lint": ["a.py", "ruff.toml"],
		mypy: ["a.py", "mypy.ini"],
		stylelint: ["a.css", ".stylelintrc.json"],
		sqlfluff: ["a.sql", ".sqlfluff"],
		rubocop: ["a.rb", ".rubocop.yml"],
		yamllint: ["a.yaml", ".yamllint"],
		markdownlint: ["a.md", ".markdownlint.json"],
		vale: ["a.md", ".vale.ini"],
		"golangci-lint": ["a.go", ".golangci.yml"],
		phpstan: ["a.php", "phpstan.neon"],
		taplo: ["a.toml", "taplo.toml"],
		shellcheck: ["a.sh", ".shellcheckrc"],
		tflint: ["a.tf", ".tflint.hcl"],
		psscriptanalyzer: ["a.ps1", "PSScriptAnalyzerSettings.psd1"],
		detekt: ["A.kt", "detekt.yml"],
		ktlint: ["A.kt", "build.gradle.kts"],
	};
	/**
	 * Runners whose config pi-lens does not read as the project's choice. Some
	 * have no config file at all; others have one pi-lens does not detect, such
	 * as swiftlint's `.swiftlint.yml` and hadolint's `.hadolint.yaml` (#5838 r4
	 * F3, an accepted residual named in docs/languages.md).
	 */
	const NO_PROJECT_CONFIG = new Set([
		"actionlint",
		"htmlhint",
		"hadolint",
		"helm-lint",
		"rust-clippy",
		"fish-indent",
		"terragrunt",
		"credo",
		"cpp-check",
		"dart-analyze",
		"gleam-check",
		"prisma-validate",
		"swiftlint",
	]);

	it("classifies every selectable linter, so a new one owes a row or an exemption", () => {
		const classified = new Set([
			...Object.keys(PROJECT_CONFIGS),
			...NO_PROJECT_CONFIG,
		]);
		expect([...LINT_RUNNER_NAMES].filter((id) => !classified.has(id))).toEqual(
			[],
		);
		expect(
			[...classified].filter((id) => !LINT_RUNNER_NAMES.includes(id as never)),
		).toEqual([]);
	});

	it.each(Object.entries(PROJECT_CONFIGS))(
		"reads the project's choice of %s from its own config",
		(runner, [file, config]) => {
			const dir = path.join(fx.home, `choice-`);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				path.join(dir, config),
				runner === "ktlint" ? "spotless { kotlin { ktlint() } }\n" : "x = 1\n",
			);
			const target = path.join(dir, file);
			fs.writeFileSync(target, "x\n");
			expect(projectLintChoice(target)?.tool).toBe(runner);
		},
	);

	it("drops an apply value it does not know, with a record, and uses the default", () => {
		writeGlobal({
			languages: {
				typescript: { lint: { tools: ["oxlint"], apply: "sometimes" } },
			},
		});
		eslintProject();
		expect(lintAt(writeFile("a.ts", "export {};\n"))).toBeUndefined();
		expect(
			resolutionAt(fx.projectDir).records.map((record) => record.key),
		).toContain("/languages/typescript/lint/apply");
	});

	describe("format", () => {
		const names = async (file: string, cwd = fx.projectDir) =>
			(await getFormattersForFile(file, cwd)).map((f) => f.name);
		const control = async () => {
			const dir = path.join(fx.home, "control");
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, ".prettierrc"), "{}\n");
			fs.writeFileSync(path.join(dir, "a.ts"), "export {};\n");
			return names(path.join(dir, "a.ts"), dir);
		};

		it("steps a global formatter aside for the project's own formatter config", async () => {
			writeGlobal({
				languages: { typescript: { format: { formatter: "shfmt" } } },
			});
			writeFile(".prettierrc", "{}\n");
			const ours = await names(writeFile("a.ts", "export {};\n"));
			expect(ours).not.toEqual(["shfmt"]);
			expect(ours).toEqual(await control());
		});

		it("applies a global formatter in a project with no formatter config", async () => {
			writeGlobal({
				languages: { typescript: { format: { formatter: "shfmt" } } },
			});
			expect(await names(writeFile("a.ts", "export {};\n"))).toEqual(["shfmt"]);
		});

		it("applies a global formatter marked apply: always over the project's config", async () => {
			writeGlobal({
				languages: {
					typescript: { format: { formatter: "shfmt", apply: "always" } },
				},
			});
			writeFile(".prettierrc", "{}\n");
			expect(await names(writeFile("a.ts", "export {};\n"))).toEqual(["shfmt"]);
		});

		it("never steps a global format enabled: false aside", async () => {
			writeGlobal({ languages: { c: { format: { enabled: false } } } });
			writeFile(".clang-format", "BasedOnStyle: LLVM\n");
			expect(await names(writeFile("a.c", "int x;\n"))).toEqual([]);
		});
	});
});
