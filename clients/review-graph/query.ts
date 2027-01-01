import { isTestRolePath } from "../file-role.js";
import { normalizeMapKey } from "../path-utils.js";
import type { ModuleGraph } from "./workspace-modules.js";
import {
	findModuleForPath,
	getDownstreamModules,
	getModuleSourceFiles,
} from "./workspace-modules.js";
import {
	UNRESOLVED_NAME_NODE_PREFIX,
	type CascadeMissingNodeDiagnostic,
	type ImpactCascadeResult,
	type ReviewGraph,
	type ReviewGraphEdge,
	type ReviewGraphEdgeKind,
} from "./types.js";

function dedupe(items: Iterable<string>): string[] {
	return [...new Set(items)].sort((a, b) => a.localeCompare(b));
}

function filePathFromNode(
	graph: ReviewGraph,
	nodeId: string,
): string | undefined {
	return graph.nodes.get(nodeId)?.filePath;
}

function collectIncomingEdges(
	graph: ReviewGraph,
	nodeIds: string[],
	kind: ReviewGraphEdge["kind"],
): ReviewGraphEdge[] {
	const edges: ReviewGraphEdge[] = [];
	for (const nodeId of nodeIds) {
		for (const edge of graph.edgesByTo.get(nodeId) ?? []) {
			if (edge.kind === kind) edges.push(edge);
		}
	}
	return edges;
}

interface ImportDependent {
	nodeId: string;
	/** 0 for a direct importer, else the re-exporting files passed through. */
	hops: number;
	/** It only re-exports: its own importers are listed here by name. */
	carrierOnly: boolean;
}

/** The names of one module a reader can ask for; "all" when unknown. */
type Offered = "all" | ReadonlySet<string>;

function offeredThrough(
	reexported: "*" | ReadonlyArray<readonly [string, string]>,
	offered: Offered,
): Offered {
	if (reexported === "*") return offered;
	return new Set(
		reexported.flatMap(([source, exported]) =>
			offered === "all" || source === "*" || offered.has(source)
				? [exported]
				: [],
		),
	);
}

/**
 * #3811: the one answer to "which files depend on this file through imports":
 * its direct importers, then the importers of every file that re-exports it,
 * followed to the end, nearest first. A file behind a re-export counts when it
 * asks for a name the re-export passes on, or when the names are unknown.
 */
function importDependents(
	graph: ReviewGraph,
	fileNodeId: string,
): ImportDependent[] {
	const found = new Map<string, ImportDependent>();
	const seen = new Map<string, Offered>([[fileNodeId, "all"]]);
	let layer = new Set([fileNodeId]);
	for (let hops = 0; layer.size > 0; hops += 1) {
		const next = new Set<string>();
		const fresh: ImportDependent[] = [];
		for (const target of layer) {
			const offered = seen.get(target) as Offered;
			for (const edge of graph.edgesByTo.get(target) ?? []) {
				if (edge.kind !== "imports" || edge.from === fileNodeId) continue;
				const reexported = edge.metadata?.reexported as
					| "*"
					| Array<[string, string]>
					| undefined;
				let passed: Offered | undefined;
				if (reexported) {
					passed = offeredThrough(reexported, offered);
					if (passed !== "all" && passed.size === 0) continue;
				} else {
					const asked = edge.metadata?.importedNames as string[] | undefined;
					if (
						offered !== "all" &&
						asked &&
						!asked.some((name) => offered.has(name))
					)
						continue;
				}
				let dependent = found.get(edge.from);
				if (!dependent) {
					dependent = { nodeId: edge.from, hops, carrierOnly: true };
					found.set(edge.from, dependent);
					fresh.push(dependent);
				}
				if (!passed) {
					dependent.carrierOnly = false;
					continue;
				}
				// Offered names only grow, so a cycle of re-exports ends.
				const before = seen.get(edge.from);
				if (before === "all") continue;
				const merged =
					passed === "all" ? passed : new Set([...(before ?? []), ...passed]);
				if (merged !== "all" && merged.size === before?.size) continue;
				seen.set(edge.from, merged);
				next.add(edge.from);
			}
		}
		layer = next;
	}
	return [...found.values()].sort(
		(a, b) =>
			a.hops - b.hops ||
			(filePathFromNode(graph, a.nodeId) ?? "").localeCompare(
				filePathFromNode(graph, b.nodeId) ?? "",
			),
	);
}

/** {@link importDependents} as file paths, nearest first. */
export function importDependentFiles(
	graph: ReviewGraph,
	filePath: string,
): string[] {
	const fileNodeId = graph.fileNodes.get(normalizeMapKey(filePath));
	if (!fileNodeId) return [];
	return importDependents(graph, fileNodeId).flatMap(
		({ nodeId }) => filePathFromNode(graph, nodeId) ?? [],
	);
}

interface ImpactHit {
	/** Empty for a file-level dependent (e.g. an importer reached via an `imports` edge). */
	symbol: string;
	file: string;
	depth: number;
	relation: ReviewGraphEdgeKind;
}

export interface TransitiveImpactResult {
	seedFile: string;
	hits: ImpactHit[];
	/** True when `maxHits` cut the traversal short. */
	truncated: boolean;
	maxDepthReached: number;
}

const DEFAULT_IMPACT_RELATIONS: ReviewGraphEdgeKind[] = [
	"calls",
	"references",
	"imports",
];

/**
 * Transitive, depth-bounded impact of a file: "what depends on this, directly
 * and indirectly". Unlike {@link computeImpactCascade} (one hop), this walks
 * INCOMING edges (callers/referencers/importers) breadth-first up to `maxDepth`,
 * returning each reached dependent with the depth and the relation that first
 * reached it. Read-only graph traversal — the graphify-style symbol impact
 * query, over the edges the review graph already carries (#162 mental model).
 */
export function computeTransitiveImpact(
	graph: ReviewGraph,
	seedFile: string,
	options?: {
		maxDepth?: number;
		relations?: ReviewGraphEdgeKind[];
		maxHits?: number;
	},
): TransitiveImpactResult {
	const normalized = normalizeMapKey(seedFile);
	const maxDepth = Math.max(1, options?.maxDepth ?? 3);
	const maxHits = Math.max(1, options?.maxHits ?? 200);
	const relations = new Set(options?.relations ?? DEFAULT_IMPACT_RELATIONS);

	// Seed from every symbol node in the file plus the file node itself (import
	// edges point at the file node).
	const seeds = [...(graph.symbolNodesByFile.get(normalized) ?? [])];
	const fileNodeId = graph.fileNodes.get(normalized);
	if (fileNodeId) seeds.push(fileNodeId);

	const visited = new Set<string>(seeds);
	// Hits that only pass the name on, until another path reaches them as users.
	const carriers = new Set<string>();
	let frontier = seeds.map((id) => ({ id, depth: 0 }));
	const hits: ImpactHit[] = [];
	let maxDepthReached = 0;

	for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
		const next: Array<{ id: string; depth: number }> = [];
		for (const node of frontier) {
			// #3811: who imports a file is `importDependents`' answer, which
			// follows re-exports; the other relations are the node's own edges.
			const incoming = (graph.edgesByTo.get(node.id) ?? [])
				.filter((edge) => edge.kind !== "imports")
				.map((edge) => ({
					from: edge.from,
					kind: edge.kind,
					carrierOnly: false,
				}))
				.concat(
					importDependents(graph, node.id).map((dependent) => ({
						from: dependent.nodeId,
						kind: "imports" as const,
						carrierOnly: dependent.carrierOnly,
					})),
				);
			for (const edge of incoming) {
				if (!relations.has(edge.kind)) continue;
				if (visited.has(edge.from)) {
					if (!edge.carrierOnly && carriers.delete(edge.from))
						next.push({ id: edge.from, depth: node.depth + 1 });
					continue;
				}
				if (hits.length >= maxHits) {
					return {
						seedFile: normalized,
						hits,
						truncated: true,
						maxDepthReached,
					};
				}
				visited.add(edge.from);
				const dependent = graph.nodes.get(edge.from);
				const hitDepth = node.depth + 1;
				maxDepthReached = Math.max(maxDepthReached, hitDepth);
				hits.push({
					symbol: dependent?.symbolName ?? "",
					file: dependent?.filePath ?? "",
					depth: hitDepth,
					relation: edge.kind,
				});
				if (edge.carrierOnly) carriers.add(edge.from);
				else next.push({ id: edge.from, depth: hitDepth });
			}
		}
		frontier = next;
	}

	return { seedFile: normalized, hits, truncated: false, maxDepthReached };
}

/**
 * #1550: evidence for a `missing_node` verdict — the node id sought and the
 * nearest thing the graph actually held. Runs ONLY on the miss path (one pass
 * over `fileNodes`, which the same call already consulted), so the hot path is
 * untouched. Keys are compared as the graph keys them (`normalizeMapKey`), so a
 * key-shape divergence shows up as "nearest is the same path" rather than
 * hiding behind a bare "missing".
 */
function describeMissingNode(
	graph: ReviewGraph,
	normalizedFile: string,
): CascadeMissingNodeDiagnostic {
	const lastSlash = normalizedFile.lastIndexOf("/");
	const dir = lastSlash === -1 ? "" : normalizedFile.slice(0, lastSlash);
	const base = normalizedFile.slice(lastSlash + 1);
	const stem = base.replace(/\.[^./]*$/, "");

	let sameDirFileCount = 0;
	let sameDirSibling: string | undefined;
	let sameStemTwin: string | undefined;
	for (const known of graph.fileNodes.keys()) {
		const knownLastSlash = known.lastIndexOf("/");
		const knownDir =
			knownLastSlash === -1 ? "" : known.slice(0, knownLastSlash);
		const knownBase = known.slice(knownLastSlash + 1);
		if (knownDir === dir) {
			sameDirFileCount += 1;
			sameDirSibling ??= known;
			// A same-stem twin in the same directory is the strongest hint —
			// an extension/compiled-twin resolution miss rather than an absent file.
			if (
				sameStemTwin === undefined &&
				knownBase.replace(/\.[^./]*$/, "") === stem
			) {
				sameStemTwin = known;
			}
		}
	}

	return {
		soughtNodeId: `file:${normalizedFile}`,
		graphFileCount: graph.fileNodes.size,
		symbolNodeCount: graph.symbolNodesByFile.get(normalizedFile)?.length ?? 0,
		sameDirFileCount,
		nearestFile: sameStemTwin ?? sameDirSibling,
	};
}

export function computeImpactCascade(
	graph: ReviewGraph,
	changedFile: string,
	moduleGraph?: ModuleGraph | null,
): ImpactCascadeResult {
	const normalizedFile = normalizeMapKey(changedFile);
	const fileNodeId = graph.fileNodes.get(normalizedFile);
	if (!fileNodeId) {
		// #1445: a missing node has two causes that look identical here but mean
		// opposite things — "the graph SHOULD know this file but doesn't" (a real
		// gap) versus "this file's role is excluded from the graph by design"
		// (test files, #260 — every graph-admission chokepoint in builder.ts
		// guards on this exact condition, `detectFileRole(file) === "test"`;
		// reused verbatim here rather than a second role list). A test edit not
		// cascading is expected behavior, not a graph failure, so it must not
		// produce the "review graph was unavailable" advisory that misled agents
		// into distrusting a healthy graph 19% of the time in dogfooding.
		if (isTestRolePath(normalizedFile)) {
			return {
				filePath: normalizedFile,
				changedSymbols: [],
				directImporters: [],
				directCallers: [],
				neighborFiles: [],
				riskFlags: [],
				indeterminate: {
					reason: "excluded_by_role",
					detail:
						"test-role file — excluded from the review graph by design (#260)",
				},
			};
		}
		// #1023: the changed file has no node in the graph — we CANNOT enumerate
		// its dependents, so this empty result is "couldn't compute", NOT "nothing
		// depends on it". Mark it indeterminate so callers surface an honest
		// advisory instead of an all-clear (#533).
		return {
			filePath: normalizedFile,
			changedSymbols: [],
			directImporters: [],
			directCallers: [],
			neighborFiles: [],
			riskFlags: [],
			indeterminate: {
				reason: "missing_node",
				// #1550: the reason alone forced a manual re-derivation on every
				// occurrence. Attach the evidence (log-only — see the type doc).
				diagnostic: describeMissingNode(graph, normalizedFile),
			},
		};
	}

	const changedSymbols = graph.changedSymbolsByFile.get(normalizedFile) ?? [];
	const symbolNodeIds = (
		graph.symbolNodesByFile.get(normalizedFile) ?? []
	).filter((nodeId) => {
		const symbolName = graph.nodes.get(nodeId)?.symbolName;
		return (
			!changedSymbols.length ||
			(symbolName && changedSymbols.includes(symbolName))
		);
	});
	const effectiveSymbolNodeIds =
		symbolNodeIds.length > 0
			? symbolNodeIds
			: (graph.symbolNodesByFile.get(normalizedFile) ?? []);

	// Nearest first, so the caller's cap drops the files farthest away.
	const dependents = importDependents(graph, fileNodeId);
	const importerFiles = dependents.flatMap(
		({ nodeId }) => filePathFromNode(graph, nodeId) ?? [],
	);
	const behindReexport = new Set(
		dependents
			.filter((dependent) => dependent.hops > 0)
			.flatMap(({ nodeId }) => filePathFromNode(graph, nodeId) ?? []),
	);

	let callerFiles = dedupe(
		collectIncomingEdges(graph, effectiveSymbolNodeIds, "calls").flatMap(
			(edge) => filePathFromNode(graph, edge.from) ?? [],
		),
	);
	if (
		callerFiles.length === 0 &&
		changedSymbols.length > 0 &&
		importerFiles.length > 0
	) {
		callerFiles = importerFiles;
	}

	// For non-jsts languages, import/call edges are absent but resolved
	// `references` edges exist. Include them as supplemental neighbors.
	const referenceFiles = dedupe(
		collectIncomingEdges(graph, effectiveSymbolNodeIds, "references").flatMap(
			(edge) => filePathFromNode(graph, edge.from) ?? [],
		),
	);

	let neighborFiles = dedupe([
		...importerFiles,
		...callerFiles,
		...referenceFiles,
	]).filter((candidate) => normalizeMapKey(candidate) !== normalizedFile);
	neighborFiles = [
		...neighborFiles.filter((file) => !behindReexport.has(file)),
		...importerFiles.filter((file) => behindReexport.has(file)),
	];

	// #5055: a reference whose bare name has 2+ definitions (or whose import
	// hint did not narrow it) stays on its `symbol-name:` placeholder, so none
	// of the edge reads above reaches the changed symbol. Those files are not
	// dependents the graph found and not leaves it proved: name them and let the
	// caller decide whether the run can still be called a leaf. The changed file
	// may be among them (its own recursive call); the caller drops it with the
	// other primaries. A qualified placeholder (`symbol-qualified-name:`) is
	// minted only for a receiver class defined in the calling file, so it cannot
	// hide a cross-file dependent and is not read here.
	// #6867: a name imported from a file that cannot pass the changed one on is
	// bound elsewhere.
	const passesOn = new Set([normalizedFile, ...importerFiles]);
	const boundElsewhere = (edge: ReviewGraphEdge): boolean => {
		const hint = edge.metadata?.importHintFile;
		return typeof hint === "string" && !passesOn.has(hint);
	};
	const nameOnlyReferrers = dedupe(
		[
			...new Set([
				// The recorded names include a removed or renamed definition, which
				// has no node left to read a name from; its callers sit on the
				// placeholder it used to resolve to.
				...changedSymbols,
				...effectiveSymbolNodeIds.flatMap(
					(nodeId) => graph.nodes.get(nodeId)?.symbolName ?? [],
				),
			]),
		].flatMap((symbolName) =>
			(
				graph.edgesByTo.get(`${UNRESOLVED_NAME_NODE_PREFIX}${symbolName}`) ?? []
			).flatMap((edge) =>
				boundElsewhere(edge) ? [] : (filePathFromNode(graph, edge.from) ?? []),
			),
		),
	);

	// Module-level downstream expansion for monorepos
	const downstreamModuleFiles: string[] = [];
	if (moduleGraph) {
		const changedModule = findModuleForPath(moduleGraph, normalizedFile);
		if (changedModule) {
			const downstream = getDownstreamModules(moduleGraph, changedModule.name);
			for (const depName of downstream) {
				const depMod = moduleGraph.modules.get(depName);
				if (depMod) {
					// Add representative source files from downstream modules
					downstreamModuleFiles.push(...getModuleSourceFiles(depMod.root));
				}
			}
		}
	}
	if (downstreamModuleFiles.length > 0) {
		// After the importers, whose nearest-first order stays.
		neighborFiles = [
			...new Set([...neighborFiles, ...dedupe(downstreamModuleFiles)]),
		];
	}
	const directImports = dedupe(
		(graph.edgesByFrom.get(fileNodeId) ?? [])
			.filter((edge) => edge.kind === "imports")
			.flatMap((edge) => filePathFromNode(graph, edge.to) ?? []),
	);

	const riskFlags = new Set<string>();
	for (const nodeId of effectiveSymbolNodeIds) {
		const node = graph.nodes.get(nodeId);
		if (!node) continue;
		if (node.exported) riskFlags.add("exported symbol changed");
		const fanout = (graph.edgesByFrom.get(nodeId) ?? []).filter(
			(edge) => edge.kind === "calls",
		).length;
		if (fanout >= 4) riskFlags.add("high fanout");
		const complexity = Number(node.metadata?.cyclomaticComplexity ?? 0);
		if (complexity >= 8) riskFlags.add("high complexity");
		if (node.metadata?.isBoundaryWrapper)
			riskFlags.add("boundary wrapper changed");
	}
	if (importerFiles.some((file) => directImports.includes(file))) {
		riskFlags.add("cycle-adjacent file");
	}

	const riskFlagList = dedupe(riskFlags);
	if (downstreamModuleFiles.length > 0) {
		riskFlagList.push(
			`${downstreamModuleFiles.length} downstream module file(s)`,
		);
	}

	return {
		filePath: normalizedFile,
		changedSymbols,
		directImporters: importerFiles,
		directCallers: callerFiles,
		neighborFiles,
		riskFlags: riskFlagList,
		...(nameOnlyReferrers.length > 0 && { nameOnlyReferrers }),
	};
}
