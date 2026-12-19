/**
 * Tests for the shared rule-id normalization
 * (`clients/dispatch/rule-id-normalize.ts`). The same strip pipeline
 * (`ast-grep:` prefix + `-js` suffix) is consumed by:
 *
 * - `clients/dispatch/inline-suppressions.ts` (matches `pi-lens-ignore` comments)
 * - `clients/dispatch/rule-policy.ts` (matches `disable`/`select` list entries)
 * - `tools/lens-diagnostics.ts` (dedup in mode=full merge)
 *
 * Diverging them would let a single user-facing rule id (e.g. `no-eval`)
 * silently drop protection across the three surfaces. These tests probe
 * the contract the matcher guarantees.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	deriveRuleIdLanguageSuffixes,
	normalizeRuleId,
} from "../../../clients/dispatch/rule-id-normalize.js";
import { getBundledAstGrepRuleSources } from "../../../clients/sgconfig.js";
import { removeTempDirSync } from "../test-utils.js";

const CODERABBIT_RULES_DIR = "rules/ast-grep-rules/coderabbit/rules";

type RulePathAlias =
	| "none"
	| "user-both"
	| "user-secondary-only"
	| "project-both";

const tempDirs: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) {
		removeTempDirSync(dir);
	}
});

function bundledRuleDirs(): { primary: string; secondary: string } {
	const bundled = getBundledAstGrepRuleSources();
	const primary = bundled.find(
		(source) => source.exists && source.tier === "primary",
	);
	const secondary = bundled.find(
		(source) => source.exists && source.tier === "secondary",
	);
	expect(primary).toBeDefined();
	expect(secondary).toBeDefined();
	return { primary: primary!.dir, secondary: secondary!.dir };
}

async function freshNormalizeRuleId(
	alias: RulePathAlias,
): Promise<(ruleId: string) => string> {
	const project = fs.mkdtempSync(
		path.join(os.tmpdir(), "pi-lens-rule-id-alias-project-"),
	);
	const userHome = fs.mkdtempSync(
		path.join(os.tmpdir(), "pi-lens-rule-id-alias-home-"),
	);
	tempDirs.push(project, userHome);
	const previousHome = process.env.PI_LENS_HOME;
	process.env.PI_LENS_HOME = userHome;
	const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(project);
	try {
		const { primary, secondary } = bundledRuleDirs();
		const linkType = process.platform === "win32" ? "junction" : "dir";
		const link = (target: string, at: string): void => {
			fs.mkdirSync(path.dirname(at), { recursive: true });
			fs.symlinkSync(target, at, linkType);
		};
		const userPaths = {
			primary: path.join(userHome, "rules", "ast-grep-rules", "rules"),
			secondary: path.join(
				userHome,
				"rules",
				"ast-grep-rules",
				"coderabbit",
				"rules",
			),
		};
		const projectPaths = {
			primary: path.join(project, "rules", "ast-grep-rules", "rules"),
			secondary: path.join(
				project,
				"rules",
				"ast-grep-rules",
				"coderabbit",
				"rules",
			),
		};
		if (alias === "user-both") {
			link(primary, userPaths.primary);
			link(secondary, userPaths.secondary);
		} else if (alias === "user-secondary-only") {
			link(secondary, userPaths.secondary);
		} else if (alias === "project-both") {
			link(primary, projectPaths.primary);
			link(secondary, projectPaths.secondary);
		}
		// RULE_ID_LANGUAGE_SUFFIXES is derived at module init, so each alias
		// case needs a fresh evaluation under its own env and cwd.
		vi.resetModules();
		const mod = await import("../../../clients/dispatch/rule-id-normalize.js");
		return mod.normalizeRuleId;
	} finally {
		cwdSpy.mockRestore();
		if (previousHome === undefined) delete process.env.PI_LENS_HOME;
		else process.env.PI_LENS_HOME = previousHome;
	}
}

function expectBundledSuffixesStrip(
	normalize: (ruleId: string) => string,
): void {
	const { secondary } = bundledRuleDirs();
	const suffixes = deriveRuleIdLanguageSuffixes(secondary);
	expect(suffixes.size).toBeGreaterThan(1);
	expect(suffixes.has("go")).toBe(true);
	for (const suffix of suffixes) {
		expect(normalize(`ast-grep:rule-${suffix}`)).toBe("rule");
	}
	expect(normalize("ast-grep:missing-ssl-minversion-go")).toBe(
		"missing-ssl-minversion",
	);
}

describe("rule-id-normalize", () => {
	it("strips the ast-grep: prefix", () => {
		expect(normalizeRuleId("ast-grep:no-eval")).toBe("no-eval");
	});

	it("strips the shuck: source prefix (shuck LSP diagnostics carry native C/S/P/X/K codes, #3968)", () => {
		// The shuck LSP renders `rule` as `shuck:C001`
		// (clients/dispatch/utils/lsp-diagnostics.ts); a user suppressing the
		// native code (`rules.<id>.disable: ["C001"]` or `pi-lens-ignore:
		// C001`) must reach it.
		expect(normalizeRuleId("shuck:C001")).toBe("C001");
		expect(normalizeRuleId("shuck:K006")).toBe("K006");
	});

	it("strips the Pyright and basedpyright source prefixes (#4629)", () => {
		// pyright-langserver publishes `source: "Pyright"` and
		// basedpyright-langserver `source: "basedpyright"` (the captured bytes in
		// tests/fixtures/lsp-cli-copies); the `pyright` CLI prints the bare code.
		expect(normalizeRuleId("Pyright:reportAssignmentType")).toBe(
			"reportAssignmentType",
		);
		expect(normalizeRuleId("basedpyright:reportUnusedImport")).toBe(
			"reportUnusedImport",
		);
	});

	it("keeps the prefix of a server that is not on the closed list (#4629)", () => {
		// Another analyzer's code may spell like Pyright's; stripping every
		// `<source>:` would merge their findings. The list names the servers whose
		// analyzer pi-lens also runs as a CLI, spelled as each publishes it.
		for (const rule of [
			"ty:invalid-assignment",
			"pyright:reportAssignmentType",
			"Basedpyright:reportAssignmentType",
			"Pylance:reportAssignmentType",
			"Jedi:unknown",
		]) {
			expect(normalizeRuleId(rule)).toBe(rule);
		}
	});

	it("keeps a code that merely contains a source token (anchored strip)", () => {
		expect(normalizeRuleId("notshuck:C001")).toBe("notshuck:C001");
		expect(normalizeRuleId("notPyright:reportAssignmentType")).toBe(
			"notPyright:reportAssignmentType",
		);
	});

	it("strips the -js suffix", () => {
		expect(normalizeRuleId("no-eval-js")).toBe("no-eval");
	});

	it("covers every language suffix present in the bundled CodeRabbit tree", () => {
		const suffixes = deriveRuleIdLanguageSuffixes(CODERABBIT_RULES_DIR);
		for (const suffix of suffixes) {
			expect(normalizeRuleId(`rule-${suffix}`)).toBe("rule");
		}
	});

	it("strips both forms (ast-grep: prefix + -js suffix)", () => {
		expect(normalizeRuleId("ast-grep:no-eval-js")).toBe("no-eval");
	});

	it("is a no-op on a bare rule id", () => {
		expect(normalizeRuleId("no-eval")).toBe("no-eval");
	});

	it("is idempotent (normalize is a fixed point)", () => {
		const forms = [
			"no-eval",
			"ast-grep:no-eval",
			"no-eval-js",
			"ast-grep:no-eval-js",
			"Pyright:reportAssignmentType",
			"basedpyright:reportAssignmentType",
		];
		for (const form of forms) {
			const once = normalizeRuleId(form);
			const twice = normalizeRuleId(once);
			expect(twice).toBe(once);
		}
	});

	it("does NOT strip a substring -js (only the trailing suffix)", () => {
		// `-js` mid-id is part of the rule name, not a language suffix.
		// The regex `.replace(/-js$/, "")` only matches the trailing suffix.
		expect(normalizeRuleId("no-js-comment")).toBe("no-js-comment");
		expect(normalizeRuleId("jsdoc-extra")).toBe("jsdoc-extra");
	});

	it("collapses a distinct rule literally named '<stem>-js' onto its stem (documented conflation)", () => {
		// `normalizeRuleId` can't tell a language-tag `-js` suffix (the napi
		// variant of `no-eval`, i.e. `no-eval-js`) apart from a `-js` that's
		// part of a rule's own name. A rule genuinely named `prefer-js`
		// normalizes to the same "prefer" as an unrelated `prefer` rule — a
		// deliberate side effect of the shared strip, not a bug. See this
		// module's doc comment and docs/globalconfig.md.
		expect(normalizeRuleId("prefer-js")).toBe(normalizeRuleId("prefer"));
		expect(normalizeRuleId("prefer-js")).toBe("prefer");
	});
});

describe("rule-id-normalize — bundled suffix lookup under rule-path aliases (#6397 C6.2)", () => {
	it("strips every bundled CodeRabbit language suffix when both user rule paths alias the package paths", async () => {
		expectBundledSuffixesStrip(await freshNormalizeRuleId("user-both"));
	});

	it("strips every bundled CodeRabbit language suffix when only the user secondary rule path aliases the package secondary", async () => {
		expectBundledSuffixesStrip(
			await freshNormalizeRuleId("user-secondary-only"),
		);
	});

	it("strips every bundled CodeRabbit language suffix when both project rule paths alias the package paths", async () => {
		expectBundledSuffixesStrip(await freshNormalizeRuleId("project-both"));
	});

	it("strips every bundled CodeRabbit language suffix with no rule-path alias (control)", async () => {
		expectBundledSuffixesStrip(await freshNormalizeRuleId("none"));
	});
});
