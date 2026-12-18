import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { describe, expect, it, vi } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import {
	findWin32Gates,
	getWin32GateFiles,
	getWin32LaneFiles,
	readWalkedFile,
	recordedVanishedPathCount,
	VANISHED_PATH_RECORD_CAP,
	WINDOWS_LANE_ADMISSIONS,
} from "../../scripts/lib/win32-gate-population.mjs";
import {
	assertNonEmptyScan,
	listSourceFiles,
	readWalkedFiles,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const ROOT = resolve(import.meta.dirname, "../..");
const TESTS_ROOT = resolve(ROOT, "tests");
const WORKFLOW_PATH = resolve(ROOT, ".github/workflows/ci.yml");
const LANE_HEADER = "// lane: windows-vitest";

// POSIX-only skips are the mirror of a Windows-only gate: a suite or case that
// needs a POSIX shell, symlink, /tmp or bash fixture and cannot run on win32.
// Shrink-only admissions for maintainer-script tests: every file carrying one
// must say why there. A skip call is admitted only in the known-good platform
// form below or through an explicit reasoned exemption, and every other form
// is refused as unrecognized (#6122).
const POSIX_ONLY_SKIP_ADMISSIONS: Readonly<Record<string, string>> = {
	"tests/scripts/changelog-cli.test.ts":
		"#5357: backfill CLI fixture uses POSIX shell and symlink shapes",
	"tests/scripts/check-ci-job-p90.test.ts":
		"#4691: fake gh is a POSIX shebang script on a colon PATH",
	"tests/scripts/check-pr-body.test.ts":
		"#4827: git shim and POSIX shell fixtures",
	"tests/scripts/guard-bash-hook.test.ts":
		"#6122: POSIX symlink, /tmp, HOME, pkill and bash fixtures; 85 Windows-red cases carry per-test skips",
	"tests/scripts/guard-bash-probe.test.ts":
		"#4071: real hook corpus runs through a POSIX shell",
	"tests/scripts/pre-commit-hook.test.ts":
		"#3451: real POSIX shell hook on the staged set",
	"tests/scripts/pre-push-targeted-tests.test.ts":
		"#5630: real .husky POSIX shell hook",
	"tests/scripts/probe-matrix-write-gate.test.ts":
		"#5348, #5960: POSIX shell probe fixtures and symlinked scratch roots",
	"tests/scripts/prune-agent-worktrees.test.ts":
		"#3694: /proc fixture built from symlinks",
	"tests/scripts/rpc-load-check-spawn.test.ts":
		"#4401: shebang fixture script has no Windows exec shape",
	"tests/scripts/setup-git-hooks.test.ts":
		"#3674: POSIX shell stubs and symlinks",
	"tests/scripts/smoke-tools-genuine-install-failure.test.ts":
		"#2661: POSIX shell shims for installer probes",
	"tests/scripts/smoke-tools-resolution.test.ts":
		"#1513: POSIX sh stubs under bin-dir spellings",
	"tests/scripts/stryker-diff.test.ts":
		"#3856: real Stryker fixtures run on the ubuntu mutation lane",
	"tests/scripts/test-smells-check.test.ts":
		"#5856: symlink fixture on an unreadable diff-named file",
	"tests/scripts/with-memory-watch.test.ts":
		"#3141: mkfifo kernel FIFO fixture is POSIX-only",
};

// Known-good skip forms: exactly `it|test|describe.skipIf(process.platform ===
// "win32")`. The repo has no named platform helper to admit beside it. Every
// other skip/todo/only/skipIf call form, computed member key, and API alias is
// refused unless it is one of the reasoned, shrink-only site exemptions below.
// The detector parses TypeScript once and fails closed on anything it does not
// recognize.
const TRACKED_TEST_API_NAMES = new Set([
	"it",
	"test",
	"describe",
	"suite",
	"bench",
	"vi",
]);
const POSITION_GUARDED_API_NAMES = new Set([
	"it",
	"test",
	"describe",
	"suite",
	"bench",
	"globalThis",
	"global",
]);
const ADMITTED_TEST_API_NAMES = new Set(["it", "test", "describe"]);
const SKIP_CALLEE_NAMES = new Set([
	"skip",
	"skipIf",
	"runIf",
	"only",
	"fails",
	"todo",
]);

// Existing maintainer-script skips outside the known-good platform form, each
// admitted by exact `(file, form)` content identity with its reason.
// Condition-based skips such as `process.platform !== "linux"` and the
// intentionally skipped mutate fixture are reasoned exceptions, not a
// spelling whitelist: a new file or a new form is refused.
const SKIP_FORM_EXEMPTIONS: ReadonlyArray<{
	file: string;
	form: string;
	reason: string;
}> = [
	{
		file: "tests/scripts/astgrep-self-scan.test.ts",
		form: "describe.skip",
		reason:
			"#1718: missing ast-grep CLI switches the self-scan suite to describe.skip while the CLI-installed pin still runs",
	},
	{
		file: "tests/scripts/astgrep-self-scan.test.ts",
		form: "d = cliAvailable ? describe : describe.skip",
		reason:
			"#1718: missing ast-grep CLI switches the self-scan suite to describe.skip while the CLI-installed pin still runs",
	},
	{
		file: "tests/scripts/suite-lock-takeover-race.test.ts",
		form: "acquire[index]",
		reason:
			"#3516: two-taker lock race calls the per-taker helper through a loop-index table",
	},
	{
		file: "tests/scripts/changelog.test.ts",
		form: 'ctx.skip( tags.length === 0, "no v3.* tags in this checkout (CI clones shallow, without tags)", )',
		reason:
			"#2089: visible ctx.skip with a reason when a shallow CI clone has no v3.* tags",
	},
	{
		file: "tests/scripts/check-pr-body-bug-references.test.ts",
		form: 'it.skipIf( !existsSync( "/home/akis/.cache/pi-lens-orchestrator/bin/refs-remainder-check.sh", ), )',
		reason:
			"#4907: orchestrator refs-remainder script exists only on the maintainer host",
	},
	{
		file: "tests/scripts/guard-bash-hook.test.ts",
		form: 'it.skipIf(process.platform !== "linux")',
		reason: "#6122: Linux-only /proc fixture outside the win32-safe cases",
	},
	{
		file: "tests/scripts/guard-bash-hook.test.ts",
		form: 'it.skipIf(typeof process.getuid !== "function")',
		reason: "#6122: getuid-based permission fixture has no Windows equivalent",
	},
	{
		file: "tests/scripts/mutate-not-run.test.ts",
		form: 'it.skip("mutation not-run fixture case one", () => { expect(true).toBe(true); })',
		reason:
			"#6154: intentionally skipped fixture proving mutate.test.ts classifies an unrun file as NOT-RUN",
	},
	{
		file: "tests/scripts/mutate-not-run.test.ts",
		form: 'it.skip("mutation not-run fixture case two", () => { expect(true).toBe(true); })',
		reason:
			"#6154: intentionally skipped fixture proving mutate.test.ts classifies an unrun file as NOT-RUN",
	},
	{
		file: "tests/scripts/nightly-known-red.test.ts",
		form: 'skip("one")',
		reason:
			"#6122: local report fixture helper named skip, not a Vitest skip call",
	},
	{
		file: "tests/scripts/probe-pi-host-tiers.test.ts",
		form: "it.skipIf(installedHost === undefined)",
		reason:
			"#4719: installed host absent when node_modules is not installed in the checkout",
	},
	{
		file: "tests/scripts/probe-pi-host-tiers.test.ts",
		form: "describe.skipIf(installedHost === undefined)",
		reason:
			"#4719: installed host absent when node_modules is not installed in the checkout",
	},
	{
		file: "tests/scripts/process-scan.test.ts",
		form: 'it.skipIf(process.platform !== "linux")',
		reason: "#6122: /proc/self/root process scan fixture is Linux-only",
	},
	{
		file: "tests/scripts/prove-diff.test.ts",
		form: "it.skipIf(process.getuid?.() === 0)",
		reason: "#4005: unreadable-file fixture needs a non-root uid",
	},
	{
		file: "tests/scripts/prune-agent-worktrees.test.ts",
		form: 'it.skipIf(process.platform !== "linux")',
		reason: "#3694: /proc symlink fixture is Linux-only",
	},
	{
		file: "tests/scripts/prune-agent-worktrees.test.ts",
		form: 'it.skipIf(process.platform !== "win32")',
		reason: "#6122: Windows symlink and junction case runs only on win32",
	},
	{
		file: "tests/scripts/rekey-hook-await-exemptions.test.ts",
		form: "it.skipIf(nodeHasTypeScriptSupport())",
		reason:
			"#3363: skips where the Node build ships the optional TypeScript stripping feature",
	},
	{
		file: "tests/scripts/smoke-tools-lsp-budgets.test.ts",
		form: 'it.skipIf( !fs.existsSync( path.join(process.cwd(), "dist/clients/lsp/wait-policy/strategies.js"), ), )',
		reason:
			"#6122: skips when the built dist strategy file is absent, matching the beforeAll guard",
	},
	{
		file: "tests/scripts/stryker-diff.test.ts",
		form: "describe.skipIf(underStryker)",
		reason: "#4005: Stryker-instrumented runtime runs only the mutation lane",
	},
	{
		file: "tests/scripts/test-smells-check.test.ts",
		form: 'it.skipIf(mode === "spawn failure" && process.platform === "win32")',
		reason:
			"#5856: on win32 the spawn-failure probe reports unavailable without POSIX shell errors",
	},
];

type Step = { name?: string; run?: string; shell?: string };

function windowsJobSteps(): Step[] {
	const workflow = yaml.load(readFileSync(WORKFLOW_PATH, "utf8")) as {
		jobs?: Record<string, { steps?: Step[] }>;
	};
	return workflow.jobs?.["unit-tests-windows"]?.steps ?? [];
}

function windowsGatePattern(): RegExp {
	// String contents are blanked by stripSource, so match the quote pair and
	// validate the raw span separately. This keeps comments and strings inert.
	return new RegExp(
		`(?:it|describe)\\.(?:skipIf|runIf)\\(\\s*process\\.platform\\s*(?:!==|===)\\s*["']\\s*["']\\s*\\)`,
		"g",
	);
}

function isWindowsOnlyGate(match: string, rawSpan: string): boolean {
	if (!/["']win32["']/.test(rawSpan)) return false;
	return (
		(match.includes("skipIf") && match.includes("!==")) ||
		(match.includes("runIf") && match.includes("==="))
	);
}

// One walk and read of tests/ for every case in this file. Each tests/-tree
// walk measured 22.8 s under Stryker's dry run (#3104 review F4), so the
// cases below share the walk, the library's lane population and its gates.
let walkedTests: Array<{ file: string; source: string }> | undefined;
let laneFiles: string[] | undefined;
let gateFiles: string[] | undefined;
let gates: Array<{ file: string; line: number }> | undefined;

function walkedTestSources(): Array<{ file: string; source: string }> {
	// readWalkedFiles: a path that vanished between the walk and the read is
	// out of the population, not a finding (#3082).
	walkedTests ??= readWalkedFiles(
		listSourceFiles(TESTS_ROOT, {
			extensions: [".ts"],
			exclude: (file) => file.includes("/fixtures/"),
		}),
	);
	return walkedTests;
}

function libraryLaneFiles(): string[] {
	laneFiles ??= getWin32LaneFiles(ROOT);
	return laneFiles;
}

function libraryGateFiles(): string[] {
	gateFiles ??= getWin32GateFiles(ROOT);
	return gateFiles;
}

function libraryGates(): Array<{ file: string; line: number }> {
	gates ??= findWin32Gates(ROOT);
	return gates;
}

function isSkipMemberName(name: string): boolean {
	return (
		SKIP_CALLEE_NAMES.has(name) ||
		name.startsWith("skip") ||
		name.startsWith("todo")
	);
}

function normalizeForm(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function nodeLine(node: SgNode): number {
	return node.range().start.line + 1;
}

function literalStringValue(
	node: SgNode | null | undefined,
): string | undefined {
	if (!node || String(node.kind()) !== "string") return undefined;
	const text = node.text();
	const quote = text[0];
	if ((quote !== '"' && quote !== "'") || text.at(-1) !== quote)
		return undefined;
	const inner = text.slice(1, -1);
	if (inner.includes("\\") || inner.includes("\n") || inner.includes("\r"))
		return undefined;
	return inner;
}

function isDirectCallee(node: SgNode): boolean {
	const parent = node.parent();
	if (!parent || String(parent.kind()) !== "call_expression") return false;
	const callee = parent.field("function");
	if (!callee) return false;
	const nodeRange = node.range();
	const calleeRange = callee.range();
	return (
		nodeRange.start.index === calleeRange.start.index &&
		nodeRange.end.index === calleeRange.end.index
	);
}

function baseIdentifierName(
	node: SgNode | null | undefined,
): string | undefined {
	if (!node) return undefined;
	const kind = String(node.kind());
	if (kind === "identifier") return node.text();
	if (kind === "parenthesized_expression") {
		const children = node.namedChildren();
		return children.length === 1 ? baseIdentifierName(children[0]) : undefined;
	}
	return undefined;
}

function isProcessPlatformMember(node: SgNode | null | undefined): boolean {
	if (!node || String(node.kind()) !== "member_expression") return false;
	if (
		node.children().some((child) => String(child.kind()) === "optional_chain")
	)
		return false;
	const object = node.field("object");
	const property = node.field("property");
	return (
		!!object &&
		!!property &&
		String(object.kind()) === "identifier" &&
		object.text() === "process" &&
		String(property.kind()) === "property_identifier" &&
		property.text() === "platform"
	);
}

function isWin32PlatformCondition(node: SgNode): boolean {
	if (String(node.kind()) !== "binary_expression") return false;
	if (node.field("operator")?.text() !== "===") return false;
	return (
		isProcessPlatformMember(node.field("left")) &&
		literalStringValue(node.field("right")) === "win32"
	);
}

function sameNode(first: SgNode | null | undefined, second: SgNode): boolean {
	if (!first) return false;
	const a = first.range();
	const b = second.range();
	return a.start.index === b.start.index && a.end.index === b.end.index;
}

function hasOptionalChain(node: SgNode): boolean {
	return node
		.children()
		.some((child) => String(child.kind()) === "optional_chain");
}

function isLiteralComputedKey(node: SgNode | null | undefined): boolean {
	if (!node) return false;
	if (String(node.kind()) === "number") return true;
	return literalStringValue(node) !== undefined;
}

function isCalleeOfCall(node: SgNode): boolean {
	const parent = node.parent();
	return (
		!!parent &&
		String(parent.kind()) === "call_expression" &&
		sameNode(parent.field("function"), node)
	);
}

function isInCalleeChain(node: SgNode): boolean {
	let current = node;
	for (;;) {
		if (isCalleeOfCall(current)) return true;
		const parent = current.parent();
		if (!parent) return false;
		if (
			String(parent.kind()) === "parenthesized_expression" &&
			parent.namedChildren().length === 1 &&
			sameNode(parent.namedChildren()[0], current)
		) {
			current = parent;
			continue;
		}
		if (
			String(parent.kind()) === "member_expression" &&
			sameNode(parent.field("object"), current) &&
			!hasOptionalChain(parent)
		) {
			const property = parent.field("property")?.text();
			if (property === "call" || property === "apply" || property === "bind")
				return true;
		}
		return false;
	}
}

function isAdmittedApiPosition(node: SgNode): boolean {
	const parent = node.parent();
	if (!parent) return false;
	const kind = String(parent.kind());
	if (kind === "call_expression" && sameNode(parent.field("function"), node))
		return true;
	if (kind === "import_specifier") {
		const identifiers = parent
			.children()
			.filter((child) => String(child.kind()) === "identifier");
		return identifiers.length === 1 && sameNode(identifiers[0], node);
	}
	if (
		kind === "member_expression" &&
		sameNode(parent.field("object"), node) &&
		!hasOptionalChain(parent)
	)
		return isInCalleeChain(parent);
	if (
		kind === "subscript_expression" &&
		sameNode(parent.field("object"), node) &&
		!hasOptionalChain(parent) &&
		isLiteralComputedKey(parent.field("index"))
	)
		return isInCalleeChain(parent);
	return false;
}

function positionForm(node: SgNode): string {
	let current = node.parent();
	while (current) {
		const kind = String(current.kind());
		if (
			kind === "variable_declarator" ||
			kind === "assignment_expression" ||
			kind === "public_field_definition" ||
			kind === "return_statement" ||
			kind === "expression_statement" ||
			kind === "pair"
		)
			return normalizeForm(current.text());
		current = current.parent();
	}
	return normalizeForm(node.text());
}

type SkipSite = {
	file: string;
	line: number;
	form: string;
	knownGood: boolean;
};

type ParameterRecord = {
	name: string;
	line: number;
};

function bindingNames(node: SgNode | null | undefined): string[] {
	if (!node) return [];
	const kind = String(node.kind());
	if (kind === "identifier" || kind === "shorthand_property_identifier_pattern")
		return [node.text()];
	if (kind === "assignment_pattern") return bindingNames(node.field("left"));
	if (kind === "rest_pattern") return bindingNames(node.namedChildren()[0]);
	if (kind === "required_parameter" || kind === "optional_parameter") {
		const pattern = node.field("pattern") ?? node.namedChildren()[0];
		return bindingNames(pattern);
	}
	const names: string[] = [];
	for (const child of node.children()) {
		const childKind = String(child.kind());
		if (childKind === "type_annotation" || childKind === "property_identifier")
			continue;
		names.push(...bindingNames(child));
	}
	return names;
}

function localScopesFor(root: SgNode): Map<string, SgNode[]> {
	const scopes = new Map<string, SgNode[]>();
	const addNames = (names: string[], scope: SgNode) => {
		for (const name of names) {
			if (!POSITION_GUARDED_API_NAMES.has(name)) continue;
			const existing = scopes.get(name);
			if (existing) existing.push(scope);
			else scopes.set(name, [scope]);
		}
	};
	const enclosingScope = (node: SgNode): SgNode => {
		let current = node.parent();
		while (current) {
			const kind = String(current.kind());
			if (
				kind === "statement_block" ||
				kind === "program" ||
				kind === "switch_body" ||
				kind === "for_statement" ||
				kind === "for_in_statement"
			)
				return current;
			current = current.parent();
		}
		return root;
	};
	const visit = (node: SgNode) => {
		const kind = String(node.kind());
		if (kind === "variable_declarator")
			addNames(bindingNames(node.field("name")), enclosingScope(node));
		else if (kind === "for_in_statement") {
			const left = node.field("left") ?? node.namedChildren()[0];
			addNames(bindingNames(left), node);
		} else if (kind === "catch_clause") {
			const parameter =
				node.field("parameter") ??
				node
					.namedChildren()
					.find((child) => String(child.kind()) === "identifier");
			if (parameter) addNames(bindingNames(parameter), node);
		} else if (
			kind === "function_declaration" ||
			kind === "class_declaration"
		) {
			const name = node.field("name");
			if (name) addNames([name.text()], enclosingScope(node));
		}
		if (
			kind === "function_declaration" ||
			kind === "function_expression" ||
			kind === "generator_function_declaration" ||
			kind === "generator_function" ||
			kind === "arrow_function" ||
			kind === "method_definition"
		) {
			const parameters = node.field("parameters") ?? node.field("parameter");
			if (parameters)
				addNames(
					String(parameters.kind()) === "formal_parameters"
						? parameters
								.namedChildren()
								.flatMap((parameter) => bindingNames(parameter))
						: bindingNames(parameters),
					node,
				);
		}
		for (const child of node.children()) visit(child);
	};
	visit(root);
	return scopes;
}

function isShadowed(
	node: SgNode,
	name: string,
	localScopes: ReadonlyMap<string, SgNode[]>,
): boolean {
	const scopes = localScopes.get(name);
	if (!scopes) return false;
	const index = node.range().start.index;
	return scopes.some((scope) => {
		const range = scope.range();
		return index >= range.start.index && index < range.end.index;
	});
}

function staticStringValue(
	node: SgNode | null | undefined,
): string | undefined {
	const literal = literalStringValue(node);
	if (literal !== undefined) return literal;
	if (!node || String(node.kind()) !== "template_string") return undefined;
	const text = node.text();
	if (!text.startsWith("`") || !text.endsWith("`")) return undefined;
	const inner = text.slice(1, -1);
	if (
		inner.includes("$") ||
		inner.includes("\\") ||
		inner.includes("\n") ||
		inner.includes("\r")
	)
		return undefined;
	return inner;
}

function isVitestModuleCall(node: SgNode | null | undefined): boolean {
	if (!node || String(node.kind()) !== "call_expression") return false;
	const callee = node.field("function");
	if (!callee) return false;
	const calleeKind = String(callee.kind());
	if (
		calleeKind !== "import" &&
		!(calleeKind === "identifier" && callee.text() === "require")
	)
		return false;
	const argument = node.field("arguments")?.namedChildren()[0];
	return staticStringValue(argument) === "vitest";
}

function isGlobalObject(node: SgNode | null | undefined): boolean {
	if (!node) return false;
	const kind = String(node.kind());
	if (kind === "identifier") {
		const text = node.text();
		return text === "globalThis" || text === "global";
	}
	if (kind === "parenthesized_expression")
		return isGlobalObject(node.namedChildren()[0]);
	return false;
}

function isKnownGoodPlatformSkipCall(
	call: SgNode,
	localScopes: ReadonlyMap<string, SgNode[]>,
): boolean {
	const callee = call.field("function");
	const argumentsNode = call.field("arguments");
	if (!callee || !argumentsNode) return false;
	const calleeKind = String(callee.kind());
	let object: SgNode | null | undefined;
	let member: string | undefined;
	if (calleeKind === "member_expression") {
		if (
			callee
				.children()
				.some((child) => String(child.kind()) === "optional_chain")
		)
			return false;
		object = callee.field("object");
		member = callee.field("property")?.text();
	} else if (calleeKind === "subscript_expression") {
		if (
			callee
				.children()
				.some((child) => String(child.kind()) === "optional_chain")
		)
			return false;
		object = callee.field("object");
		member = literalStringValue(callee.field("index"));
	} else {
		return false;
	}
	if (!object || String(object.kind()) !== "identifier") return false;
	const base = object.text();
	if (!ADMITTED_TEST_API_NAMES.has(base)) return false;
	if (member !== "skipIf") return false;
	if (isShadowed(object, base, localScopes)) return false;
	const passed = argumentsNode.namedChildren();
	if (passed.length !== 1) return false;
	const condition = passed[0];
	return !!condition && isWin32PlatformCondition(condition);
}

function analyzeSkipSites(file: string, raw: string): SkipSite[] {
	const root = parse(Lang.TypeScript, raw).root();
	const localScopes = localScopesFor(root);
	const calls: SgNode[] = [];
	const memberExpressions: SgNode[] = [];
	const subscriptExpressions: SgNode[] = [];
	const moduleImportRecords: Array<{ form: string; line: number }> = [];
	const extraSites: Array<{ line: number; form: string }> = [];
	const positionSites: Array<{ line: number; form: string }> = [];
	const parameters: ParameterRecord[] = [];
	const recordParameter = (nameNode: SgNode) => {
		const name = nameNode.text();
		if (TRACKED_TEST_API_NAMES.has(name))
			parameters.push({ name, line: nodeLine(nameNode) });
	};

	const visit = (node: SgNode) => {
		const kind = String(node.kind());
		if (kind === "call_expression") calls.push(node);
		if (kind === "member_expression" && !isDirectCallee(node))
			memberExpressions.push(node);
		if (kind === "subscript_expression") subscriptExpressions.push(node);
		const parentKind = String(node.parent()?.kind() ?? "");
		if (
			(kind === "identifier" || kind === "shorthand_property_identifier") &&
			parentKind !== "import_specifier" &&
			parentKind !== "export_specifier"
		) {
			const name = node.text();
			if (
				POSITION_GUARDED_API_NAMES.has(name) &&
				!isShadowed(node, name, localScopes) &&
				!isAdmittedApiPosition(node)
			)
				positionSites.push({
					line: nodeLine(node),
					form: positionForm(node),
				});
		}
		if (
			kind === "property_identifier" &&
			parentKind === "pair_pattern" &&
			(TRACKED_TEST_API_NAMES.has(node.text()) || isSkipMemberName(node.text()))
		)
			positionSites.push({ line: nodeLine(node), form: positionForm(node) });
		if (kind === "call_expression" && isVitestModuleCall(node)) {
			extraSites.push({
				line: nodeLine(node),
				form: normalizeForm(node.text()),
			});
		}
		if (kind === "member_expression") {
			const object = node.field("object");
			const property = node.field("property")?.text() ?? "";
			if (
				isGlobalObject(object) &&
				(TRACKED_TEST_API_NAMES.has(property) || isSkipMemberName(property))
			)
				extraSites.push({
					line: nodeLine(node),
					form: normalizeForm(node.text()),
				});
		}
		if (kind === "import_statement") {
			const source = node
				.namedChildren()
				.find((child) => String(child.kind()) === "string");
			if (staticStringValue(source) === "vitest") {
				const clause = node
					.namedChildren()
					.find((child) => String(child.kind()) === "import_clause");
				const namespace = clause
					?.namedChildren()
					.find((child) => String(child.kind()) === "namespace_import");
				const defaultIdentifier = clause
					?.namedChildren()
					.find((child) => String(child.kind()) === "identifier");
				if (namespace || defaultIdentifier)
					moduleImportRecords.push({
						form: normalizeForm(node.text()),
						line: nodeLine(node),
					});
			}
		}
		if (kind === "import_specifier") {
			const identifiers = node
				.children()
				.filter((child) => String(child.kind()) === "identifier");
			const imported = identifiers[0]?.text() ?? "";
			if (
				identifiers.length >= 2
					? TRACKED_TEST_API_NAMES.has(imported) || isSkipMemberName(imported)
					: identifiers.length === 1 && isSkipMemberName(imported)
			)
				positionSites.push({
					line: nodeLine(node),
					form: normalizeForm(node.text()),
				});
		}
		if (kind === "export_specifier") {
			const identifiers = node
				.children()
				.filter((child) => String(child.kind()) === "identifier");
			const exported = identifiers[0]?.text() ?? "";
			if (TRACKED_TEST_API_NAMES.has(exported) || isSkipMemberName(exported))
				positionSites.push({
					line: nodeLine(node),
					form: normalizeForm(node.text()),
				});
		}
		if (kind === "formal_parameters") {
			for (const child of node.namedChildren()) {
				const collectParameters = (parameter: SgNode) => {
					const parameterKind = String(parameter.kind());
					if (parameterKind === "identifier") {
						recordParameter(parameter);
						return;
					}
					for (const nested of parameter.children()) {
						if (String(nested.kind()) === "type_annotation") continue;
						collectParameters(nested);
					}
				};
				collectParameters(child);
			}
		}
		if (
			kind === "arrow_function" ||
			kind === "function_expression" ||
			kind === "function_declaration" ||
			kind === "method_definition"
		) {
			const single = node.field("parameter");
			if (single && String(single.kind()) === "identifier")
				recordParameter(single);
		}
		for (const child of node.children()) visit(child);
	};
	visit(root);

	const sites: SkipSite[] = [];
	const addSite = (line: number, form: string, knownGood = false) => {
		sites.push({ file, line, form, knownGood });
	};
	for (const record of positionSites) addSite(record.line, record.form);
	for (const record of moduleImportRecords) addSite(record.line, record.form);
	for (const record of extraSites) addSite(record.line, record.form);
	for (const parameter of parameters) {
		if (
			parameter.name === "it" ||
			parameter.name === "describe" ||
			parameter.name === "vi"
		)
			addSite(parameter.line, parameter.name);
	}

	for (const node of memberExpressions) {
		const object = node.field("object");
		const base = baseIdentifierName(object);
		const property = node.field("property")?.text() ?? "";
		const trackedBase = !!base && TRACKED_TEST_API_NAMES.has(base);
		if (
			(trackedBase && isSkipMemberName(property)) ||
			SKIP_CALLEE_NAMES.has(property)
		)
			addSite(nodeLine(node), normalizeForm(node.text()));
	}
	for (const node of subscriptExpressions) {
		const object = node.field("object");
		const base = baseIdentifierName(object);
		const trackedBase = !!base && TRACKED_TEST_API_NAMES.has(base);
		const key = literalStringValue(node.field("index"));
		const unresolvedKey = !isLiteralComputedKey(node.field("index"));
		if (
			isGlobalObject(object) &&
			(unresolvedKey ||
				(key !== undefined &&
					(TRACKED_TEST_API_NAMES.has(key) || isSkipMemberName(key))))
		) {
			addSite(nodeLine(node), normalizeForm(node.text()));
		} else if (unresolvedKey && (isInCalleeChain(node) || trackedBase)) {
			addSite(nodeLine(node), normalizeForm(node.text()));
		} else if (
			key !== undefined &&
			isSkipMemberName(key) &&
			!isDirectCallee(node)
		) {
			addSite(nodeLine(node), normalizeForm(node.text()));
		}
	}
	for (const call of calls) {
		const callee = call.field("function");
		if (!callee) continue;
		if (isKnownGoodPlatformSkipCall(call, localScopes)) {
			addSite(nodeLine(call), normalizeForm(call.text()), true);
			continue;
		}
		const calleeKind = String(callee.kind());
		if (calleeKind === "member_expression") {
			const property = callee.field("property")?.text() ?? "";
			if (isSkipMemberName(property))
				addSite(nodeLine(call), normalizeForm(call.text()));
		} else if (calleeKind === "subscript_expression") {
			const key = literalStringValue(callee.field("index"));
			if (key !== undefined && isSkipMemberName(key))
				addSite(nodeLine(call), normalizeForm(call.text()));
		} else if (calleeKind === "identifier") {
			if (SKIP_CALLEE_NAMES.has(callee.text()))
				addSite(nodeLine(call), normalizeForm(call.text()));
		}
	}

	const seen = new Set<string>();
	return sites
		.filter((site) => {
			const key = `${site.line}\0${site.form}\0${site.knownGood}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.sort(
			(first, second) =>
				first.line - second.line || first.form.localeCompare(second.form),
		);
}

function skipSitesInSource(file: string, raw: string): SkipSite[] {
	return analyzeSkipSites(file, raw);
}

let maintainerScriptAnalyses:
	| Array<{ file: string; sites: SkipSite[] }>
	| undefined;

function analyzedMaintainerScripts(): Array<{
	file: string;
	sites: SkipSite[];
}> {
	maintainerScriptAnalyses ??= walkedTestSources()
		.map(({ file: absolute, source }) => ({
			file: relativePosix(ROOT, absolute),
			source,
		}))
		.filter(({ file }) => file.startsWith("tests/scripts/"))
		.map(({ file, source }) => ({
			file,
			sites: analyzeSkipSites(file, source),
		}));
	return maintainerScriptAnalyses;
}

function posixOnlyGateFilesFromAnalyses(
	analyses: ReadonlyArray<{ file: string; sites: SkipSite[] }>,
): string[] {
	const found = new Set<string>();
	for (const { file, sites } of analyses) {
		for (const site of sites) {
			if (!site.knownGood) continue;
			found.add(file);
		}
	}
	return [...found].sort();
}

function posixOnlyGateFilesInSources(
	sources: ReadonlyArray<{ file: string; source: string }>,
): string[] {
	return posixOnlyGateFilesFromAnalyses(
		sources.map(({ file, source }) => ({
			file,
			sites: analyzeSkipSites(file, source),
		})),
	);
}

function posixOnlySkipGateFiles(): string[] {
	return posixOnlyGateFilesFromAnalyses(analyzedMaintainerScripts());
}

function unrecognizedSkipSitesFromAnalyses(
	analyses: ReadonlyArray<{ file: string; sites: SkipSite[] }>,
): string[] {
	const found: string[] = [];
	for (const { sites } of analyses) {
		for (const site of sites) {
			if (site.knownGood) continue;
			const admitted = SKIP_FORM_EXEMPTIONS.some(
				(row) => row.file === site.file && row.form === site.form,
			);
			if (!admitted) found.push(`${site.file}:${site.line}: ${site.form}`);
		}
	}
	return found;
}

function unrecognizedSkipSitesInSources(
	sources: ReadonlyArray<{ file: string; source: string }>,
): string[] {
	return unrecognizedSkipSitesFromAnalyses(
		sources.map(({ file, source }) => ({
			file,
			sites: analyzeSkipSites(file, source),
		})),
	);
}

function unrecognizedSkipSites(): string[] {
	return unrecognizedSkipSitesFromAnalyses(analyzedMaintainerScripts());
}

function staleSkipFormExemptionsFromAnalyses(
	analyses: ReadonlyArray<{ file: string; sites: SkipSite[] }>,
): string[] {
	const present = new Set<string>();
	for (const { sites } of analyses)
		for (const site of sites) present.add(`${site.file}\0${site.form}`);
	return SKIP_FORM_EXEMPTIONS.filter(
		(row) => !present.has(`${row.file}\0${row.form}`),
	).map((row) => `${row.file}: ${row.form}`);
}

function staleSkipFormExemptionsInSources(
	sources: ReadonlyArray<{ file: string; source: string }>,
): string[] {
	return staleSkipFormExemptionsFromAnalyses(
		sources.map(({ file, source }) => ({
			file,
			sites: analyzeSkipSites(file, source),
		})),
	);
}

function staleSkipFormExemptions(): string[] {
	return staleSkipFormExemptionsFromAnalyses(analyzedMaintainerScripts());
}

function detectedWin32GateFiles(): string[] {
	const detected = new Set<string>();
	for (const { file: absolute, source: raw } of walkedTestSources()) {
		const stripped = stripSource(raw);
		for (const match of stripped.matchAll(windowsGatePattern())) {
			const offset = match.index ?? 0;
			if (
				isWindowsOnlyGate(match[0], raw.slice(offset, offset + match[0].length))
			)
				detected.add(relativePosix(ROOT, absolute));
		}
	}
	return [...detected].sort();
}

describe("win32 gate lane governance (#2536)", () => {
	it(
		"admits every POSIX-only skip gate in maintainer-script tests with a reason",
		() => {
			const found = posixOnlySkipGateFiles();
			assertNonEmptyScan(
				"posix-only skip gate scan",
				found.length + Object.keys(POSIX_ONLY_SKIP_ADMISSIONS).length,
				1,
			);
			expect(found).toEqual(Object.keys(POSIX_ONLY_SKIP_ADMISSIONS).sort());
			for (const [file, reason] of Object.entries(POSIX_ONLY_SKIP_ADMISSIONS)) {
				expect(reason.length, file).toBeGreaterThan(20);
				expect(reason, file).toMatch(/#\d+/);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses every skip form except the known-good platform skip in maintainer-script tests",
		() => {
			expect(unrecognizedSkipSites()).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"admits every non-platform skip exemption with a reason and drops stale rows",
		() => {
			for (const row of SKIP_FORM_EXEMPTIONS) {
				expect(row.reason.length, row.file).toBeGreaterThan(20);
				expect(row.reason, row.file).toMatch(/#\d+/);
			}
			expect(staleSkipFormExemptions()).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"admits the known-good win32 platform skip form and records its file in the census",
		() => {
			for (const body of [
				'it.skipIf(process.platform === "win32")("case", () => {});',
				'describe.skipIf(process.platform === "win32")("suite", () => {});',
				'test.skipIf(process.platform === "win32")("case", () => {});',
				'it.skipIf(process.platform === "win32").each([1])("case", () => {});',
				'it["skipIf"](process.platform === "win32")("case", () => {});',
				'it\n  .skipIf(process.platform === "win32")("case", () => {});',
			]) {
				const sites = skipSitesInSource("tests/scripts/zz-probe.test.ts", body);
				expect(sites, body).toHaveLength(1);
				expect(sites[0]?.knownGood, body).toBe(true);
				expect(
					posixOnlyGateFilesInSources([
						{ file: "tests/scripts/zz-probe.test.ts", source: body },
					]),
					body,
				).toEqual(["tests/scripts/zz-probe.test.ts"]);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"ignores skip spellings inside comments and strings",
		() => {
			const body = [
				'// it.skipIf(true)("comment", () => {});',
				'/* describe.skip("block", () => {}); const t = it; t.skip("x", () => {}); */',
				'const inString = "it.skip(true); it[\\"skip\\"](true); test.todo(\\"x\\");";',
				"const inTemplate = `skipIf(true) it[\"skip\"](true) test.todo('x')`;",
			].join("\n");
			expect(skipSitesInSource("tests/scripts/zz-probe.test.ts", body)).toEqual(
				[],
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	const refusedInProbe = (body: string) =>
		skipSitesInSource("tests/scripts/zz-probe.test.ts", body)
			.filter((site) => !site.knownGood)
			.map((site) => site.form);

	it(
		"refuses skipIf(true) in a maintainer-script probe",
		() => {
			expect(refusedInProbe('it.skipIf(true)("case", () => {});')).toContain(
				"it.skipIf(true)",
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses skipIf(1) in a maintainer-script probe",
		() => {
			expect(refusedInProbe('it.skipIf(1)("case", () => {});')).toContain(
				"it.skipIf(1)",
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses skipIf(!0) in a maintainer-script probe",
		() => {
			expect(refusedInProbe('it.skipIf(!0)("case", () => {});')).toContain(
				"it.skipIf(!0)",
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses a const alias condition in a maintainer-script probe",
		() => {
			expect(
				refusedInProbe(
					'const always = true;\nit.skipIf(always)("case", () => {});',
				),
			).toContain("it.skipIf(always)");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses an alias condition named win in a maintainer-script probe",
		() => {
			expect(
				refusedInProbe('const win = true;\nit.skipIf(win)("case", () => {});'),
			).toContain("it.skipIf(win)");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses an aliased skipIf callee in a maintainer-script probe",
		() => {
			const refused = refusedInProbe(
				'const skipIf = it.skipIf;\nskipIf(true)("case", () => {});',
			);
			expect(refused).toContain("it.skipIf");
			expect(refused).toContain("skipIf(true)");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses describe.skip in a maintainer-script probe",
		() => {
			expect(refusedInProbe('describe.skip("suite", () => {});')).toContain(
				'describe.skip("suite", () => {})',
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses it.skip in a maintainer-script probe",
		() => {
			expect(refusedInProbe('it.skip("case", () => {});')).toContain(
				'it.skip("case", () => {})',
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses a helper wrapper around it.skip in a maintainer-script probe",
		() => {
			expect(
				refusedInProbe(
					'const skipCase = (name, fn) => it.skip(name, fn);\nskipCase("case", () => {});',
				),
			).toContain("it.skip(name, fn)");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses an unexempted skip form in a new file even when exemptions exist",
		() => {
			expect(
				unrecognizedSkipSitesInSources([
					{
						file: "tests/scripts/zz-probe.test.ts",
						source: 'it.skipIf(1)("case", () => {});',
					},
				]),
			).toEqual(["tests/scripts/zz-probe.test.ts:1: it.skipIf(1)"]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses every todo, only, runIf, fails, and skip variant call form",
		() => {
			const cases: Array<[string, string]> = [
				['it.todo("case");', 'it.todo("case")'],
				['test.todo("case");', 'test.todo("case")'],
				['it.only("case", () => {});', 'it.only("case", () => {})'],
				['test.fails("case", () => {});', 'test.fails("case", () => {})'],
				['it.runIf(true)("case", () => {});', "it.runIf(true)"],
				['it.skip("case", () => {});', 'it.skip("case", () => {})'],
				[
					'describe.skip("suite", () => {});',
					'describe.skip("suite", () => {})',
				],
				['it["skip"]("case", () => {});', 'it["skip"]("case", () => {})'],
				['it["skipIf"](true)("case", () => {});', 'it["skipIf"](true)'],
				['it.skipLater("case", () => {});', 'it.skipLater("case", () => {})'],
				['it?.skipIf(true)("case", () => {});', "it?.skipIf(true)"],
				[
					'it.skipIf(process.platform == "win32")("case", () => {});',
					'it.skipIf(process.platform == "win32")',
				],
				[
					'it.skipIf("win32" === process.platform)("case", () => {});',
					'it.skipIf("win32" === process.platform)',
				],
				[
					'it.skipIf(process.platform === "win32" || false)("case", () => {});',
					'it.skipIf(process.platform === "win32" || false)',
				],
				['it.skipIf(!false)("case", () => {});', "it.skipIf(!false)"],
			];
			for (const [body, expected] of cases) {
				expect(refusedInProbe(body), body).toContain(expected);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses a computed element access on the test API and its aliases",
		() => {
			const cases: Array<[string, string]> = [
				['it[key](true)("case", () => {});', "it[key]"],
				['test["skip" + "If"](true)("case", () => {});', 'test["skip" + "If"]'],
				['it[`skipIf`](true)("case", () => {});', "it[`skipIf`]"],
				["vi[key](true);", "vi[key]"],
				['const t = it;\nt[key](true)("case", () => {});', "t[key]"],
			];
			for (const [body, expected] of cases) {
				expect(refusedInProbe(body), body).toContain(expected);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses aliases of the test API and of skip or todo members",
		() => {
			const cases: Array<[string, string[]]> = [
				[
					'const t = it;\nt.skip("case", () => {});',
					["t = it", 't.skip("case", () => {})'],
				],
				[
					'const u = it;\nconst t = u;\nt.skip("case", () => {});',
					["u = it", 't.skip("case", () => {})'],
				],
				[
					'const skipIf = it.skipIf;\nskipIf(true)("case", () => {});',
					["it.skipIf", "skipIf(true)"],
				],
				[
					'const { skipIf } = it;\nskipIf(true)("case", () => {});',
					["{ skipIf } = it", "skipIf(true)"],
				],
				[
					'const { skipIf: s } = it;\ns(true)("case", () => {});',
					["{ skipIf: s } = it"],
				],
				["const todos = it.todo;", ["it.todo"]],
				['export { it as testApi } from "vitest";', ["it as testApi"]],
				['export { it } from "vitest";', ["it"]],
				["function wrap(it) { return it; }", ["it"]],
				[
					'const wrap = (it) => it.skipIf(true)("case", () => {});',
					["it", "it.skipIf(true)"],
				],
				[
					'import { it as t } from "vitest";\nt.skip("case", () => {});',
					["it as t"],
				],
			];
			for (const [body, expected] of cases) {
				const refused = refusedInProbe(body);
				for (const form of expected) expect(refused, body).toContain(form);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"records a new known-good skip file in the discovery census so admission refuses it",
		() => {
			for (const body of [
				'test.skipIf(process.platform === "win32")("case", () => {});',
				'it\n  .skipIf(process.platform === "win32")("case", () => {});',
				'it["skipIf"](process.platform === "win32")("case", () => {});',
			]) {
				const file = "tests/scripts/zz-probe.test.ts";
				expect(
					posixOnlyGateFilesInSources([{ file, source: body }]),
					body,
				).toEqual([file]);
				expect(Object.hasOwn(POSIX_ONLY_SKIP_ADMISSIONS, file), body).toBe(
					false,
				);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses aliases of the test API bound through wrappers and module objects",
		() => {
			const cases: Array<[string, string]> = [
				[
					'const t = (it);\nconst key = "skipIf";\nt[key](true)("case", () => {});',
					"t = (it)",
				],
				[
					'const t = (await import("vitest")).it;\nconst key = "skipIf";\nt[key](true)("case", () => {});',
					'import("vitest")',
				],
				[
					'const { it: t } = await import("vitest");\nconst key = "skipIf";\nt[key](true)("case", () => {});',
					'{ it: t } = await import("vitest")',
				],
				[
					'const t = globalThis.it;\nconst key = "skipIf";\nt[key](true)("case", () => {});',
					"globalThis.it",
				],
				['const t = (0, it);\nt.skip("case", () => {});', "t = (0, it)"],
				[
					'const t = it as unknown;\nt.skip("case", () => {});',
					"t = it as unknown",
				],
				['const t = it!;\nt.skip("case", () => {});', "t = it!"],
				['const t = it?.skip;\nt.skip("case", () => {});', "it?.skip"],
				[
					'const g = globalThis;\ng.it.skip("case", () => {});',
					"g = globalThis",
				],
				[
					'const t = cond ? it : test;\nt.skip("case", () => {});',
					"t = cond ? it : test",
				],
				['let t;\nt = (it);\nt.skip("case", () => {});', "t = (it)"],
				[
					'import * as v from "vitest";\nv.it.skip("case", () => {});',
					'import * as v from "vitest";',
				],
			];
			for (const [body, expected] of cases) {
				expect(refusedInProbe(body), body).toContain(expected);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses a non-literal computed member call on any receiver",
		() => {
			const cases: Array<[string, string]> = [
				[
					'const records = [1];\nconst key = "at";\nrecords[key](0);',
					"records[key]",
				],
				["const table = { run: () => {} };\ntable[key]();", "table[key]"],
				["const inline = [(s) => {}];\ninline[slot](true);", "inline[slot]"],
				[
					'import { it } from "vitest";\nconst key = "skipIf";\n(await import("vitest")).it[key](true)("case", () => {});',
					'(await import("vitest")).it[key]',
				],
			];
			for (const [body, expected] of cases) {
				expect(refusedInProbe(body), body).toContain(expected);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses every F10 alias origin and non-literal wrapper callee",
		() => {
			const cases: Array<[string, string[]]> = [
				[
					'const x = Object.assign({}, { it }).it;\nconst key = "skipIf";\n(x[key])(true)("case", () => {});',
					["x = Object.assign({}, { it }).it", "x[key]"],
				],
				[
					'const get = () => it;\nconst x = get();\nconst key = "skipIf";\n(x[key])(true)("case", () => {});',
					["get = () => it", "x[key]"],
				],
				[
					'class C { x = it; }\nconst key = "skipIf";\nconst x = new C().x;\n(x[key])(true)("case", () => {});',
					["x = it", "x[key]"],
				],
				[
					'import { testApi as api } from "../support/zz-helper-r5.js";\nconst key = "skipIf";\n(api[key])(true)("case", () => {});',
					["api[key]"],
				],
				[
					'const x = { a: it }.a;\nconst key = "skipIf";\n(x[key])(true)("case", () => {});',
					["a: it", "x[key]"],
				],
				[
					'const [x] = [it];\nconst key = "skipIf";\n(x[key])(true)("case", () => {});',
					["[x] = [it]", "x[key]"],
				],
				[
					'const x = Object.assign({}, { it }).it;\nconst key = "skipIf";\nx[key].call(x, true)("case", () => {});',
					["x[key]"],
				],
				[
					'const records = [1];\nconst key = "at";\n(records[key])(0);',
					["records[key]"],
				],
				[
					'const x = [it][0];\nconst key = "skipIf";\nx[key](true)"case";',
					["x = [it][0]", "x[key]"],
				],
			];
			for (const [body, expected] of cases) {
				const refused = refusedInProbe(body);
				for (const form of expected) expect(refused, body).toContain(form);
			}
			for (const body of [
				'const key = "skipIf";\nReflect.get(it, key);',
				'const key = "skipIf";\nconst { [key]: f } = Object.assign({}, { it }).it;',
			]) {
				expect(refusedInProbe(body).length, body).toBeGreaterThan(0);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses globalThis and global test member reads",
		() => {
			const cases: Array<[string, string]> = [
				["globalThis.it;", "globalThis.it"],
				["global.test;", "global.test"],
				['globalThis["describe"];', 'globalThis["describe"]'],
			];
			for (const [body, expected] of cases) {
				expect(refusedInProbe(body), body).toContain(expected);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses dynamic import and require of vitest in a scoped file",
		() => {
			const cases: Array<[string, string]> = [
				['import("vitest");', 'import("vitest")'],
				['require("vitest");', 'require("vitest")'],
				["import(`vitest`);", "import(`vitest`)"],
			];
			for (const [body, expected] of cases) {
				expect(refusedInProbe(body), body).toContain(expected);
			}
			expect(refusedInProbe('import("./helper.js");')).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"drops a stale skip-form exemption row when its site leaves the source",
		() => {
			const stale = staleSkipFormExemptionsInSources([]);
			expect(stale).toHaveLength(SKIP_FORM_EXEMPTIONS.length);
			expect(stale).toContain(
				'tests/scripts/mutate-not-run.test.ts: it.skip("mutation not-run fixture case one", () => { expect(true).toBe(true); })',
			);
			const kept = staleSkipFormExemptionsInSources([
				{
					file: "tests/scripts/astgrep-self-scan.test.ts",
					source: "const d = cond ? describe : describe.skip;",
				},
			]);
			expect(kept).not.toContain(
				"tests/scripts/astgrep-self-scan.test.ts: describe.skip",
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"names the lane for every Windows-only declarative gate",
		() => {
			const missing: string[] = [];
			let gateCount = 0;

			for (const { file: absolute, source: raw } of walkedTestSources()) {
				const stripped = stripSource(raw);
				for (const match of stripped.matchAll(windowsGatePattern())) {
					const offset = match.index ?? 0;
					if (
						!isWindowsOnlyGate(
							match[0],
							raw.slice(offset, offset + match[0].length),
						)
					)
						continue;
					gateCount++;
					const line = raw.slice(0, offset).split("\n").length;
					const previousLine = raw.split("\n")[line - 2] ?? "";
					if (!previousLine.trim().startsWith(LANE_HEADER)) {
						missing.push(`${relativePosix(ROOT, absolute)}:${line}`);
					}
				}
			}

			assertNonEmptyScan("win32 gate detection", gateCount, 1);
			expect(
				missing,
				"every Windows-only gate must name windows-vitest",
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"keeps the workflow population and execution filter wired",
		() => {
			const steps = windowsJobSteps();
			const runner = steps.find(
				(step) => step.name === "Run Windows Vitest subset",
			);
			const runnerRun = runner?.run ?? "";

			// Recurrence: #2536's gates can be documented yet omitted from the only
			// Windows job, leaving the platform-specific assertions unexecuted. The
			// enumeration step's command is pinned by windows-vitest-workflow.test.ts.
			const detectedFiles = detectedWin32GateFiles();
			const population = libraryLaneFiles();
			expect(population).toContain(
				"tests/clients/dispatch/runners/go-vet.test.ts",
			);
			// #5182: keep the platform cases and implicit Windows regressions, not every config sweep.
			expect(population).toEqual(
				expect.arrayContaining([
					"tests/config/ambient-python-env-scrub.test.ts",
					"tests/config/allow-scripts-ci-gate.test.ts",
					"tests/config/tmp-fixture-hygiene.test.ts",
					"tests/clients/tool-cwd.test.ts",
				]),
			);
			expect(population).not.toContain(
				"tests/config/escape-regexp-fold-sweep.test.ts",
			);
			expect(libraryGates().length).toBeGreaterThan(0);
			expect(libraryGateFiles()).toEqual(expect.arrayContaining(detectedFiles));
			expect(population).toEqual(expect.arrayContaining(detectedFiles));
			expect(runnerRun).toContain('vitest run "${FILES[@]}"');
			expect(runner?.shell).toBe("bash");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// #3278 made this the SECOND admission: two tests/-tree walks blew vitest's
	// 5 s default under Stryker. Same 60 s budget and the same
	// reason as the sibling: walk time, not wall-clock waiting.
	it("keeps every explicit Windows admission live and reasoned (#3277)", () => {
		const population = libraryLaneFiles();
		for (const admission of WINDOWS_LANE_ADMISSIONS) {
			const source = readFileSync(resolve(ROOT, admission.file), "utf8");
			expect(source).toContain(LANE_HEADER);
			expect(admission.reason).toMatch(/#\d+/);
			expect(population).toContain(admission.file);
		}
	}, 60_000);

	// #3104 review F6: this module walks the tests/ tree and reads what the walk
	// returned, so it carries the #3082 tolerant read. It cannot import
	// tests/support/sweep-kit.ts (scripts/ must not depend on tests/), so the
	// behaviour parity — including once per DISTINCT path, not once per
	// occurrence — is pinned here instead of assumed.
	it("tolerates a vanished walked file and warns once per distinct path (#3082)", () => {
		const gone = resolve(ROOT, "tests/definitely-not-a-real-file-3082.ts");
		// The record goes through a raw stderr write, not console.warn (#3107):
		// Vitest's default reporter swallows a worker's console.warn on a
		// passing run, so the record would never reach CI's job log otherwise.
		const write = vi
			.spyOn(process.stderr, "write")
			.mockImplementation(() => true);
		try {
			expect(readWalkedFile(gone)).toBeUndefined();
			expect(readWalkedFile(gone)).toBeUndefined();
			expect(write).toHaveBeenCalledTimes(1);
			expect(write.mock.calls[0]?.[0]).toMatch(/vanished between the walk/);
		} finally {
			write.mockRestore();
		}
		// A directory is EISDIR, not a vanished file: a real failure must not be
		// laundered into "this file left the population".
		expect(() => readWalkedFile(resolve(ROOT, "tests"))).toThrow();
	});

	// #3107: the parity comment above readWalkedFile in
	// win32-gate-population.mjs claims the bound is identical to the
	// TypeScript seam's oldest-first BoundedSet eviction. Pin that claim here
	// too, the same way the TypeScript seam's own
	// "bounds the vanished-path record" test pins it — a hand-rolled
	// clear()-on-overflow Set (the pre-fix shape) passes every other test in
	// this file but caps below VANISHED_PATH_RECORD_CAP after clearing, so
	// this is the one assertion that would catch that regression.
	it("bounds the vanished-path record at VANISHED_PATH_RECORD_CAP (#3107)", () => {
		const before = recordedVanishedPathCount();
		const write = vi
			.spyOn(process.stderr, "write")
			.mockImplementation(() => true);
		try {
			for (let index = 0; index < VANISHED_PATH_RECORD_CAP + 50; index++)
				readWalkedFile(resolve(ROOT, `tests/absent-3107-${index}.ts`));
		} finally {
			write.mockRestore();
		}
		expect(before).toBeLessThanOrEqual(VANISHED_PATH_RECORD_CAP);
		expect(recordedVanishedPathCount()).toBe(VANISHED_PATH_RECORD_CAP);
	});
});
