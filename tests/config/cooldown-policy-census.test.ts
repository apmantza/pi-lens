/**
 * #6388: one owner for tool cooldowns and install retries.
 *
 * `clients/dispatch/runners/utils/availability-policy.ts` owns the retry
 * ladders. `runner-helpers.ts`, in the same directory, had a second formula
 * (60 s first, not 30 s) and a boolean that ended installs after one failure.
 * This census refuses both shapes.
 *
 * ## State table
 *
 * | form                                                      | read as |
 * | --------------------------------------------------------- | ------- |
 * | `**`, `<<`, `*=`, `**=`, `<<=`, the name `pow`, or `Math`  | growth  |
 * |   used other than as `Math.name`, in `clients/`            |         |
 * | `*` with an operand that is not a number literal, in      | growth  |
 * |   `clients/dispatch/runners/`                              |         |
 * | an expression that adds to, or compares, a clock reading  | window  |
 * |   in `clients/dispatch/runners/`                           |         |
 * | a branch before an install call, in `clients/dispatch/`    | gate    |
 * | an install name read any other way than a direct call     | hit     |
 *
 * A growth site is pinned by function and count, a window or gate by function
 * and text, each with a reason. A clock reading is any use of `Date` or
 * `performance`, or a name the file binds to an expression that holds one. A
 * gate that calls a helper of the same file also pins the helper's body, so a
 * flag cannot move into the helper.
 *
 * Bounds: `clients/dispatch/` is the gate population. Clients outside it that
 * call the installer (`formatters.ts`, `lsp/`) keep their own state.
 * `hard-failure-summary.ts` and `spawn-timeout-cooldown.ts` hold one fixed
 * window each outside the runners, so no row names them; a growing one there
 * is a growth hit. A runner's own branch before it calls a `runner-helpers`
 * resolver is not a gate row. An imported gate (`shouldAutoInstallTool`) is
 * pinned by its call, not its body, and a gate on a local variable by its name,
 * not its initializer.
 */

import * as path from "node:path";
import type { SgNode } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { parseNodes } from "../support/ast-census.js";
import {
	auditRegistry,
	listSourceFiles,
	readWalkedFiles,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";

const ROOT = path.resolve(__dirname, "../..");
const RUNNERS = "clients/dispatch/runners/";
const GATED = "clients/dispatch/";
const INSTALLS = new Set(["ensureTool"]);

const GROWTH_TOKENS = new Set(["**", "<<", "*=", "**=", "<<="]);
const GROWTH_TEXT = /\*\*|<<|\*=|\bpow\b|\bMath\b(?!\.)/;
const COMPARISONS = new Set(["<", ">", "<=", ">="]);
const FUNCTIONS = new Set([
	"function_declaration",
	"function_expression",
	"generator_function_declaration",
	"arrow_function",
	"method_definition",
]);

const operatorOf = (node: SgNode): string =>
	node.field("operator")?.text() ?? "";
const flat = (node: SgNode): string =>
	stripSource(node.text(), { strings: "keep" }).replace(/\s+/g, " ").trim();

function functionName(node: SgNode): string | undefined {
	const named = node.field("name")?.text();
	if (named) return named;
	const parent = node.parent();
	return parent?.kind() === "variable_declarator"
		? parent.field("name")?.text()
		: undefined;
}

/** The nearest named function, else the module-level binding, else the file. */
function ownerOf(node: SgNode): string {
	let binding = "<module>";
	for (const up of node.ancestors()) {
		if (FUNCTIONS.has(String(up.kind()))) {
			const name = functionName(up);
			if (name) return name;
		}
		if (up.kind() === "variable_declarator")
			binding = up.field("name")?.text() ?? binding;
	}
	return binding;
}

function isNumberOnly(node: SgNode | null): boolean {
	if (!node) return false;
	if (node.kind() === "number") return true;
	if (node.kind() === "parenthesized_expression")
		return isNumberOnly(node.child(1));
	return (
		node.kind() === "binary_expression" &&
		isNumberOnly(node.field("left")) &&
		isNumberOnly(node.field("right"))
	);
}

function isGrowth(node: SgNode, inRunners: boolean): boolean {
	const kind = String(node.kind());
	if (GROWTH_TOKENS.has(kind)) return true;
	if (kind === "*" && inRunners) {
		const parent = node.parent();
		return parent?.kind() === "binary_expression" && !isNumberOnly(parent);
	}
	if (!/identifier/.test(kind)) return false;
	if (node.text() === "pow") return true;
	if (node.text() !== "Math") return false;
	const parent = node.parent();
	return !(
		parent?.kind() === "member_expression" &&
		parent.field("object")?.id() === node.id()
	);
}

/** Whether a node's own value reads a clock; call arguments are not its value. */
function holdsClock(node: SgNode, clocks: ReadonlySet<string>): boolean {
	const kind = String(node.kind());
	if (kind === "identifier") return clocks.has(node.text());
	if (FUNCTIONS.has(kind) || /^(arguments|object|array)$/.test(kind))
		return false;
	return node.children().some((child) => holdsClock(child, clocks));
}

function windowSites(nodes: readonly SgNode[]): SgNode[] {
	const clocks = new Set(["Date", "performance"]);
	const bindings = nodes.flatMap((node) => {
		const value = node.field("value");
		const name = node.field("name") ?? node.field("pattern");
		return value && name?.kind() === "identifier" ? [{ name, value }] : [];
	});
	for (let before = 0; before !== clocks.size;) {
		before = clocks.size;
		for (const { name, value } of bindings)
			if (holdsClock(value, clocks)) clocks.add(name.text());
	}
	return nodes.filter(
		(node) =>
			node.kind() === "binary_expression" &&
			(operatorOf(node) === "+" || COMPARISONS.has(operatorOf(node))) &&
			holdsClock(node, clocks),
	);
}

interface Source {
	file: string;
	source: string;
}

function scanLadders(sources: readonly Source[]): string[] {
	const counts = new Map<string, number>();
	const windows = new Set<string>();
	for (const { file, source } of sources) {
		const inRunners = file.startsWith(RUNNERS);
		const code = stripSource(source);
		if (
			!GROWTH_TEXT.test(code) &&
			!(inRunners && /\*|\b(Date|performance)\b/.test(code))
		)
			continue;
		const nodes = parseNodes(source);
		for (const node of nodes)
			if (isGrowth(node, inRunners)) {
				const key = `growth ${file}#${ownerOf(node)}`;
				counts.set(key, (counts.get(key) ?? 0) + 1);
			}
		if (inRunners)
			for (const node of windowSites(nodes))
				windows.add(`window ${file}#${ownerOf(node)}: ${flat(node)}`);
	}
	return [...[...counts].map(([key, n]) => `${key}@${n}`), ...windows];
}

/** The condition a branch tests, or its left operand when it short-circuits. */
function branchCondition(node: SgNode): SgNode | null {
	switch (node.kind()) {
		case "if_statement":
		case "ternary_expression":
		case "while_statement":
		case "for_statement":
		case "do_statement":
			return node.field("condition");
		case "switch_statement":
			return node.field("value");
		case "binary_expression":
			return ["&&", "||", "??"].includes(operatorOf(node))
				? node.field("left")
				: null;
		default:
			return null;
	}
}

/** Every branch before an install call, or the unreadable reference itself. */
function scanInstallGates(sources: readonly Source[]): string[] {
	const hits: string[] = [];
	for (const { file, source } of sources) {
		if (!file.startsWith(GATED)) continue;
		if (![...INSTALLS].some((name) => source.includes(name))) continue;
		const nodes = parseNodes(source);
		const helpers = new Map(
			nodes
				.filter((node) => FUNCTIONS.has(String(node.kind())))
				.map((node) => [functionName(node) ?? "", node] as const),
		);
		for (const node of nodes) {
			const text = node.text().replace(/^["'`]|["'`]$/g, "");
			if (!/identifier|^string$/.test(String(node.kind()))) continue;
			if (!INSTALLS.has(text)) continue;
			const parent = node.parent();
			if (parent?.kind() === "import_specifier" && !parent.field("alias"))
				continue;
			const owner = ownerOf(node);
			if (
				node.kind() !== "identifier" ||
				parent?.kind() !== "call_expression" ||
				parent.field("function")?.id() !== node.id()
			) {
				hits.push(`unread ${file}#${owner}: ${flat(parent ?? node)}`);
				continue;
			}
			hits.push(`call ${file}#${owner}: ${flat(parent)}`);
			const enclosing = node
				.ancestors()
				.filter((up) => FUNCTIONS.has(String(up.kind())))
				.at(-1);
			const callAt = node.range().start.index;
			for (const branch of nodes) {
				const condition = branchCondition(branch);
				if (!condition || !enclosing) continue;
				const { start, end } = condition.range();
				if (start.index < enclosing.range().start.index) continue;
				if (end.index > callAt) continue;
				hits.push(`gate ${file}#${owner}: ${flat(condition)}`);
				for (const [name, helper] of helpers)
					if (name && condition.text().includes(`${name}(`))
						hits.push(`helper ${file}#${name}: ${flat(helper)}`);
			}
		}
	}
	return [...new Set(hits)];
}

const LADDERS: Record<string, string> = {
	"growth clients/bash-file-access.ts#utf8Sequence@1":
		"UTF-8 byte arithmetic, no time value",
	"growth clients/blocker-ledger.ts#noteResolvedBlockerFile@1":
		"splits a write-order token, no time value",
	"growth clients/dispatch/runners/psscriptanalyzer.ts#resolvePowerShellCmd@1":
		"sum of the probe budgets of one search, no retry wait",
	"growth clients/dispatch/runners/utils/availability-policy.ts#INSTALL_TRANSIENT_COOLDOWNS_MS@1":
		"the owner's install ladder",
	"growth clients/dispatch/runners/utils/availability-policy.ts#transientRetryDelayMs@2":
		"the owner's transient ladder",
	"growth clients/dispatch/runners/utils/runner-helpers.ts#recordAvailabilityProbeOverrun@1":
		"twice one probe's budget marks an overrun, no retry wait",
	"growth clients/dispatch/runners/yaml-rule-parser.ts#calculateRuleComplexity@2":
		"rule complexity score, no time value",
	"growth clients/git-check-attr.ts#noteGitAttributeFailure@1":
		"git check-attr back-off, not tool availability",
	"growth clients/hashline-anchor.ts#HASH_PROBE_STRIDE@1":
		"hash arithmetic, no time value",
	"growth clients/hashline-anchor.ts#HASH_SPACE@1":
		"hash arithmetic, no time value",
	"growth clients/hashline-anchor.ts#readU32@3":
		"hash arithmetic, no time value",
	"growth clients/hashline-anchor.ts#rotl32@1":
		"hash arithmetic, no time value",
	"growth clients/hashline-anchor.ts#setBit@1":
		"hash arithmetic, no time value",
	"growth clients/installer/index.ts#scheduleProbeFlushRetry@1":
		"back-off of the probe-cache file write, not of a tool",
	"growth clients/lsp/client-registry.ts#acquireClientForServer@1":
		"language-server restart back-off, owned by the registry",
	"growth clients/lsp/client-registry.ts#spawnClient@2":
		"language-server restart back-off, owned by the registry",
	"growth clients/lsp/client.ts#watchedFileOwes@1":
		"converts an LSP file change type to its WatchKind bit",
	"growth clients/resource-sampler.ts#nextDelayMs@1":
		"sampling interval of a running child, no retry",
	"growth clients/word-index.ts#searchWordIndex@3":
		"search score, no time value",
	"growth clients/write-ordering-guard.ts#writeOrderToken@1":
		"packs a write-order token, no time value",
	"window clients/dispatch/runners/cpp-check.ts#resolveCompiler: Date.now() + HOOK_WALL_BUDGET_MS.tool_result_edit":
		"absolute deadline of one run's own budget, not a retry wait",
	"window clients/dispatch/runners/dart-analyze.ts#run: Date.now() + HOOK_WALL_BUDGET_MS.tool_result_edit":
		"absolute deadline of one run's own budget, not a retry wait",
	"window clients/dispatch/runners/elixir-check.ts#run: Date.now() + HOOK_WALL_BUDGET_MS.tool_result_edit":
		"absolute deadline of one run's own budget, not a retry wait",
	"window clients/dispatch/runners/fish-indent.ts#run: Date.now() + HOOK_WALL_BUDGET_MS.tool_result_edit":
		"absolute deadline of one run's own budget, not a retry wait",
	"window clients/dispatch/runners/helm-lint.ts#lintChart: Date.now() + HELM_LINT_TIMEOUT_MS":
		"absolute deadline of one run's own budget, not a retry wait",
	"window clients/dispatch/runners/helm-render.ts#renderAndValidate: Date.now() + RENDER_TIMEOUT_MS":
		"absolute deadline of one run's own budget, not a retry wait",
	"window clients/dispatch/runners/helm-render.ts#runIacPass: Date.now() + TRIVY_TIMEOUT_MS":
		"absolute deadline of one run's own budget, not a retry wait",
	"window clients/dispatch/runners/psscriptanalyzer.ts#run: Date.now() + HOOK_WALL_BUDGET_MS.tool_result_edit":
		"absolute deadline of one run's own budget, not a retry wait",
	"window clients/dispatch/runners/rust-clippy.ts#run: left < CLIPPY_WIDEN_MIN_MS":
		"checks the remaining budget for the same run's --all-targets pass",
	"window clients/dispatch/runners/tree-sitter.ts#run: Date.now() - lastBlast < BLAST_COOLDOWN_MS":
		"5 s pause between impact reports of one file, no tool",
	"window clients/dispatch/runners/utils/availability-policy.ts#noteProvisionallyAvailable: Date.now() + delay":
		"the owner arms its transient ladder",
	"window clients/dispatch/runners/utils/availability-policy.ts#noteUnavailable: Date.now() + delay":
		"the owner arms its transient ladder",
	"window clients/dispatch/runners/utils/availability-policy.ts#noteUnavailable: Date.now() + installDelay":
		"the owner arms its install ladder",
	"window clients/dispatch/runners/utils/availability-policy.ts#read: Date.now() >= effectiveRetryAtMs()":
		"the owner reads its cooldown",
	"window clients/dispatch/runners/utils/availability-policy.ts#startHostStallSampler: lateness > 0":
		"measures event-loop delay, no retry wait",
	"window clients/dispatch/runners/utils/availability-policy.ts#startHostStallSampler: tail > 0":
		"measures event-loop delay, no retry wait",
	"window clients/dispatch/runners/utils/candidate-probe.ts#probeAvailabilityCandidates: Date.now() + timeoutMs":
		"absolute deadline of one run's own budget, not a retry wait",
	"window clients/dispatch/runners/utils/runner-helpers.ts#isAvailableAsync: Date.now() + probeBudgetMs":
		"absolute deadline of one run's own budget, not a retry wait",
	"window clients/dispatch/runners/utils/runner-helpers.ts#isInstallCoolingDown: Date.now() < state.failedAtMs + delayMs":
		"waits on the owner's install ladder",
	"window clients/dispatch/runners/utils/runner-helpers.ts#recordAvailabilityProbeOverrun: elapsedMs <= budgetMs":
		"compares one probe's time with its budget",
	"window clients/dispatch/runners/utils/runner-helpers.ts#recordAvailabilityProbeOverrun: elapsedMs <= budgetMs * 2":
		"compares one probe's time with its budget",
	'window clients/dispatch/runners/utils/runner-helpers.ts#runManagedVerification: Date.now() + transientRetryDelayMs( attempts, "probe-timeout", MANAGED_VERIFY_COOLDOWN_MAX_MS, )':
		"waits on the owner's transient ladder",
	"window clients/dispatch/runners/utils/runner-helpers.ts#verifyManagedCandidate: Date.now() < memo.retryAtMs":
		"reads the wait runManagedVerification stored",
	"window clients/dispatch/runners/yaml-rule-parser.ts#getCachedRules: now - cached.checkedAtMs < RULES_CACHE_FRESHNESS_CADENCE_MS":
		"rule cache age, no tool",
};

const INSTALL_GATES: Record<string, string> = {
	"call clients/dispatch/runners/utils/runner-helpers.ts#discoverManagedTool: ensureTool(toolId, { allowInstall: false })":
		"discovery only, never installs",
	"call clients/dispatch/runners/utils/runner-helpers.ts#resolveAvailableOrInstallUnshared: ensureTool(toolId)":
		"the runners' install call",
	"call clients/dispatch/runners/utils/runner-helpers.ts#resolveManagedToolClient: ensureTool(options.toolId)":
		"the clients' install call",
	"gate clients/dispatch/runners/utils/runner-helpers.ts#resolveAvailableOrInstallUnshared: (!shouldAutoInstallTool(toolId))":
		"registry opt-in for auto-install",
	"gate clients/dispatch/runners/utils/runner-helpers.ts#resolveAvailableOrInstallUnshared: (available)":
		"the tool answered, nothing to install",
	'gate clients/dispatch/runners/utils/runner-helpers.ts#resolveAvailableOrInstallUnshared: (checker.getOutcome?.(cwd) !== "missing")':
		"only a missing tool is installable",
	"gate clients/dispatch/runners/utils/runner-helpers.ts#resolveAvailableOrInstallUnshared: (isInstallCoolingDown(state))":
		"waits on the owner's install ladder",
	"gate clients/dispatch/runners/utils/runner-helpers.ts#resolveManagedToolClient: (!shouldAutoInstallTool(options.toolId))":
		"registry opt-in for auto-install",
	"gate clients/dispatch/runners/utils/runner-helpers.ts#resolveManagedToolClient: (isInstallCoolingDown(state))":
		"waits on the owner's install ladder",
	'gate clients/dispatch/runners/utils/runner-helpers.ts#resolveManagedToolClient: (probed.outcome !== "missing")':
		"only a missing tool is installable",
	"helper clients/dispatch/runners/utils/runner-helpers.ts#isInstallCoolingDown: function isInstallCoolingDown(state: InstallAttemptState): boolean { const delayMs = installRetryDelayMs(state.attempts); return delayMs === 0 || Date.now() < state.failedAtMs + delayMs; }":
		"reads installRetryDelayMs and nothing else",
};

const treeSources = (): Source[] =>
	readWalkedFiles(listSourceFiles(path.join(ROOT, "clients"))).map(
		({ file, source }) => ({ file: relativePosix(ROOT, file), source }),
	);

describe("cooldown and install-retry policy census (#6388)", () => {
	const sources = treeSources();

	it("has no cooldown formula beside the availability policy", () => {
		const audit = auditRegistry({
			sweepName: "cooldown formulas",
			flagged: scanLadders(sources),
			registered: [],
			exemptions: LADDERS,
			scannedCount: sources.length,
			minScanned: 300,
			minFlagged: 10,
			remediation:
				"Call transientRetryDelayMs or installRetryDelayMs in availability-policy.ts. " +
				"Arithmetic that is not a tool cooldown gets a row with its reason.",
		});
		expect(audit.problems).toEqual([]);
	});

	it("has no install gate beside the availability policy", () => {
		const audit = auditRegistry({
			sweepName: "install gates",
			flagged: scanInstallGates(sources),
			registered: [],
			exemptions: INSTALL_GATES,
			scannedCount: sources.length,
			minScanned: 300,
			minFlagged: 5,
			remediation:
				"A failed install waits on installRetryDelayMs (isInstallCoolingDown), " +
				"never on a flag of its own.",
		});
		expect(audit.problems).toEqual([]);
	});

	const FILE = `${RUNNERS}utils/plant.ts`;
	const plant = (source: string, file = FILE): Source[] => [{ file, source }];

	it.each([
		["the deleted ladder", "Math.min(MAX, BASE * 2 ** (attempts - 1));"],
		["a power call", "Math.pow(2, attempts);"],
		["a computed Math member", 'Math["pow"](2, attempts);'],
		["an alias of Math", "const m = Math; m.pow2(attempts);"],
		["a destructured power", "const { pow: raise } = Math;"],
		["a shift", "BASE << attempts;"],
		["repeated doubling", "delayMs *= 2;"],
	])("refuses %s anywhere in clients", (_name, body) => {
		const file = "clients/plant.ts";
		expect(
			scanLadders(plant(`function wait() { ${body} }`, file)),
		).toContainEqual(expect.stringMatching(/^growth clients\/plant\.ts#wait@/));
	});

	it.each([
		["a linear ladder", "return BASE_MS * attempts;", "growth"],
		["a table ladder", "return Date.now() + LADDER[attempts];", "window"],
		["a fixed window", "return Date.now() - failedAt < WAIT_MS;", "window"],
		[
			"a clock read through a binding",
			"const now = Date.now(); const age = now - failedAt; return age < WAIT_MS;",
			"window",
		],
		[
			"an aliased clock",
			"const clock = performance; return clock.now() > until;",
			"window",
		],
		["a Date object", "return new Date().getTime() < until;", "window"],
	])("refuses %s beside the policy", (_name, body, rule) => {
		expect(
			scanLadders(plant(`function wait() { ${body} }`)).some((hit) =>
				hit.startsWith(`${rule} ${FILE}#wait`),
			),
		).toBe(true);
	});

	it("reads a constant product and an elapsed time as clean", () => {
		expect(
			scanLadders(
				plant(
					"const MAX = 15 * 60_000; const took = Date.now() - startedAt; // 2 ** n",
				),
			),
		).toEqual([]);
	});

	it.each([
		[
			"the deleted flag",
			"if (state.suppressed) return null; return ensureTool(id);",
			"gate plant: (state.suppressed)",
		],
		[
			"a flag that short-circuits",
			"return state.blocked || ensureTool(id);",
			"gate plant: state.blocked",
		],
		[
			"a flag in a ternary",
			"return failed ? null : ensureTool(id);",
			"gate plant: failed",
		],
		[
			"an aliased installer",
			"const install = ensureTool; return install(id);",
			"unread plant: install = ensureTool",
		],
		[
			"an installer reached through a namespace",
			"return installer.ensureTool(id);",
			"unread plant: installer.ensureTool",
		],
		[
			"an installer reached by a string key",
			'return installer["ensureTool"](id);',
			'unread plant: installer["ensureTool"]',
		],
		[
			"a renamed import",
			'const { ensureTool: go } = await import("./installer.js"); go(id);',
			"unread plant: ensureTool: go",
		],
	])("refuses %s before an install", (_name, body, expected) => {
		const hits = scanInstallGates(
			plant(`async function plant(id) { ${body} }`),
		).map((hit) => hit.replace(`${FILE}#`, ""));
		expect(hits).toContain(expected);
	});

	it("refuses a flag hidden in a gate helper", () => {
		expect(
			scanInstallGates(
				plant(
					"function held(s) { return s.failed; } function go(s) { if (held(s)) return; ensureTool(1); }",
				),
			),
		).toContain(`helper ${FILE}#held: function held(s) { return s.failed; }`);
	});
});
