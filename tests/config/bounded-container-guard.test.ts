/** Registered-or-fail guard for long-lived container growth (#2981). */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseNodes, parseRoot, walkAst } from "../support/ast-census.js";
import {
	auditRegistry,
	listSourceFiles,
	stableOccurrenceKey,
} from "../support/sweep-kit.js";
import {
	scanSessionStateCandidates,
	shippedContainerSourceRoots,
} from "../support/session-state-scan.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const BUILTINS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);
const BOUNDED_HELPERS = new Set([
	"BoundedFifoMap",
	"BoundedLruCache",
	"BoundedSet",
	"PathKeyedMap",
]);
// Content-keyed, so an exemption must be re-confirmed after an edit.
const FINITE_REASONS: Readonly<Record<string, string>> = {
	// #6430: weak claims retain no objects and have no independent capacity.
	// C2.1 and C3.1 exercise replacement/eviction while 50 pairs are held.
	"clients/lsp/pending-aux-coverage.ts#pending:ebf09bc0":
		"weak membership over pending objects and each live settle call's at-most-50 object snapshot; no strong references, removed in the owner's finally and replaced at session reset; it cannot retain evicted or replaced entries",
	// #6645 r4/r9: weak membership keyed by pending pair objects a drain or
	// settle claim holds; one record per pair carries served and give-up
	// status, dies with its pair, and is replaced at session reset, so it
	// cannot retain evicted pairs or grow with files, paths or sessions beyond
	// the pending population.
	"clients/lsp/pending-aux-coverage.ts#readLateAuxRearmTtlMs:c059d679":
		"weak membership keyed by pending pair objects a drain or settle claim holds; one held record per pair (served + givenUpReason), at most the store's bounded pending population plus held snapshots, entries reclaimed with their pairs, replaced at session reset; no strong references and cannot grow with files, paths or sessions",

	// #4483: files whose pre-edit linter capture is still running. Each capture
	// adds its own file before its linters run and deletes it in `finally`.
	"clients/dispatch/late-delta.ts#deltaSession:fb762f62":
		"`running`: one entry per file with a post-write dispatch in flight; dispatchForFile releases it in finally, and resetLateDelta clears it",
	"clients/dispatch/seed-lanes.ts#preEditCaptureFacts:3fc075f7":
		"one key per pre-edit capture still running; the capture deletes its own key in finally once its linters settle (each runner has its own spawn timeout)",
	"clients/dispatch/seed-lanes.ts#MAX_PRE_EDIT_CAPTURES:9e11e85b":
		"one run for each file first edited in a turn, with at most 1 MB of its old text: turn end settles every run and each deletes its own entry in finally; stopped at session end",
	// #4403 round 5 (V1): the primaries whose cascade "no language server
	// answered" line was delivered. Keyed by LSP server id, written only for a
	// primary a delivered line named, and cleared at session_start.
	"clients/cascade-format.ts#cascadeCarrySuffix:369e7dcc":
		"keys are LSP server ids from the server catalog (finite, ~60), one per primary whose line was delivered this session; cleared by resetDispatchBaselines",
	"clients/gzip-stage-write.ts#GATE_WAIT_MS:e4ae7214":
		"#6448: WeakMap keyed by live Worker objects, at most one per cache kind at a time; an entry is reclaimed with its worker",
	// #2372: one adapter per live LSPService identity; WeakMap keys are the
	// bounded process-local service population and entries die with the service.
	// #6506: one entry per private-copy folder on disk, dropped when the folder
	// is removed; the machine LSP budget bounds the live servers that make them.
	"clients/lsp/opengrep-private-root.ts#SESSION_DIR:b8f2c2f2":
		"one folder per live server process, removed with it; the exit sweep must never evict a folder that still exists",
	"clients/lsp/index.ts#RECENT_TOUCH_CAP:fd70f423":
		"#6597: WeakMap keyed by live LSP client objects, one boolean each; an entry is reclaimed with its client, so it cannot grow with files, paths or sessions",
	"clients/lsp/capabilities.ts#1e3511a9":
		"adapter cache is keyed by live LSPService objects and reclaimed with them; it cannot retain path or user-key growth",
	// #6322: the wire observer's per-method outcome counters. The class caps
	// distinct methods at MAX_WIRE_METHODS with an overflow bucket, and each
	// method's outcome keys come from the finite classifier vocabulary.
	"clients/lsp/wire-observability.ts#WireObserver:6ce02e67":
		"the counts map admits at most MAX_WIRE_METHODS (256) method keys plus one overflow bucket, and each method's outcome keys are the closed classifier vocabulary (direction x kind x outcome), so it cannot grow per message",
	// #2556 r2: the path identities of one parsed cycle's members, derived once at
	// the scan so a cache-hit lookup compares strings.
	"clients/dependency-checker.ts#parseMadgeCycles:5625d395":
		"WeakMap keyed by the CircularDep objects one madge parse produced; an entry is reclaimed with its cycle when the next publish replaces the published list, so it cannot grow with files, paths or sessions",
	"clients/review-graph/resolver-project-files.ts#scope:93ee446d":
		"one fingerprint per live graph input map; weak keys release fingerprints when the graph and its inputs are reclaimed",
	"clients/review-graph/workspace-modules.ts#_moduleGraphCache:088f031b":
		"one workspace snapshot per live resolver pass; the weak key is the active pass object, which the published graph does not retain",
	// #6586: FILE_BINDINGS (the key borrows the preceding declaration name).
	"clients/tree-sitter-post-filters.ts#TYPESCRIPT_SQL_IMPORTS:f629e1db":
		"WeakMap keyed by one parsed tree's root node object; an entry is reclaimed with the root, so it cannot grow with files, paths or sessions",
	// #4496: one literal requirement per loaded ast-grep rule object.
	"clients/dispatch/runners/ast-grep-literal-anchors.ts#satisfied:c607e2fd":
		"WeakMap keyed by the YamlRule objects the rule loaders cache; entries are reclaimed with those objects, so it cannot grow with files, paths or sessions",
	// #3968: the runner-id identity leaf — written once per runner definition
	// that enters a `RunnerRegistry` through `register` (the dispatch
	// registry's own population, finite and ~50 today), never per file, per
	// session or per user value. A named cap here would drop a legitimate
	// runner id from the `lsp.servers.<id>.covers` validation — worse wrong
	// than unbounded over a closed population.
	"clients/dispatch/known-runner-ids.ts#177da0f7":
		"runner-id identity written once per RunnerRegistry.register'd runner definition; finite vocabulary, bounded by the dispatch registry's own population",
	// #5410: one PATH-only availability checker per `hasTool` command — the
	// literal commands runners and the covering-lane gate ask for, keyed
	// through normalizeCacheKey. The checkers' per-cwd latches clear at each
	// session's availability generation bump.
	"clients/dispatch/dispatcher.ts#TOOL_PROBE_TIMEOUT_MS:dd9d9784":
		"keys are the bare commands `hasTool` callers pass (string literals in runners and the LSP server catalog's covers gates), a closed vocabulary; values are checkers whose per-cwd latches the session generation clears",
	// #5410: one resolver checker per registry tool id.
	"clients/dispatch/runners/utils/runner-helpers.ts#resolveVendorToolCommand:b63e705b":
		"keys are tool ids with a TOOL_COMMAND_SPECS entry (finite, ~20; an id without a spec stores nothing); values are checkers whose per-cwd latches the session generation clears",
	// #5413: the collect-later run in flight per (project, runner).
	"clients/dispatch/collect-later-tier.ts#observeRunnerLatency:d31792ad":
		"keys are (project root, runner id) pairs with a collect-later run in flight: runner ids are the dispatch registry's closed vocabulary and roots are the session's own; chain deletes the key when the flight's last run settles, and resetObservedRunnerLatency clears it at session_start",
	// #5745 r7: owned-child ledger chains in flight, joined by the module's
	// background-write drain.
	"clients/safe-spawn.ts#681e4285":
		"one entry per owned-child ledger chain still in flight (a start read bounded at 1 s, then one lock-bounded registry write or removal); each chain deletes its own entry in finally when it settles",
	"clients/session-scope.ts#toStartReason:e2e4ae2a":
		"#3612 `sessionStores`: keyed by store name, one entry per `defineSessionStore` call at module load (a second declaration of a name throws); four stores today, and the session-scope sweep pins every name",
};

type Verdict = 1 | 2 | 3 | 5;
type KeyAxis =
	| "file path"
	| "cwd"
	| "pid"
	| "session id"
	| "language id"
	| "tool id"
	| "undetermined";
type Site = {
	key: string;
	detail: string;
	name: string;
	verdict: Verdict;
	keyExpression: string | undefined;
	keyAxis: KeyAxis;
};

// The one parse and pre-order walk live in `tests/support/ast-census.ts`
// (#4606 S0), shared with the eviction sweep. Every predicate below reads the
// document-ordered node array `parseNodes` returns instead of parsing or
// walking a tree itself: #3058 measured the alternative (a source STRING per
// predicate, ~1,800 whole-file passes, 9,207 MB peak RSS against 62 MB of V8
// heap). Keep the predicates on nodes; the seam's own test rejects a second
// traversal in this file.

function identifier(node: any): string | undefined {
	return node?.kind() === "identifier" ? node.text() : undefined;
}

function isLiteralVocabularyValue(node: any): boolean {
	if (
		[
			"string",
			"number",
			"true",
			"false",
			"null",
			"regex",
			"undefined",
		].includes(node.kind())
	)
		return true;
	return (
		node.kind() === "template_string" &&
		!node
			.namedChildren()
			.some((child: any) => child.kind() === "template_substitution")
	);
}

/**
 * AST population rule. A custom class instance is a lifecycle-owned singleton,
 * not a container occurrence. A Map/Set made from a literal and never written
 * again is an import-time vocabulary. Built-in cells with writes, or with a
 * non-literal source, remain in the growth-shaped population.
 */
export function isGrowthShapedContainer(nodes: any[], name: string): boolean {
	let declared = false;
	let builtin = false;
	let written = false;
	for (const node of nodes) {
		if (
			node.kind() === "variable_declarator" &&
			identifier(node.field("name")) === name
		) {
			const value = node.field("value");
			if (value?.kind() !== "new_expression") continue;
			const ctor = identifier(value.field("constructor"));
			if (!BUILTINS.has(ctor ?? "") && !BOUNDED_HELPERS.has(ctor ?? ""))
				continue;
			declared = true;
			builtin = BUILTINS.has(ctor ?? "");
		}
		if (node.kind() !== "call_expression") continue;
		const fn = node.field("function");
		if (
			fn?.kind() !== "member_expression" ||
			identifier(fn.field("object")) !== name
		)
			continue;
		if (!["set", "add"].includes(fn.field("property")?.text() ?? "")) continue;
		const key = node.field("arguments")?.namedChildren()[0];
		// Literal keys/entries can be vocabulary initialization. Every other
		// expression is dynamic, including an opaque identifier such as `key`;
		// do not turn the AST population into a path-name heuristic (#2981).
		if (!key) continue;
		if (isLiteralVocabularyValue(key)) continue;
		// A non-literal write is growth-shaped regardless of where the AST puts
		// it. Module-scope writes are unusual, but filtering them by function
		// ancestry loses the same arbitrary-key evidence as filtering by a
		// filename-shaped identifier (#2981 / BCG-1-R1).
		written = true;
	}
	return declared && (!builtin || written);
}

function keyExpressionFor(nodes: any[], name: string): string | undefined {
	let expression: string | undefined;
	for (const node of nodes) {
		if (expression || node.kind() === "subscript_expression") {
			if (
				node.kind() === "subscript_expression" &&
				identifier(node.field("argument")) === name
			)
				expression = node.field("index")?.text();
			continue;
		}
		if (node.kind() !== "call_expression") continue;
		const fn = node.field("function");
		if (
			fn?.kind() !== "member_expression" ||
			identifier(fn.field("object")) !== name ||
			!["set", "add", "get", "has", "delete"].includes(
				fn.field("property")?.text() ?? "",
			)
		)
			continue;
		expression = node.field("arguments")?.namedChildren()[0]?.text();
	}
	return expression;
}

const KEY_AXIS_NAMES: Readonly<
	Record<Exclude<KeyAxis, "undetermined">, ReadonlySet<string>>
> = {
	"file path": new Set([
		"file",
		"filename",
		"filepath",
		"path",
		"artifact",
		"snapshot",
		"touch",
	]),
	cwd: new Set(["cwd", "dir", "directory", "project", "root", "workspace"]),
	pid: new Set(["pid", "process"]),
	"session id": new Set(["session", "sessionid", "turn"]),
	"language id": new Set(["language", "languageid", "lang"]),
	"tool id": new Set(["package", "runner", "tool", "toolid"]),
};

function axisName(node: any): KeyAxis {
	const text = node.text().toLowerCase();
	for (const [axis, names] of Object.entries(KEY_AXIS_NAMES) as Array<
		[Exclude<KeyAxis, "undetermined">, ReadonlySet<string>]
	>) {
		if (names.has(text)) return axis;
	}
	return "undetermined";
}

export function determineKeyAxis(expression: string | undefined): KeyAxis {
	if (!expression) return "undetermined";
	const root = parseRoot(expression);
	const expressionNode = root.namedChildren()[0]?.namedChildren()[0];
	if (
		!["identifier", "member_expression", "subscript_expression"].includes(
			(expressionNode?.kind() as string | undefined) ?? "",
		)
	)
		return "undetermined";
	let axis: KeyAxis = "undetermined";
	walkAst(root, (node) => {
		if (
			axis !== "undetermined" ||
			!["identifier", "property_identifier"].includes(String(node.kind()))
		)
			return;
		axis = axisName(node);
	});
	return axis;
}

export function hasBoundedConstructor(nodes: any[], name: string): boolean {
	let result = false;
	for (const node of nodes) {
		if (
			result ||
			node.kind() !== "variable_declarator" ||
			identifier(node.field("name")) !== name
		)
			continue;
		const value = node.field("value");
		if (value?.kind() !== "new_expression") continue;
		const ctor = identifier(value.field("constructor"));
		if (
			["BoundedFifoMap", "BoundedLruCache", "BoundedSet"].includes(ctor ?? "")
		)
			result = true;
		if (
			ctor === "PathKeyedMap" &&
			(value.field("arguments")?.namedChildren().length ?? 0) >= 2
		)
			result = true;
	}
	return result;
}

export function hasNamedSizeComparison(nodes: any[], name: string): boolean {
	let result = false;
	for (const node of nodes) {
		if (result || node.kind() !== "binary_expression") continue;
		const left = node.field("left");
		if (![">", ">=", "<", "<="].includes(node.field("operator")?.text() ?? ""))
			continue;
		if (
			identifier(left?.field("object")) === name &&
			left?.field("property")?.text() === "size" &&
			node.field("right")?.kind() === "identifier"
		) {
			let parent = node.parent();
			while (parent) {
				if (
					[
						"if_statement",
						"while_statement",
						"for_statement",
						"do_statement",
					].includes(parent.kind())
				) {
					walkAst(parent, (child) => {
						if (
							child.kind() !== "call_expression" ||
							child.field("function")?.kind() !== "member_expression" ||
							identifier(child.field("function")?.field("object")) !== name ||
							!["delete", "clear"].includes(
								child.field("function")?.field("property")?.text() ?? "",
							)
						)
							return;
						result = true;
					});
					break;
				}
				parent = parent.parent();
			}
		}
	}
	return result;
}

export function hasDeletingTimer(nodes: any[], name: string): boolean {
	let result = false;
	for (const node of nodes) {
		if (result || node.kind() !== "call_expression") continue;
		const fn = node.field("function");
		if (
			fn?.kind() !== "member_expression" ||
			fn.field("property")?.text() !== "delete" ||
			identifier(fn.field("object")) !== name
		)
			continue;
		let parent = node.parent();
		while (parent) {
			if (
				parent.kind() === "call_expression" &&
				parent.field("function")?.text() === "setTimeout"
			)
				result = true;
			parent = parent.parent();
		}
	}
	return result;
}

export function scan(
	roots: readonly string[] = shippedContainerSourceRoots(),
): { sites: Site[]; scanned: number } {
	const sites: Site[] = [];
	let scanned = 0;
	for (const root of roots) {
		const files = fs.statSync(root).isDirectory()
			? listSourceFiles(root, { extensions: [".ts"], skipTests: true })
			: [root];
		const scanRoot = root.endsWith("index.ts") ? path.dirname(root) : root;
		const candidates = new Map(
			scanSessionStateCandidates(scanRoot, {
				includeUnresetContainers: true,
			}).map((item) => [item.file, item]),
		);
		for (const absolute of files) {
			const relative = path.relative(ROOT, absolute).split(path.sep).join("/");
			const source = fs.readFileSync(absolute, "utf8");
			const key = path.relative(scanRoot, absolute).split(path.sep).join("/");
			const candidate = candidates.get(key);
			const containers = candidate?.containerDetails ?? [];
			if (containers.length === 0) continue;
			// Parsed and walked once for the whole file and shared by every
			// container in it, and the source lines split once (#3058).
			const nodes = parseNodes(source);
			const lines = source.split("\n");
			for (const container of containers) {
				scanned++;
				if (!isGrowthShapedContainer(nodes, container.name)) continue;
				const verdict: Verdict = hasBoundedConstructor(nodes, container.name)
					? 1
					: hasNamedSizeComparison(nodes, container.name)
						? 2
						: hasDeletingTimer(nodes, container.name)
							? 3
							: 5;
				const keyExpression = keyExpressionFor(nodes, container.name);
				sites.push({
					key: stableOccurrenceKey(relative, lines, container.line - 1),
					detail: `${relative}:${container.line}`,
					name: container.name,
					verdict,
					keyExpression,
					keyAxis: determineKeyAxis(keyExpression),
				});
			}
		}
	}
	return { sites, scanned };
}

function exemptionsForAudit(
	_sites: readonly Site[],
	reasons: Readonly<Record<string, string>> = FINITE_REASONS,
): Readonly<Record<string, string>> {
	return reasons;
}

function finiteReason(
	site: Site,
	reasons: Readonly<Record<string, string>> = FINITE_REASONS,
): string | undefined {
	return reasons[site.key];
}

function validateAdmissionRegistry(
	flagged: readonly Site[],
	registered: readonly string[],
): string[] {
	const current = new Set(flagged.map((site) => site.key));
	const stale = registered.filter((key) => !current.has(key));
	return stale.length === 0
		? []
		: [
				`registry contains ${stale.length} stale content identity(ies): ${stale.join(", ")}`,
			];
}

describe("#2981 long-lived containers are bounded or admitted", () => {
	const result = scan();
	const finite = exemptionsForAudit(result.sites);
	const admissions = result.sites.filter(
		(site) => site.verdict === 5 && !finiteReason(site),
	);
	const registered = [
		"clients/blocker-freshness.ts#MAX_DRIFT_CHECK_IMPORTS:39ccfde7",
		"clients/blocker-freshness.ts#getExtractor:0bd69b14",
		"clients/diagnostics-publish.ts#seqCounter:deefbe86",
		// #6884: one entry per file the findings record announced and did not
		// retract; a session start drops the ones whose record left.
		"clients/diagnostics-publish.ts#announced:9ce85afa",
		"clients/dispatch/coverage-notice.ts#4e5c8069",
		"clients/dispatch/integration.ts#FACT_RULE_IDS:8d2583ad",
		"clients/dispatch/integration.ts#cascadeTurnScope:20fbf3b2",
		"clients/dispatch/rule-id-normalize.ts#bundledCodeRabbitRules:8617a0bf",
		"clients/dispatch/runners/helm-lint.ts#37e3b6ea",
		"clients/dispatch/runners/helm-render.ts#37e3b6ea",
		"clients/dispatch/runners/tree-sitter.ts#41fffd47",
		"clients/dispatch/runners/utils/runner-helpers.ts#discoverManagedTool:15947de8",
		"clients/dispatch/runners/utils/runner-helpers.ts#resolveInstallFlight:4905867e",
		"clients/dispatch/runners/utils/runner-helpers.ts#correctedAvailabilityByCwd:a46e032f",
		"clients/file-utils.ts#createProjectIgnoreMatcher:32d2341a",
		"clients/file-utils.ts#isRecordableProjectPath:f343d35d",
		"clients/file-kinds.ts#TERRAGRUNT_FILENAMES:1c874cb6",
		"clients/installer/index.ts#INSTALL_LOCK_GENERATIONS:9a7bea23",
		"clients/installer/index.ts#getInstallFailureReason:d74e98d9",
		"clients/installer/index.ts#getInstallAttempt:c20998b0",
		"clients/installer/index.ts#_probeCacheChangeGeneration:1040840d",
		// #5657: this key is the Set `_probeCacheUpdatesPending` in
		// clients/installer/index.ts. The scanner names a declaration after the
		// one above it, so the key carries the Map's name and the Set's own line
		// hash. Bound: one entry per `updateProbeCache` call in flight, deleted when
		// that call settles and cleared by the test reset. The Set is empty when idle.
		"clients/installer/index.ts#_probeCacheChangeVersions:119f05be",
		"clients/installer/index.ts#_probeCacheChanges:509e90ff",
		"clients/installer/index.ts#resetProbeCacheStateForTesting:79f5f4d2",
		"clients/installer/index.ts#parsePinnedVersion:e8cefebf",
		"clients/installer/index.ts#resolvePlatformPackageBinary:0c6ca0e4",
		"clients/installer/index.ts#lastResolveTransient:9af2cc3b",
		"clients/lsp/config.ts#EMPTY_CONFIG:2b5f72b0",
		"clients/language-registry.ts#grammarExtensionsOf:b846fe4f",
		"clients/language-registry.ts#BY_EXTENSION:57f0562b",
		"clients/language-registry.ts#extensionOf:2d198141",
		"clients/lsp/workspace-diagnostics-cache.ts#MAX_REGISTERED_CWDS:22ef7f62",
		"clients/mcp/session.ts#pendingTurnEndDeliveries:c1cb62ff",
		"clients/module-report.ts#tsLangForFile:39ccfde7",
		"clients/project-lens-config.ts#EMPTY_PROJECT_CONFIG:a4d79b04",
		"clients/project-snapshot.ts#_queuedSnapshotPersists:635d817c",
		"clients/python-provenance.ts#b39949e4",
		"clients/review-graph/builder.ts#CHANGED_SYMBOLS_PREFIX:860385f2",
		"clients/review-graph/builder.ts#_persistGenerations:fe391d04",
		// Checkpoint worker requests are keyed by id and drained on completion or
		// worker death; this admission covers the active-request map.
		"clients/review-graph/builder.ts#getReviewGraphPersistWorkerHeapStatistics:ae62be11",
		"clients/review-graph/builder.ts#_checkpointGenerations:7a0f0107",
		// #3605: `_wasmTrappedFiles`. An entry exists only for a file whose
		// extraction a web-tree-sitter trap cost, i.e. a path whose content is
		// one of the client's at most WASM_TRAP_BUDGET + 1 trapped inputs (bounded
		// by the paths holding a trapped input, not by the input count), and the
		// file's next extraction without a trap deletes it.
		"clients/review-graph/builder.ts#touchWorkspaceGraph:cef88570",
		"clients/review-graph/workspace-modules.ts#getDownstreamModules:49987247",
		"clients/runtime-tool-result.ts#changesOfCall:eb9b9896",
		"clients/runtime-tool-result.ts#inFlightPipelines:5e20396b",
		"clients/sgconfig.ts#materializeMergedRuleDir:8f144dfd",
		"clients/tool-policy.ts#GRADLE_BUILD_LOGIC_SCAN_MAX_ENTRIES:2ff14979",
		// #4701 F1: `deferredByCwd` (the session `defer` map, keyed by normalized
		// cwd) replaced the flat `deferredThisSession` Set, so the identity moved
		// with the declaration. Still bounded the same way: `resetDeferredDispositions`
		// clears it whole at `session_start`, and an entry exists only for a project
		// holding a `defer` the agent marked this session.
		"clients/diagnostic-dispositions.ts#1c05c89b",
		"clients/review-graph/builder.ts#recordPersistFailure:59b74176",
		"clients/tree-sitter-post-filters.ts#TYPESCRIPT_SQL_KNOWN_PACKAGES:95dcb590",
		"clients/widget-state.ts#wireWidgetDispositionSubscriber:d8f1770a",
		"clients/widget-state.ts#classifyDeferredCoverage:a2265554",
		"clients/agent-nudge.ts#MAX_NAMES_SHOWN:566f74cc",
		"clients/live-bus-emitter.ts#writer:f959fedf",
		"clients/config-warn.ts#DEPRECATION_NOUN_BY_CODE:6b858980",
		"clients/degradation-ledger.ts#OVERFLOW_KIND:8cf106dd",
		"clients/degradation-ledger.ts#groups:218d12e1",
		"clients/degradation-ledger.ts#onceKeys:b8a478d9",
		"clients/dispatch/auxiliary-lsp.ts#isEnabledByConfiguration:dd3e2650",
		"clients/dispatch/collect-later-tier.ts#COLLECT_LATER_THRESHOLD_MS:6c0d1b78",
		"clients/dispatch/dispatcher.ts#latencyReports:b0d84a0a",
		"clients/dispatch/runners/biome-check.ts#parseBiomeJson:753add48",
		"clients/dispatch/runners/eslint.ts#makeEslintProbe:a15d1054",
		"clients/dispatch/runners/psscriptanalyzer.ts#psCmdLatch:d04c7adf",
		"clients/dispatch/runners/psscriptanalyzer.ts#psAnalyzerLatchByCmd:d95a85ac",
		"clients/dispatch/runners/rust-clippy.ts#makeClippyProbe:e3811ba4",
		"clients/dispatch/runners/utils/runner-helpers.ts#managedNodeToolCandidates:ee842ef8",
		"clients/dispatch/runners/utils/runner-helpers.ts#managedBinaryVerdicts:85753e76",
		"clients/file-utils.ts#pendingDataDirMigrations:08bb01e0",
		"clients/formatters.ts#WHICH_BUDGET_MS:5a871b6c",
		"clients/formatters.ts#whichLatchByCommand:29c61033",
		"clients/formatters.ts#resetWhichLatches:84280896",
		"clients/generation-guard.ts#d60c9894",
		"clients/git-tracked-ignore.ts#CACHE_TTL_MS:09e66f4f",
		"clients/git-tracked-ignore.ts#fetchTrackedFiles:0fc016d7",
		"clients/git-tracked-ignore.ts#_trackedCache:644b24a0",
		"clients/installer/index.ts#ensureFlight:365bfb43",
		"clients/latency-logger.ts#_setRecentPhasesForTest:b45c37e8",
		"clients/latency-logger.ts#resetCurrentPhaseForSession:9d04beac",
		// #6508: WeakMap keyed by the live connection, one number each.
		"clients/lsp/client.ts#noteReadinessGate:d6cc54b7",
		"clients/lsp/client.ts#safeSendNotification:63295a96",
		"clients/lsp/server-roots.ts#LANGUAGE_BOUNDARY_MARKERS:cc0fbaf1",
		"clients/lsp/server-roots.ts#loggedRootCeilingClamps:3e9d9204",
		"clients/opaque-mutation-scan.ts#getOpaqueBaselineStore:feff1538",
		"clients/opaque-mutation-scan.ts#isGitWorktree:97337298",
		"clients/package-manager.ts#PROBE_TIMEOUT_MS:169c8f55",
		// #4530: `globalBinDirCache` keys on trust scope × manager, 2 × 4 keys.
		"clients/package-manager.ts#updateArgs:85b1ae12",
		"clients/package-root.ts#1f3e8efd",
		"clients/project-lens-config.ts#configCache:77a8d572",
		"clients/project-report.ts#computeDeadWeight:7e342b62",
		"clients/project-snapshot.ts#cacheParsedSnapshot:6ae8dc6b",
		"clients/project-snapshot.ts#loadProjectSnapshotWithoutWordIndex:6292a06c",
		"clients/project-snapshot.ts#_failedSnapshotPersists:166554d7",
		"clients/project-snapshot.ts#_activeSnapshotPersists:f32b922c",
		"clients/project-snapshot.ts#getSnapshotPersistWorker:4a24edc8",
		"clients/recent-touches.ts#_lastSeenSizeBytes:fabe49c4",
		"clients/review-graph/builder.ts#_resetReviewGraphSourcePathMemoForTests:05f52f06",
		"clients/review-graph/builder.ts#_buildCache:8c87e327",
		"clients/review-graph/builder.ts#_workspaceCacheEpoch:4b381645",
		"clients/review-graph/builder.ts#_lastGraphBuildInfo:18866223",
		"clients/review-graph/builder.ts#setSessionReviewGraphFact:72ed9bac",
		"clients/review-graph/builder.ts#getReviewGraphCacheIdentity:5e8da0ee",
		"clients/review-graph/builder.ts#_resetReviewGraphSizeSkipTtlForTests:1228f83e",
		"clients/review-graph/builder.ts#graphPersistMaxElements:3fa83153",
		"clients/review-graph/builder.ts#_pendingPersist:d3cd46a3",
		"clients/review-graph/builder.ts#_persistTimers:20f4929d",
		"clients/review-graph/builder.ts#flushReviewGraphPersistsForExitForTests:4266a6c4",
		"clients/review-graph/builder.ts#dedupeResolvedEdges:8f3325e5",
		"clients/sgconfig.ts#parseRuleDocuments:c3278646",
		"clients/smells-rollup.ts#shouldCheckSmellsThisTurn:a818f473",
		"clients/word-index-live.ts#DEFAULT_WORD_INDEX_MAX_WARM_ROOTS:bf4b47c4",
		"clients/word-index.ts#updateWordIndexDocument:8b5e4c9e",
		"clients/word-index.ts#isCanonicalWordIndexToken:99249de8",
		// #4583: `buildStatuses`, the one-entry-per-project-root build guard; the
		// content key moved with the publish seam that now sits above it.
		"clients/word-index.ts#notifyWordIndexPublished:d6d64306",
		// WeakMap entries are content-keyed by live WordIndex objects and are
		// reclaimed with those objects; this is not an unbounded path-key cache.
		"clients/word-index.ts#serializedWordIndexCaches:baa74c91",
		"clients/workspace-topology.ts#PI_LENS_CONFIG_BASENAMES:8403ed7a",
		"clients/workspace-topology.ts#registerWorkspaceTopologyReset:17d6ff8a",
		"mcp/server.ts#DEFAULT_CWD:a08d6c7d",
	];
	const audit = auditRegistry({
		sweepName: "bounded container guard",
		flagged: result.sites.filter((site) => site.verdict === 5),
		registered,
		exemptions: finite,
		scannedCount: result.scanned,
		minScanned: 100,
		minFlagged: 47,
		remediation:
			"Use a bounded helper, add a same-file named cap, delete from a timer, or add one content-keyed exemption with a concrete finite-key reason.",
	});
	const registryDrift = validateAdmissionRegistry(
		result.sites.filter((site) => site.verdict === 5),
		registered,
	);

	it(
		"scans a live population and accounts for every unbounded occurrence",
		() => {
			expect(
				[...audit.problems, ...registryDrift],
				[...audit.problems, ...registryDrift].join("\n\n"),
			).toEqual([]);
			expect(
				admissions.filter((site) => site.keyAxis === "undetermined").length,
			).toBeGreaterThan(0);
		},
		TREE_WALK_TIMEOUT_MS,
	);
	it("determines axes from key expressions and keeps unknown keys honest", () => {
		expect(determineKeyAxis("filePath")).toBe("file path");
		expect(determineKeyAxis("request.filePath")).toBe("file path");
		expect(determineKeyAxis("languageId")).toBe("language id");
		expect(determineKeyAxis("notFilePath")).toBe("undetermined");
		expect(determineKeyAxis("opaqueKey")).toBe("undetermined");
		expect(determineKeyAxis("`file`")).toBe("undetermined");
	});
	it(
		"reports a stale finite exemption independently of the live site population",
		() => {
			const staleReasons = {
				"fixture.ts#deleted:ef567890":
					"finite vocabulary removed from the source",
			};
			expect(
				exemptionsForAudit(
					[
						{
							key: "fixture.ts#live:abcd1234",
							detail: "fixture.ts:1",
							name: "cache",
							verdict: 5,
							keyExpression: "filePath",
							keyAxis: "file path",
						},
					],
					staleReasons,
				),
			).toBe(staleReasons);
			const audit = auditRegistry({
				sweepName: "fixture bounded container guard",
				flagged: ["fixture.ts#live:abcd1234"],
				registered: ["fixture.ts#live:abcd1234"],
				exemptions: {
					...staleReasons,
				},
			});
			expect(audit.staleExemptions).toEqual(["fixture.ts#deleted:ef567890"]);
			expect(audit.problems.join("\n")).toContain("no longer flags");
		},
		TREE_WALK_TIMEOUT_MS,
	);
	it(
		"scans and audits a container below a nested tools source root",
		() => {
			const root = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-bounded-root-"),
			);
			try {
				const toolsRoot = path.join(root, "tools");
				const nested = path.join(toolsRoot, "nested", "cache.ts");
				fs.mkdirSync(path.dirname(nested), { recursive: true });
				fs.writeFileSync(
					nested,
					[
						"const cache = new Map<string, string>();",
						"export function record(filePath: string): void {",
						'\tcache.set(filePath, "seen");',
						"}",
					].join("\n") + "\n",
				);
				const result = scan([toolsRoot]);
				expect(result.scanned).toBe(1);
				expect(result.sites).toHaveLength(1);
				const [site] = result.sites;
				expect(site.detail).toMatch(/tools\/nested\/cache\.ts:1$/);
				const audit = auditRegistry({
					sweepName: "nested tools fixture bounded container guard",
					flagged: result.sites,
					registered: result.sites.map(({ key }) => key),
					scannedCount: result.scanned,
					minScanned: 1,
					minFlagged: 1,
				});
				expect(audit.problems, audit.problems.join("\n\n")).toEqual([]);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
	it(
		"does not read runtime scratch below the walked root (#4097)",
		() => {
			// Named recurrence (#4097): a root-level `index.ts` makes the scan walk
			// the whole repo root, `.probe-home/` included, and a sibling worker
			// removing its `worker-home-*` mid-walk killed the file with ENOENT. A
			// class declared only below `.probe-home/` must not enter the class
			// index either: the walk never reads scratch.
			const root = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-bounded-root-"),
			);
			try {
				const scratch = path.join(root, ".probe-home", "worker-home-a");
				fs.mkdirSync(scratch, { recursive: true });
				fs.writeFileSync(
					path.join(scratch, "planted.ts"),
					"export class PlantedHomeClass {}\n",
				);
				const entry = path.join(root, "index.ts");
				fs.writeFileSync(
					entry,
					"const planted = new PlantedHomeClass();\nexport const touch = () => planted;\n",
				);
				expect(scan([entry]).scanned).toBe(0);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
	it(
		"retains arbitrary dynamic identifiers in the real AST population",
		() => {
			const root = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-bounded-dynamic-key-"),
			);
			try {
				const toolsRoot = path.join(root, "tools");
				const fixture = path.join(toolsRoot, "dynamic-key.ts");
				fs.mkdirSync(toolsRoot, { recursive: true });
				fs.writeFileSync(
					fixture,
					[
						"const cache = new Map<string, string>();",
						"export function record(key: string, value: string): void {",
						"\tcache.set(key, value);",
						"}",
					].join("\n") + "\n",
				);
				const result = scan([toolsRoot]);
				const [site] = result.sites;
				expect(result.scanned).toBe(1);
				expect(site?.detail).toMatch(/tools\/dynamic-key\.ts:1$/);
				expect(site?.keyAxis).toBe("undetermined");
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
	it(
		"retains a raw module-scope dynamic write and classifies its key as unknown",
		() => {
			const root = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-bounded-raw-dynamic-key-"),
			);
			try {
				const toolsRoot = path.join(root, "tools");
				const fixture = path.join(toolsRoot, "raw-dynamic-key.ts");
				fs.mkdirSync(toolsRoot, { recursive: true });
				fs.writeFileSync(
					fixture,
					[
						"const cache = new Map<string, string>();",
						"cache.set(key, value);",
					].join("\n") + "\n",
				);
				const result = scan([toolsRoot]);
				const [site] = result.sites;
				expect(result.scanned).toBe(1);
				expect(site?.detail).toMatch(/tools\/raw-dynamic-key\.ts:1$/);
				expect(site?.keyExpression).toBe("key");
				expect(site?.keyAxis).toBe("undetermined");
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
	it("requires a content-keyed exemption to survive an unchanged occurrence", () => {
		const key = "fixture.ts#cache:abcd1234";
		const site = {
			key,
			detail: "fixture.ts:1",
			name: "cache",
			verdict: 5 as const,
			keyExpression: "filePath",
			keyAxis: "file path" as const,
		};
		expect(finiteReason(site)).toBeUndefined();
		const reasons = { [key]: "finite fixture key" };
		expect(finiteReason(site, reasons)).toBe("finite fixture key");
		expect(
			finiteReason({ ...site, key: "fixture.ts#cache:changed" }, reasons),
		).toBeUndefined();
	});
	it(
		"keeps the five verdicts visible",
		() => {
			const counts = new Map<Verdict, number>();
			for (const site of result.sites)
				counts.set(site.verdict, (counts.get(site.verdict) ?? 0) + 1);
			expect(result.scanned).toBeGreaterThanOrEqual(100);
			expect(counts.get(1) ?? 0).toBeGreaterThan(0);
		},
		TREE_WALK_TIMEOUT_MS,
	);
	it(
		"accepts semantic bounds and rejects read-only TTL prose",
		() => {
			expect(
				hasBoundedConstructor(
					parseNodes("const cache = new BoundedFifoMap<string, string>(8);"),
					"cache",
				),
			).toBe(true);
			expect(
				hasNamedSizeComparison(
					parseNodes(
						"const cache = new Map<string, string>(); if (cache.size > MAX) log(cache.size);",
					),
					"cache",
				),
			).toBe(false);
			expect(
				hasNamedSizeComparison(
					parseNodes(
						'const cache = new Map<string, string>(); const MAX = 8; if (cache.size > MAX) cache.delete("x");',
					),
					"cache",
				),
			).toBe(true);
			expect(
				hasDeletingTimer(
					parseNodes(
						'const cache = new Map<string, string>(); setTimeout(() => cache.delete("x"), TTL);',
					),
					"cache",
				),
			).toBe(true);
			expect(
				hasDeletingTimer(
					parseNodes(
						'const cache = new Map<string, string>(); const TTL = 8; if (Date.now() > TTL) cache.get("x");',
					),
					"cache",
				),
			).toBe(false);
		},
		TREE_WALK_TIMEOUT_MS,
	);
	it("keeps dynamic keys and values visible as undetermined", () => {
		expect(
			isGrowthShapedContainer(
				parseNodes(
					"const cache = new Map(); function put(key, value) { cache.set(makeKey(key), makeValue(value)); }",
				),
				"cache",
			),
		).toBe(true);
		expect(determineKeyAxis("makeKey(filePath)")).toBe("undetermined");
	});
	it("excludes lifecycle singletons and never-written literal vocabularies", () => {
		expect(
			isGrowthShapedContainer(
				parseNodes("const client = new GoClient();"),
				"client",
			),
		).toBe(false);
		expect(
			isGrowthShapedContainer(
				parseNodes('const names = new Set(["ts", "js"]);'),
				"names",
			),
		).toBe(false);
		expect(
			isGrowthShapedContainer(
				parseNodes(
					'const names = new Set(["ts"]); const add = () => names.add(filePath);',
				),
				"names",
			),
		).toBe(true);
		expect(
			isGrowthShapedContainer(
				parseNodes(
					'const names = new Set(); const add = () => names.add("ts");',
				),
				"names",
			),
		).toBe(false);
	});
	it(
		"does not let comments or strings manufacture a bound",
		() => {
			const prose = [
				"const cache = new Map<string, string>();",
				"// cache.size > MAX and setTimeout(() => cache.delete(key))",
				'const note = "cache.size > MAX; cache.delete(key)";',
			].join("\n");
			const proseNodes = parseNodes(prose);
			expect(hasNamedSizeComparison(proseNodes, "cache")).toBe(false);
			expect(hasDeletingTimer(proseNodes, "cache")).toBe(false);
		},
		TREE_WALK_TIMEOUT_MS,
	);
	it("keeps the registry and population floors mutation-sensitive", () => {
		const floor = auditRegistry({
			sweepName: "fixture bounded container guard",
			flagged: [{ key: "fixture#unbounded", detail: "fixture.ts:1" }],
			registered: [],
			scannedCount: 0,
			minScanned: 1,
			minFlagged: 1,
		});
		expect(floor.problems.join("\n")).toContain("below the declared floor");
		expect(floor.problems.join("\n")).toContain(
			"neither registered nor exempted",
		);
	});
	it("rejects admission drift and stale content identities", () => {
		const live = [
			{
				key: "fixture#live",
				detail: "fixture.ts:1",
				name: "cache",
				verdict: 5 as const,
				keyExpression: undefined,
				keyAxis: "undetermined" as const,
			},
		];
		expect(validateAdmissionRegistry(live, ["fixture#live"])).toEqual([]);
		expect(validateAdmissionRegistry(live, ["fixture#old"])).toHaveLength(1);
	});
});
