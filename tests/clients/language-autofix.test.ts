/**
 * `languages.<id>.autofix` (#195): the per-language fixer policy.
 *
 * Real config files on disk, the real autofix owner
 * (`getAutofixPolicyForFile`, which both autofix paths ask), and the real
 * `runAutofix` for the paths that must not start a fixer at all: a policy
 * that turns fixing off, and the global switch that a policy cannot override.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_MIGRATION_RECORDS } from "../../clients/config-core/records.js";
import {
	effectiveConfig,
	type EffectiveConfigView,
	type EffectiveFileView,
} from "../../clients/effective-config.js";
import { runAutofix } from "../../clients/pipeline.js";
import {
	getAutofixPolicyForFile,
	hasKtfmtConfig,
} from "../../clients/tool-policy.js";
import { useLanguageConfigFixture } from "../support/language-config-fixture.js";

const fx = useLanguageConfigFixture("pi-lens-language-autofix-");
const { writeGlobal, writeProject } = fx;
const file = (name: string, content = "x\n"): string =>
	fx.writeFile(name, content);

function preferred(
	target: string,
	context = {},
): readonly string[] | undefined {
	return getAutofixPolicyForFile(target, context)?.preferredTools;
}

describe("languages.<id>.autofix — the owner", () => {
	it("leaves the default policy alone with no policy, or a policy that chooses neither lint nor autofix", () => {
		// Each answer is read cold: the format-only entry is on disk before its
		// project's first read, and the control is a separate folder.
		writeProject({ languages: { typescript: { format: { enabled: false } } } });
		const governed = file("a.ts", "export {};\n");
		const controlDir = path.join(fx.home, "control");
		fs.mkdirSync(controlDir, { recursive: true });
		const control = path.join(controlDir, "a.ts");
		fs.writeFileSync(control, "export {};\n");
		const before = getAutofixPolicyForFile(control, { hasEslintConfig: true });
		expect(
			getAutofixPolicyForFile(governed, { hasEslintConfig: true }),
		).toEqual(before);
		expect(before?.preferredTools).toEqual(["eslint"]);
	});

	it("runs exactly the listed fixers, in the listed order", () => {
		writeProject({
			languages: { typescript: { autofix: { tools: ["oxlint", "biome"] } } },
		});
		const policy = getAutofixPolicyForFile(file("a.ts", "export {};\n"), {
			hasEslintConfig: true,
		});
		expect(policy?.preferredTools).toEqual(["oxlint", "biome"]);
		expect(policy?.defaultTool).toBe("oxlint");
		expect(policy?.safe).toBe(true);
	});

	it("follows lint.tools when autofix is unset: no eslint --fix when the project chose oxlint", () => {
		writeProject({
			languages: { typescript: { lint: { tools: ["oxlint"], mode: "all" } } },
		});
		expect(
			preferred(file("a.ts", "export {};\n"), { hasEslintConfig: true }),
		).toEqual(["oxlint"]);
	});

	it("maps lint runner ids to their fixers, skipping linters that cannot fix", () => {
		writeProject({
			languages: {
				python: { lint: { tools: ["mypy", "ruff-lint"], mode: "all" } },
			},
		});
		expect(preferred(file("a.py", "x = 1\n"))).toEqual(["ruff"]);
	});

	it("fixes nothing for autofix.enabled: false, even over tools from another tier", () => {
		writeGlobal({
			languages: { typescript: { autofix: { tools: ["eslint"] } } },
		});
		writeProject({
			languages: { typescript: { autofix: { enabled: false } } },
		});
		expect(
			preferred(file("a.ts", "export {};\n"), { hasEslintConfig: true }),
		).toEqual([]);
	});

	it("fixes nothing when the language's lint policy runs no linters", () => {
		writeProject({ languages: { typescript: { lint: { enabled: false } } } });
		expect(
			preferred(file("a.ts", "export {};\n"), { hasEslintConfig: true }),
		).toEqual([]);
	});

	it("prefers autofix.tools over lint.tools", () => {
		writeProject({
			languages: {
				typescript: {
					lint: { tools: ["oxlint"], mode: "all" },
					autofix: { tools: ["biome"] },
				},
			},
		});
		expect(preferred(file("a.ts", "export {};\n"))).toEqual(["biome"]);
	});

	it("drops an unknown or unsafe fixer with a record that does not quote it", () => {
		writeProject({
			languages: { typescript: { autofix: { tools: ["eslnt", "eslint"] } } },
		});
		expect(preferred(file("a.ts", "export {};\n"))).toEqual(["eslint"]);
		const notice = fx.notified.find((m) =>
			m.includes("languages.typescript.autofix.tools"),
		);
		expect(notice).toContain("[PILENS_CFG_0005]");
		expect(notice).toContain("not a safe autofix tool");
		expect(notice).not.toContain("eslnt");
	});

	// Recurrence (#5838 r4 F5): the dropped-fixer records skipped the bound
	// every other config record obeys, one notice per listed name.
	it("bounds a flood of dropped-fixer warnings like every other config record", () => {
		const tools = Array.from({ length: 100 }, (_, index) => `nofix${index}`);
		writeProject({ languages: { typescript: { autofix: { tools } } } });
		expect(preferred(file("a.ts", "export {};\n"))).toEqual([]);
		expect(fx.notified.length).toBeLessThanOrEqual(MAX_MIGRATION_RECORDS);
		expect(
			fx.notified.some((m) =>
				m.includes("further config notices were suppressed"),
			),
		).toBe(true);
	});

	it("gives dart-analyze its project-wide dedup boundary", () => {
		writeProject({
			languages: { dart: { autofix: { tools: ["dart-analyze"] } } },
		});
		expect(
			getAutofixPolicyForFile(file("a.dart", "void main() {}\n"))?.scope,
		).toBe("dart-project");
	});
});

describe("languages.<id>.autofix — the write pipeline", () => {
	const deps = {
		biomeClient: {} as never,
		ruffClient: {} as never,
		fixedThisTurn: new Set<string>(),
	};

	it("starts no fixer when the policy turns fixing off", async () => {
		writeProject({
			languages: { typescript: { autofix: { enabled: false } } },
		});
		const target = file("a.ts", "export {};\n");
		const result = await runAutofix(
			target,
			fx.projectDir,
			() => false,
			() => {},
			{ ...deps, fixedThisTurn: new Set() },
		);
		expect(result.attemptedTools).toEqual([]);
		expect(result.skipReason).toBe("no_safe_tools");
	});

	it("narrow only: enabled: true cannot override the global autofix switch", async () => {
		writeProject({
			languages: {
				typescript: { autofix: { enabled: true, tools: ["eslint"] } },
			},
		});
		const target = file("a.ts", "export {};\n");
		const result = await runAutofix(
			target,
			fx.projectDir,
			(flag) => flag === "no-autofix",
			() => {},
			{ ...deps, fixedThisTurn: new Set() },
		);
		expect(result.attemptedTools).toEqual([]);
		expect(result.skipReason).toBe("disabled_by_flag");
	});
});

describe("languages.<id>.autofix — a project's own tool config (#5840)", () => {
	it("steps fixers that follow a global lint choice aside for the project's linter config", () => {
		writeGlobal({ languages: { typescript: { lint: { tools: ["oxlint"] } } } });
		file("eslint.config.js", "export default [];\n");
		const ts = file("a.ts", "export {};\n");
		expect(preferred(ts, { hasEslintConfig: true })).toEqual(["eslint"]);
	});

	it("runs the global choice's fixers in a project with no linter config", () => {
		writeGlobal({ languages: { typescript: { lint: { tools: ["oxlint"] } } } });
		expect(preferred(file("a.ts", "export {};\n"))).toEqual(["oxlint"]);
	});

	it("keeps global autofix.tools marked apply: always over the project's config", () => {
		writeGlobal({
			languages: {
				typescript: { autofix: { tools: ["oxlint"], apply: "always" } },
			},
		});
		file("eslint.config.js", "export default [];\n");
		const ts = file("a.ts", "export {};\n");
		expect(preferred(ts, { hasEslintConfig: true })).toEqual(["oxlint"]);
	});

	// Recurrence (#5838 r4 F10): the autofix area asked only for a project
	// linter config, so a Spotless ktfmt setup, which no lint runner reads,
	// lost to a global ktlint choice.
	it("steps a global autofix choice aside for a project that formats Kotlin with ktfmt", async () => {
		writeGlobal({ languages: { kotlin: { autofix: { tools: ["ktlint"] } } } });
		file("build.gradle.kts", "spotless { kotlin { ktfmt() } }\n");
		const kt = file("A.kt", "class A\n");
		expect(
			preferred(kt, { hasKtfmtConfig: hasKtfmtConfig(fx.projectDir) }),
		).toEqual(["ktfmt"]);
		const view = (await effectiveConfig({
			cwd: fx.projectDir,
			homeDir: fx.home,
			redact: true,
			file: kt,
		})) as EffectiveConfigView;
		expect(
			(view.file as EffectiveFileView).languagePolicy?.yieldsTo?.autofix,
		).toEqual({ tool: "ktfmt" });
	});
});
