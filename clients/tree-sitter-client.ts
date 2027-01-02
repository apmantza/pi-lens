/**
 * Tree-sitter Structural Search Client for pi-lens
 *
 * Inspired by pi-lsp-extension's search-engine.ts and pattern-compiler.ts
 * Provides AST-aware structural search with metavariable capture.
 *
 * Uses web-tree-sitter (WASM) for parsing - no native compilation needed.
 *
 * Pattern syntax:
 *   $NAME    - Matches any single AST node, captures as NAME
 *   $$$NAME  - Matches zero or more sibling nodes (variadic)
 *
 * Example:
 *   "console.log($MSG)" matches any console.log call, captures argument as MSG
 *   "function $NAME($$$PARAMS) { $BODY }" matches function declarations
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import {
	getDegradationLedgerGeneration,
	incrementDegradationCount,
	recordDegradation,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import { BoundedFifoMap } from "./bounded-cache.js";
import { withDeadline } from "./deadline-utils.js";
import { positiveIntEnv } from "./env-utils.js";
import { loadWebTreeSitter } from "./deps/web-tree-sitter.js";
import { transientRetryDelayMs } from "./dispatch/runners/utils/availability-policy.js";
import { getProjectIgnoreMatcher, isExcludedDirName } from "./file-utils.js";
import {
	downloadGrammarDetailed,
	fileHasWasmMagic,
	GRAMMAR_LOAD_TIMEOUT_MS,
	GRAMMAR_STALL_MS,
	grammarBlockReason,
	grammarFileSha256,
	isVendoredGrammar,
	LANGUAGE_TO_GRAMMAR,
	pinnedGrammarHash,
	vendoredGrammarRefusal,
	vendoredGrammarsDir,
} from "./grammar-source.js";
import { getPackageRoot, resolvePackagePath } from "./package-root.js";
import { walkUpDirs } from "./path-utils.js";
import { resolveWebTreeSitterPackageDir } from "../scripts/lib/web-tree-sitter-dir.mjs";
import {
	assertInstallAllowed,
	getProjectTrustGeneration,
} from "./project-trust.js";
import { logTreeSitterDiagnostic } from "./tree-sitter-logger.js";
import { notifyUserDegradation } from "./user-notify.js";

const _require = createRequire(import.meta.url);

import {
	createTreeCacheCounters,
	deriveScanTreeCacheCapacity,
	TreeCache,
	type TreeCacheCounters,
	type TreeCacheStats,
} from "./tree-sitter-cache.js";
import { TreeSitterNavigator } from "./tree-sitter-navigator.js";
import {
	evaluatePostFilter,
	type PostFilterEnv,
	type TreeSitterNode,
} from "./tree-sitter-post-filters.js";
import {
	isBundledQueryFile,
	type TreeSitterQuery,
	TreeSitterQueryLoader,
	queriesForLanguage,
} from "./tree-sitter-query-loader.js";

// Hard cap on a single structural-search file walk. Bounds a misrooted scan so
// it can't enumerate an unbounded tree synchronously before result collection
// short-circuits (#262).
const TREE_SITTER_MAX_SCAN_FILES = 20_000;

// Consecutive grammar-load failures after which a batch cache key gives up and
// caches null like any other deterministic failure. Bounds the retry loop when
// a grammar simply never loads, while still letting a transient loadLanguage()
// failure (offline lazy fetch, mid-scan load error) recover on a later scan
// instead of paying the 3.3x per-rule fallback for the process lifetime (#889).
const QUERY_BATCH_MAX_LOAD_FAILURES = 3;

/**
 * Rule fields a combined batch neither compiles nor hands to a result
 * consumer: documentation the loader reads from the YAML, plus `predicates`.
 * RuleCache persists none of them (#5260). The first dispatch in a project
 * builds its batch from the loader's objects, every later one from the cache's
 * projection of the same rules; hashing these fields gave the two different
 * identities and recompiled the batch on the second dispatch. `predicates` is
 * parsed by the loader and read by no code after that: the batch compiles the
 * `query` text, where native `#eq?` predicates live (#5278 review). A field
 * missing from this set is hashed, so a new rule field can only cost a
 * rebuild, never serve a stale batch. A future reader of `predicates` removes
 * it from this set. `runQueriesOnFile`'s two consumers (the dispatch runner and
 * the project scanner) read none of these.
 */
const BATCH_IDENTITY_IGNORED_FIELDS: ReadonlySet<string> = new Set([
	"category",
	"description",
	"tags",
	"cwe",
	"owasp",
	"confidence",
	"predicates",
]);

/**
 * The identity a rule set's combined batch is cached under: a hash of every
 * rule field outside `BATCH_IDENTITY_IGNORED_FIELDS`, in sorted key order so
 * the order a producer wrote the keys in does not matter. It keys on rule
 * CONTENT, not just ids (#878): the batch stores each rule (its message
 * reaches diagnostics) and the compiled patterns, and rule ids are stable
 * across edits. sha256 keeps the key bounded without #889's 32-bit collision
 * risk. The language prefix is added by `getQueryCacheKey`.
 */
function queryBatchIdentity(queryDefs: readonly TreeSitterQuery[]): string {
	const canonical = queryDefs.map((queryDef) => {
		const fields: Array<[string, unknown]> = [];
		for (const [field, value] of Object.entries(queryDef)) {
			if (value === undefined || BATCH_IDENTITY_IGNORED_FIELDS.has(field)) {
				continue;
			}
			fields.push([field, value]);
		}
		return fields.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	});
	return crypto
		.createHash("sha256")
		.update(JSON.stringify(canonical))
		.digest("hex");
}

// --- Type Declarations (local, no import needed) ---

// biome-ignore lint/suspicious/noExplicitAny: Language from web-tree-sitter
type TreeSitterLanguage = any;

interface TreeSitterTree {
	rootNode: TreeSitterNode;
}

interface TreeSitterParserInstance {
	setLanguage: (lang: TreeSitterLanguage) => void;
	parse: (content: string) => TreeSitterTree;
}

// --- Types ---

export interface StructuralMatch {
	file: string;
	line: number;
	column: number;
	matchedText: string;
	/** Tree-sitter node type of the first capture (e.g. "call_expression") */
	nodeType?: string;
	captures: Record<string, string>;
}

export interface TreeSitterParserCounters {
	parserInvocations: number;
	parserDurationMs: number;
	parserFailures: number;
}

export interface TreeSitterParseCacheStats
	extends TreeCacheStats, TreeSitterParserCounters {}

type ParseCacheMeasurement = TreeCacheCounters & TreeSitterParserCounters;

/**
 * Result of a cache-safe parse. `parsed: false` means the grammar/parse was
 * unavailable — distinct from a consumer that legitimately returned null.
 * `wasmTrap` (#3605) means a web-tree-sitter trap cost this input its parse:
 * `retry` after the input's first trap, `charged` once it has trapped twice
 * and is skipped until its content changes.
 */
export type ParsedTreeOutcome<T> =
	| { parsed: true; value: T }
	| { parsed: false; wasmTrap?: WasmTrapState };

export type WasmTrapState = "retry" | "charged";

/** What a trap is charged to (#3605): a file's language and content, or a
 * query's cache key. `key` is its hash, computed on first need.
 *
 * `caller` names who is acting on the input: a consumer of the parsed tree,
 * or none for the parse itself and a query compile. It is not part of the
 * key, so every caller of one content shares one entry and one budget unit
 * (#3678 F5, F6). It only decides which success may decay the entry (F2). */
export interface WasmInput {
	languageId: string;
	source: string;
	key?: string;
	caller?: string;
}

/**
 * The trap-map input a compiled query is charged to (#3605; #3678 F-C). The
 * client's own compile paths and the symbol extractor share this key path, so
 * one always-trapping query source is charged to itself instead of spending
 * the process budget at every extractor init and poisoning the runtime on the
 * fourth (#3678).
 */
export function wasmQueryInput(queryKey: string): WasmInput {
	return { languageId: "query", source: queryKey };
}

const NOT_PARSED: ParsedTreeOutcome<never> = { parsed: false };

interface QueryBatchEntry {
	queryDef: TreeSitterQuery;
	metavars: string[];
	postFilter?: string;
	postFilterParams?: unknown;
}

/**
 * What `compileRawQuery` made of one rule (#5258). A rule that does not compile
 * against this grammar is `incompatible` (it simply does not apply); one lost
 * to a trap or a grammar that would not load is `faulted` (the run is partial).
 */
type RawCompile =
	| {
			compiled: {
				// biome-ignore lint/suspicious/noExplicitAny: compiled web-tree-sitter Query
				query: any;
				metavars: string[];
				postFilter?: string;
				postFilterParams?: unknown;
			};
	  }
	| { skipped: "incompatible" | "faulted" };

/** One run of a rule set on one file: its matches, and whether every rule that applies to the grammar ran to its end. */
export interface CheckedQueryRun {
	matches: Array<{ queryDef: TreeSitterQuery; match: StructuralMatch }>;
	/**
	 * False when a rule was lost to a runtime fault (a compile trap, a matching
	 * error) or no rule ran at all: the matches are real, the absence of others
	 * is not an answer (#5258).
	 */
	complete: boolean;
}

interface QueryBatch {
	// biome-ignore lint/suspicious/noExplicitAny: compiled web-tree-sitter Query
	query: any;
	entries: QueryBatchEntry[];
	/** patternIndex → index into `entries`. */
	ownerOfPattern: number[];
	/** The batch cache key: the rule set's identity for trap decay (#3678 F4). */
	key: string;
	/**
	 * Rules left out of this batch for a runtime reason (a compile trap, a
	 * charged input), not because they do not apply to this grammar (#5258): the
	 * batch's matches are then a partial check.
	 */
	faultedRules: number;
	/** Active scans keep the native query alive after cache invalidation. */
	users: number;
	retired: boolean;
	disposed: boolean;
}

type BatchRules = Pick<
	QueryBatch,
	"entries" | "ownerOfPattern" | "faultedRules"
>;

/** The rules of a batch that compile alone, and what the others were lost to. */
interface ProbedRules extends BatchRules {
	/** One query text per entry, in entry order. */
	sources: string[];
	/** A rule was lost to a wasm trap, so the build must not be cached (#3707). */
	trapped: boolean;
	/** The wasm runtime died while probing. */
	aborted: boolean;
}

function queryBatchEntry(queryDef: TreeSitterQuery): QueryBatchEntry {
	return {
		queryDef,
		metavars: queryDef.metavars ?? [],
		postFilter: queryDef.post_filter,
		postFilterParams: queryDef.post_filter_params,
	};
}

function newQueryBatch(
	key: string,
	// biome-ignore lint/suspicious/noExplicitAny: compiled web-tree-sitter Query
	query: any,
	rules: BatchRules,
): QueryBatch {
	return {
		query,
		entries: rules.entries,
		ownerOfPattern: rules.ownerOfPattern,
		key,
		faultedRules: rules.faultedRules,
		users: 0,
		retired: false,
		disposed: false,
	};
}

/**
 * patternIndex → index of the source it came from, for `sources` joined by one
 * newline. web-tree-sitter reports a pattern's start in UTF-8 bytes.
 */
function patternOwners(
	query: {
		patternCount(): number;
		startIndexForPattern(patternIndex: number): number;
	},
	sources: readonly string[],
): number[] {
	let end = 0;
	const ends = sources.map((source) => {
		end += Buffer.byteLength(source) + 1;
		return end;
	});
	return Array.from({ length: query.patternCount() }, (_, i) => {
		const start = query.startIndexForPattern(i);
		return ends.findIndex((sourceEnd) => start < sourceEnd);
	});
}

/**
 * Consumer leases counted for one in-flight combined build (#4207 F9). A
 * consumer counts here when it joins, because the batch it will scan does not
 * exist yet; the build's publication section moves the count onto `users` in
 * the same synchronous step that makes the batch visible.
 */
interface QueryBatchLease {
	/** Consumers counted at join and not yet moved onto a batch. */
	count: number;
	/** The decided batch, `undefined` until the publication section runs. */
	batch: QueryBatch | null | undefined;
}

/** One registered in-flight combined build per batch cache key. */
interface QueryBatchBuild {
	promise: Promise<QueryBatch | null>;
	lease: QueryBatchLease;
}

interface GrammarDirResolutionDeps {
	resolveAsset: (asset: string) => string | undefined;
	resolvePackage: (specifier: string) => string;
	/** pi-lens's own installed package root — the rung that survives pi's
	 *  temp-dir compile (#20), and the one a hoisted install misses (#3409). */
	packageRoot: () => string;
	cwd: () => string;
}

function createParserCounters(): TreeSitterParserCounters {
	return {
		parserInvocations: 0,
		parserDurationMs: 0,
		parserFailures: 0,
	};
}

/**
 * Where a runtime grammar fetch failed (#3409). Reported in the durable
 * `tree-sitter.log` record and used to pick the remedy the user is given:
 * "nowhere to write" and "cannot write there" are neither download failures
 * nor package-manager build-script gaps, which is all the message used to name.
 * `load-timed-out` (#4224) is the same idea one step later: the file was
 * fetched and vouched for, and `Language.load` on it hung, which no download
 * remedy fixes.
 */
type GrammarFetchFailureCause =
	| "write-dir-unresolvable"
	| "write-dir-unwritable"
	| "download-failed"
	| "load-timed-out";

/**
 * `withDeadline` rejects with this EXACT message (`clients/deadline-utils.ts`)
 * only when its own timer wins the race, so it is the one rejection that means
 * the load was abandoned and may still settle. Mirrors `isPullTimeoutError`
 * (#1713) and `isNavTimeoutError` (#1716) in `clients/lsp/client.ts`.
 */
function isGrammarLoadTimeout(err: unknown): boolean {
	return (
		err instanceof Error &&
		err.message === `Timeout after ${GRAMMAR_LOAD_TIMEOUT_MS}ms`
	);
}

/**
 * The errno that blocks writing into `dir`, or undefined when a write can be
 * attempted (#3409). The directory itself need not exist yet — the lazy fetch
 * creates it — so the nearest EXISTING ancestor is what gets probed.
 */
function grammarWriteBlockedReason(dir: string): string | undefined {
	// #4689 item 6 (batch 7): the nearest directory that exists, on the walk
	// that climbs the DIR's path identity. A hand-rolled `path.dirname` chain
	// over the caller's spelling compares ancestors the kernel does not
	// necessarily open for this directory; `walkUpDirs` answers each candidate
	// already on the identity axis, and the first one on disk is the one whose
	// writability decides.
	for (const candidate of walkUpDirs(dir)) {
		if (!fs.existsSync(candidate)) continue;
		try {
			fs.accessSync(candidate, fs.constants.W_OK);
			return undefined;
		} catch (err) {
			return (err as { code?: string })?.code ?? "EACCES";
		}
	}
	return "ENOENT";
}

/**
 * `size:mtimeMs` identity for a grammar candidate, or undefined when the path
 * is absent or not a regular file. Doubles as the existence check on the
 * resolve path and as the invalidation key for the verified-preamble memo
 * (#1548) — `size` + `mtimeMs` is the codebase's standard cheap stamp.
 */
function grammarFileStamp(filePath: string): string | undefined {
	try {
		const stat = fs.statSync(filePath);
		return stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : undefined;
	} catch {
		return undefined;
	}
}

/** The loader's unresolved-import stub error (#3996); see the classifier. */
const UNRESOLVED_IMPORT_MESSAGE = "resolved is not a function";

/**
 * V8's messages for the three traps the #3605 log shows, as a fallback for
 * one rewrapped on a plain `Error`. The `instanceof` check below is the
 * primary test: any other trap (`unreachable`, `divide by zero`, ...) is
 * classified only while it is still a `WebAssembly.RuntimeError`.
 */
const WASM_TRAP_MESSAGES = [
	"memory access out of bounds",
	"table index is out of bounds",
	"null function or function signature mismatch",
];

/**
 * The one classification seam for a failure thrown out of web-tree-sitter
 * (#3605). `abort`: Emscripten `abort()` — the runtime is dead. It is also a
 * `WebAssembly.RuntimeError`, so the message is tested first. `trap`: a wasm
 * runtime trap — the runtime lives on, but its heap may be damaged.
 * `undefined`: not a wasm failure.
 */
export function classifyTreeSitterWasmError(
	thrown: unknown,
): "abort" | "trap" | undefined {
	const message = thrown instanceof Error ? thrown.message : String(thrown);
	if (message.includes("Aborted") || message.includes("abort()")) {
		return "abort";
	}
	// `WebAssembly` is a runtime global the build's `lib` does not declare.
	// SAFETY: every supported Node runtime defines `WebAssembly` with a
	// `RuntimeError` constructor; the cast only names that global for the
	// `instanceof` check below and reads nothing else from it.
	const { WebAssembly } = globalThis as unknown as {
		WebAssembly: { RuntimeError: new () => Error };
	};
	if (thrown instanceof WebAssembly.RuntimeError) return "trap";
	// #3996: a grammar that imports a libc symbol web-tree-sitter's main module
	// does not export (the tree-sitter-wasms@0.1.13 bash wasm imports
	// `isalpha`) gets an unresolved-import stub from the emscripten loader
	// (`resolved(...args)` in tree-sitter.js `resolveSymbol`). Calling it throws
	// a plain TypeError out of wasm mid-call, with the same damage as a trap.
	// Exact message and class only: a bare "is not a function" is a JS bug.
	if (thrown instanceof TypeError && message === UNRESOLVED_IMPORT_MESSAGE) {
		return "trap";
	}
	return WASM_TRAP_MESSAGES.some((trap) => message.includes(trap))
		? "trap"
		: undefined;
}

/**
 * Traps a process absorbs before it is treated as an abort (#3605). A trap
 * recycles the parsers and the tree cache. Web-tree-sitter keeps one wasm
 * instance per process, so nothing short of a restart resets its heap; a trap
 * that keeps recurring means that heap is damaged.
 */
export const WASM_TRAP_BUDGET = 3;

/** Distinct scanner traps before retiring one grammar (#4010). */
export const GRAMMAR_TRAP_LATCH_THRESHOLD = WASM_TRAP_BUDGET - 1;

/**
 * Positively-identified RESOLUTION-failure codes for a dynamic `import()`:
 * the specifier couldn't be found/resolved, or a transient fs error hit
 * before `import()` got as far as evaluating the target module. All of
 * these recover once whatever was missing/busy appears — they say nothing
 * durable about the module itself (mirrors the errno allowlist in
 * clients/dispatch/runners/ast-grep-napi.ts's `classifyAstGrepLoadFailure`,
 * kept local here rather than shared because that file is owned by an
 * in-flight PR, #1701, at the time of writing).
 */
const RESOLUTION_ERROR_CODES = new Set([
	"ERR_MODULE_NOT_FOUND",
	"MODULE_NOT_FOUND",
	"ERR_INVALID_MODULE_SPECIFIER",
	"ERR_UNSUPPORTED_DIR_IMPORT",
	"ENOENT",
	"EMFILE",
	"EBUSY",
	"EAGAIN",
	"EPERM",
	"ETXTBSY",
]);

/** Walk an error's `.cause` chain, collecting every `code` seen along the
 * way — a resolution failure's `code` can be wrapped in a cause rather than
 * sitting on the top-level thrown Error. */
function collectErrorCodes(err: unknown): string[] {
	const codes: string[] = [];
	let current: unknown = err;
	const seen = new Set<unknown>();
	while (current instanceof Error && !seen.has(current)) {
		seen.add(current);
		const code = (current as Error & { code?: unknown }).code;
		if (typeof code === "string") codes.push(code);
		current = (current as Error & { cause?: unknown }).cause;
	}
	return codes;
}

/**
 * Classify a `loadWebTreeSitter()` rejection (#1592). RESOLUTION failures
 * (a positively-identified code above) are recoverable: the module gets a
 * fresh `import()` attempt on the very next `init()` call, same as before
 * this fix, because whatever blocked resolution can plausibly clear on its
 * own. Everything else is treated as EVALUATION-shaped and latches — an
 * unrecognized error is far more likely to be the target module's own
 * top-level code throwing (which Node's ESM loader then memoizes as a
 * permanently-rejected module record for that URL) than an unclassified
 * resolution hiccup, so "unknown" defaults to the case a retry cannot fix.
 */
function classifyWebTreeSitterLoadFailure(
	err: unknown,
): "resolution" | "evaluation" {
	const codes = collectErrorCodes(err);
	return codes.some((code) => RESOLUTION_ERROR_CODES.has(code))
		? "resolution"
		: "evaluation";
}

// --- Parser Manager ---

export class TreeSitterClient {
	private initialized = false;
	private initPromise: Promise<boolean> | null = null;
	/**
	 * Set when `loadWebTreeSitter()` itself rejects with an EVALUATION-shaped
	 * error (#1592, review round 2 F1/F2) — `classifyWebTreeSitterLoadFailure`
	 * above draws that line. That call is a dynamic `import()` of a fixed
	 * resolved URL, and Node's ESM loader permanently memoizes a module
	 * record that threw during evaluation — a later `import()` of the SAME
	 * URL from a later `init()` call would just replay the cached rejection,
	 * not re-attempt the load. Without this latch, every `withTreeSitterRoot()`
	 * call (one per file parse) would re-invoke `init()`, see `initPromise`
	 * cleared by the previous attempt's `finally`, and dynamically re-import —
	 * a dead retry on the hot path. A RESOLUTION-shaped rejection does NOT
	 * set this: it leaves `initPromise` cleared as before, so the next
	 * `init()` call retries for real, because that class of failure can
	 * plausibly clear before the next call arrives.
	 *
	 * SESSION-scoped, not process-lifetime (round 2 F2, the #1567/#1575
	 * `sgSessionHold` precedent): re-armed by `resetLoadStateForSession()`,
	 * wired into `resetDispatchBaselines()` via `tree-sitter-shared.ts`'s
	 * `resetTreeSitterClientLoadState()`. Re-arming does not guarantee the
	 * next attempt succeeds — if the process itself didn't restart between
	 * sessions, Node's module cache is unchanged and the replay will just
	 * fail fast again — but it gives a fresh degradation record for the new
	 * session (the ledger's own `onceKeys` are cleared at session_start too)
	 * instead of silently reusing a stale verdict forever, and it does let a
	 * genuinely fixed install (process WAS restarted) recover.
	 *
	 * Distinct from `wasmAborted`, which stays process-lifetime and is
	 * deliberately NOT included in the session reset: that flag means the
	 * Emscripten WASM heap itself aborted mid-use — a runtime that DID load
	 * and then corrupted its own memory. Reusing that heap after a "session"
	 * boundary that isn't an actual process restart is not a retry, it's
	 * operating on data already documented (tree-sitter-shared.ts) as
	 * requiring a real restart to recover. `webTreeSitterLoadFailed` only
	 * ever covers a runtime that never loaded in the first place, so nothing
	 * corrupted survives a re-arm.
	 */
	private webTreeSitterLoadFailed = false;
	private languages: Map<string, TreeSitterLanguage> = new Map();
	private parsers: Map<string, TreeSitterParserInstance> = new Map();
	private treeCache: TreeCache;
	private postFilterEnv: PostFilterEnv = {
		navigator: new TreeSitterNavigator(),
		reportFailure: (postFilter, reason) =>
			this.reportPostFilterFailure(postFilter, reason),
		reportMissing: (postFilter) => this.reportMissingPostFilter(postFilter),
		reportWasmAbort: (thrown) => this.reportWasmAbort(thrown),
	};
	private grammarsDir: string;
	/** In-flight lazy grammar fetches, keyed by wasm filename. Evicted on
	 * settle (#1536) — a rejected/false attempt must not be remembered as the
	 * permanent answer for the session; only concurrent demands during the
	 * SAME probe share it. */
	private grammarEnsurePromises = new Map<string, Promise<boolean>>();
	/** Epoch ms before which a failed grammar download is not retried
	 * (#1536). A transient download failure — offline, DNS hiccup, CDN blip —
	 * says nothing durable about the grammar, so it gets a bounded cooldown
	 * (the `transientRetryDelayMs` shape from availability-policy.ts) instead
	 * of latching for the process lifetime. */
	private grammarRetryAtMs = new Map<string, number>();
	/** Instance field so a test can shorten it without waiting out the real bound. */
	private grammarStallMs = GRAMMAR_STALL_MS;
	/**
	 * Grammar path → the `size:mtimeMs` stamp at which its wasm preamble was
	 * verified (#1548). A POSITIVE-only memo, so the steady-state resolve costs
	 * one `stat` (which the old `existsSync` already paid) and re-reads the
	 * header only when the stamp moves. Stamped rather than a bare `Set`
	 * because a memo that never expires is defect-shape 6: the file it vouches
	 * for can be replaced under it. Failures are deliberately NOT memoized — a
	 * poisoned path must be re-examined on the next resolve so a successful
	 * re-download over it is picked up immediately.
	 */
	private verifiedGrammarPaths = new Map<string, string>();
	/**
	 * Grammar path → the `size:mtimeMs` stamp at which `Language.load` failed
	 * on it despite passing the wasm-preamble check (#1564) — e.g. a truncated
	 * download whose first four bytes are a genuine `\0asm` preamble but whose
	 * body decodes short ("Code section extends past end of the module"). The
	 * preamble check alone can't see this; only a real decode attempt can.
	 * `resolveGrammarFile` treats a path recorded here (at the SAME stamp) as
	 * absent, so the next demand re-fetches instead of reusing the same broken
	 * file forever. Stamped so a fresh download (new mtime) is re-examined
	 * rather than permanently distrusted — same shape as `verifiedGrammarPaths`.
	 */
	private decodeFailedGrammarPaths = new Map<string, string>();
	/**
	 * Grammar path → the `size:mtimeMs` stamp at which its bytes were verified
	 * to match the CURRENTLY PINNED sha256 manifest (#1760). Positive-only,
	 * same discipline as `verifiedGrammarPaths`: the hash is computed once per
	 * stamp (not per parse), and a stamp change — a fresh download — forces a
	 * re-check rather than trusting a memo made for different bytes.
	 */
	private verifiedGrammarVersionAt = new Map<string, string>();
	/**
	 * Grammar path → the `size:mtimeMs` stamp at which it was found to no
	 * longer match the pinned manifest hash — a version bump
	 * (`TREE_SITTER_WASMS_VERSION`, or a `SOURCE_OVERRIDES` entry), or on-disk
	 * corruption (#1760). `resolveGrammarFile` treats a path recorded here (at
	 * the SAME stamp) as absent, exactly like `decodeFailedGrammarPaths`, so
	 * the next demand re-fetches instead of serving the stale/corrupt file for
	 * the rest of the process's life. A fresh download (new stamp) is
	 * re-examined rather than permanently distrusted.
	 */
	private staleGrammarVersionAt = new Map<string, string>();
	/**
	 * Paths already reported as version-stale THIS SESSION, to log/record them
	 * once each (#1801 review F1). Deliberately separate from
	 * `staleGrammarVersionAt`: that map is a pure hash-verdict memo whose whole
	 * point is to persist for the process's life (re-hashing an unchanged file
	 * is exactly what it exists to avoid), so it must never double as a report
	 * gate — a gate riding on process-lifetime state can't re-arm at a session
	 * boundary. Cleared in `refreshGrammarSessionLatches`, mirroring
	 * `poisonedGrammarPaths`.
	 */
	private staleReportedGrammarPaths = new Set<string>();
	/** Paths already reported as non-wasm, to log/record them once each. */
	private poisonedGrammarPaths = new Set<string>();
	/** Consecutive download failures per grammar, for the exponential
	 * cooldown; reset on success. */
	private grammarFailureAttempts = new Map<string, number>();
	/**
	 * Retry delay (ms) last SHOWN to the user for this grammar, or `-1` for a
	 * durable (non-retryable) failure already announced. The cooldown lets
	 * the ensure loop retry silently in the background — only the delay's
	 * FIRST appearance, and any later escalation the user was never told
	 * about, needs to interrupt them (#1536 review F6): a fresh 30s cooldown
	 * re-notifies the same as an escalated 300s one once it's a genuinely new
	 * number, but two consecutive 30s cooldowns (identical, nothing new to
	 * say) do not. Absence means "not yet notified this streak."
	 *
	 * Session-scoped (#1536 review F5): cleared whenever the degradation
	 * ledger's own generation moves past `grammarNotificationsLedgerGen`,
	 * mirroring `trustBlockedGrammarNotifications` below — a lazy
	 * compare-at-use-time against a monotonic counter, not a listener. Tied to
	 * the LEDGER's generation (bumped by `resetDegradationLedger`, which
	 * `handleSessionStart` calls first thing) rather than trust, since this
	 * is a session boundary, not a trust transition.
	 */
	private grammarLastNotifiedDelayMs = new Map<string, number>();
	private grammarNotificationsLedgerGen = getDegradationLedgerGeneration();
	private trustBlockedGrammarNotifications = new Set<string>();
	private trustNotificationsGeneration = getProjectTrustGeneration();
	// biome-ignore lint/suspicious/noExplicitAny: Optional dependency loaded dynamically
	private ParserClass: any = null;
	// biome-ignore lint/suspicious/noExplicitAny: Language loader from module
	private LanguageLoader: any = null;
	// Declared BEFORE the two caches below: a static read by an instance field
	// initializer must already be initialized (TS2729).
	private static readonly QUERY_CACHE_MAX_ENTRIES = 256;
	private static readonly QUERY_BATCH_CACHE_MAX_ENTRIES = 256;
	// biome-ignore lint/suspicious/noExplicitAny: Compiled query cache by language+pattern hash
	// BoundedFifoMap, not BoundedLruCache: recency here is refreshed by this
	// class's own explicit delete+set on both the read and the write path (see
	// cacheQuery and the two lookup sites) — exactly the raw-`Map` discipline
	// the FIFO map documents. A get() that promoted on its own would change
	// which entry eviction targets (#2442 review F5/F7).
	private queryCache = new BoundedFifoMap<string, any>(
		TreeSitterClient.QUERY_CACHE_MAX_ENTRIES,
	);
	/** Combined multi-rule queries by language + rule-set identity (null = don't retry). */
	private queryBatchCache = new BoundedFifoMap<string, QueryBatch | null>(
		TreeSitterClient.QUERY_BATCH_CACHE_MAX_ENTRIES,
	);
	/** Concurrent callers share one native batch build per cache key. */
	private queryBatchBuilds = new Map<string, QueryBatchBuild>();
	/** Advances whenever a successful query input heal can invalidate a build. */
	private queryBatchHealEpoch = 0;
	/** Raw and batch cache keys represented by each bounded entry (#3834). */
	private queryBatchInputs = new Map<string, Set<string>>();
	private queryCacheCap(): number {
		return positiveIntEnv(
			"PI_LENS_TREE_SITTER_QUERY_CACHE_CAP",
			TreeSitterClient.QUERY_CACHE_MAX_ENTRIES,
		);
	}

	private queryBatchCacheCap(): number {
		return positiveIntEnv(
			"PI_LENS_TREE_SITTER_QUERY_BATCH_CACHE_CAP",
			TreeSitterClient.QUERY_BATCH_CACHE_MAX_ENTRIES,
		);
	}

	// biome-ignore lint/suspicious/noExplicitAny: compiled query objects
	private cacheQuery(key: string, value: any): void {
		this.queryCache.delete(key); // write-refresh: this write is the newest
		// The cap is env-readable, so re-apply it before every write — a raised
		// or lowered ceiling has to take effect on the next insert, not on the
		// next restart. Both calls hand back the dropped [key, value] pairs so
		// the evicted compiled query's native handle is still freed (#2442
		// review F5/F7 — this is why set() returns the VALUE, not just the key).
		const evicted = this.queryCache.setMaxEntries(this.queryCacheCap());
		evicted.push(...this.queryCache.set(key, value));
		for (const [, dropped] of evicted) dropped?.query?.delete?.();
	}

	private cacheQueryBatch(
		key: string,
		value: QueryBatch | null,
		inputKeys: Iterable<string> = [],
	): void {
		const replaced = this.queryBatchCache.get(key);
		this.queryBatchCache.delete(key);
		if (replaced) this.retireQueryBatch(replaced);
		const evicted = this.queryBatchCache.setMaxEntries(
			this.queryBatchCacheCap(),
		);
		evicted.push(...this.queryBatchCache.set(key, value));
		for (const [evictedKey] of evicted)
			this.queryBatchInputs.delete(evictedKey);
		this.queryBatchInputs.set(key, new Set(inputKeys));
		for (const [, dropped] of evicted) this.retireQueryBatch(dropped);
	}

	private disposeQueryBatch(batch: QueryBatch): void {
		if (batch.disposed) return;
		batch.disposed = true;
		batch.query?.delete?.();
	}

	private retireQueryBatch(batch: QueryBatch | null): void {
		if (!batch) return;
		batch.retired = true;
		if (batch.users === 0) {
			this.disposeQueryBatch(batch);
		} else {
			incrementDegradationCount({
				kind: "wasm-query-batch-disposal-deferred",
				subject: "web-tree-sitter",
				reason: "deferred batch disposal while a scan is active",
			});
		}
	}

	private retainQueryBatch(batch: QueryBatch): void {
		batch.users++;
	}

	private releaseQueryBatch(batch: QueryBatch): void {
		batch.users--;
		if (batch.retired && batch.users === 0) this.disposeQueryBatch(batch);
	}

	/**
	 * Move the leases counted at join onto the batch they were built for, and
	 * mark the build decided (#4207 F9). Runs in the same synchronous section
	 * that publishes the batch, so a batch is never visible to a heal without
	 * its consumers' leases: the heal then defers disposal to the last release
	 * instead of deleting the native Query under scans that are about to run it
	 * and silently report zero findings. A later joiner reads `lease.batch` and
	 * retains directly, because the counter is drained.
	 */
	private takeQueryBatchLeases(
		lease: QueryBatchLease,
		batch: QueryBatch | null,
	): QueryBatch | null {
		lease.batch = batch;
		if (!batch) return null;
		batch.users += lease.count;
		lease.count = 0;
		return batch;
	}
	/** Consecutive grammar-load failures per batch key — bounds load retries (#889). */
	private queryBatchLoadFailures = new Map<string, number>();
	private queryLoader = new TreeSitterQueryLoader();
	private verbose: boolean;
	private parserCounters = createParserCounters();
	private parseCacheMeasurement =
		new AsyncLocalStorage<ParseCacheMeasurement>();
	private activeMeasurements = 0;
	private onWasmAbort: (() => void) | undefined;
	private wasmAborted = false;
	/** Traps absorbed so far. Process-lifetime like `wasmAborted`: the heap
	 * outlives sessions, so no session reset may re-arm it (#3605). */
	private wasmTraps = 0;
	/** Traps already counted, so one that passes two report sites (the
	 * extractor's `queryMatches`, then `parseFileAndUse`) costs one unit. */
	private reportedTraps = new WeakSet<object>();
	/** Traps per input (#3605). An input's first trap spends budget; its second
	 * charges the input, which is then skipped until its content changes. Only
	 * a trap that spends budget (or escalates) adds an entry, so the map never
	 * holds more than `WASM_TRAP_BUDGET + 1`. */
	private trappedInputs = new Map<
		string,
		{ traps: number; by: string | undefined; source?: string | undefined }
	>();
	/** Distinct input keys that trapped (first trap) and have not healed, by
	 * language. Process-lifetime. A key enters only on a trap, a first trap
	 * spends budget, and the budget aborts the process after `WASM_TRAP_BUDGET + 1`
	 * of them, so at most that many keys exist across all languages. */
	private grammarTrapInputs = new Map<string, Set<string>>();
	/** Grammars retired for the process after repeated scanner traps. */
	private retiredGrammars = new Map<string, string>();
	/** The input `parseFileAndUse` is consuming. That region is synchronous, so
	 * a report nested in it (the extractor's `queryMatches`) is charged to it. */
	private activeWasmInput: WasmInput | undefined;
	private readonly grammarDirResolutionDeps: GrammarDirResolutionDeps;

	constructor(
		verbose = false,
		onWasmAbort?: () => void,
		grammarDirResolutionDeps?: GrammarDirResolutionDeps,
	) {
		this.grammarDirResolutionDeps = grammarDirResolutionDeps ?? {
			resolveAsset: (asset) => this.resolveWebTreeSitterAsset(asset),
			resolvePackage: (specifier) => _require.resolve(specifier),
			packageRoot: () => getPackageRoot(import.meta.url),
			cwd: () => process.cwd(),
		};
		this.grammarsDir = this.findGrammarsDir();
		this.verbose = verbose;
		this.onWasmAbort = onWasmAbort;
		this.treeCache = new TreeCache(
			50,
			verbose,
			4096,
			(key, amount) => {
				const measurement = this.parseCacheMeasurement.getStore();
				if (measurement) measurement[key] += amount;
			},
			(error) => this.reportWasmAbort(error),
		);
	}

	private recordParserCounter(
		key: keyof TreeSitterParserCounters,
		amount = 1,
	): void {
		this.parserCounters[key] += amount;
		const measurement = this.parseCacheMeasurement.getStore();
		if (measurement) measurement[key] += amount;
	}

	/**
	 * True when the wasm runtime is dead: `error` is an abort, or the trap past
	 * {@link WASM_TRAP_BUDGET}. Either poisons the process. A trap within the
	 * budget recycles the parsers and the tree cache, is counted, and returns
	 * false, so each caller keeps its own non-fatal path (#3605). A trap on an
	 * `input` that has trapped before is charged to that input instead: no
	 * budget, no recycle.
	 */
	reportWasmAbort(
		thrown: unknown,
		input: WasmInput | undefined = this.activeWasmInput,
	): boolean {
		const failure = classifyTreeSitterWasmError(thrown);
		if (!failure) return false;
		const message = thrown instanceof Error ? thrown.message : String(thrown);
		if (failure === "trap") {
			if (typeof thrown === "object" && thrown !== null) {
				if (this.reportedTraps.has(thrown)) return this.wasmAborted;
				this.reportedTraps.add(thrown);
			}
			if (input) {
				const key = this.wasmInputKey(input);
				this.countGrammarTrapInput(input.languageId, key);
				const entry = this.trappedInputs.get(key);
				if (entry) {
					entry.traps++;
					// A second trap on one input is that input's fault, not the
					// heap's: charge it, and spend no budget (#3605).
					incrementDegradationCount({
						kind: "wasm-trap",
						subject: "web-tree-sitter",
						reason: `input charged: ${message}`,
					});
					return false;
				}
				this.trappedInputs.set(key, {
					traps: 1,
					by: input.caller,
					source: input.languageId === "query" ? input.source : undefined,
				});
			}
			if (++this.wasmTraps <= WASM_TRAP_BUDGET) {
				incrementDegradationCount({
					kind: "wasm-trap",
					subject: "web-tree-sitter",
					reason: message,
				});
				// Dropped, not deleted: a caller may hold a parser across the await
				// in `parseFileAndUse`. The leak is at most one parser per language
				// per trap, and the budget caps the traps.
				this.parsers.clear();
				this.treeCache.clear();
				return false;
			}
		}
		if (!this.wasmAborted) {
			this.wasmAborted = true;
			recordDegradation({
				kind: "wasm-abort",
				subject: "web-tree-sitter",
				reason:
					failure === "trap"
						? `${WASM_TRAP_BUDGET} wasm traps absorbed, next one: ${message}`
						: message,
			});
			this.onWasmAbort?.();
		}
		return true;
	}

	/**
	 * Count `key` as a distinct trapping input of `languageId`'s grammar and
	 * retire the grammar at {@link GRAMMAR_TRAP_LATCH_THRESHOLD} of them (#4010).
	 * The first trap of an input is what counts: most surfaces parse fresh bytes
	 * per edit, so waiting for a retry would let distinct bad files spend the
	 * whole budget first. A repeat trap of one input adds nothing (set), and
	 * `clearWasmInput` removes the key when the trapper's own parse succeeds.
	 */
	private countGrammarTrapInput(languageId: string, key: string): void {
		const grammarFile = LANGUAGE_TO_GRAMMAR[languageId];
		if (!grammarFile) return;
		let inputs = this.grammarTrapInputs.get(languageId);
		if (!inputs) this.grammarTrapInputs.set(languageId, (inputs = new Set()));
		inputs.add(key);
		if (inputs.size >= GRAMMAR_TRAP_LATCH_THRESHOLD) {
			this.retiredGrammars.set(languageId, grammarFile);
			this.recordGrammarBlocked(grammarFile);
		}
	}

	private wasmInputKey(input: WasmInput): string {
		input.key ??= crypto
			.createHash("sha256")
			.update(input.languageId)
			.update("\0")
			.update(input.source)
			.digest("hex");
		return input.key;
	}

	/** Traps charged to `input` so far; no hash while nothing has trapped. */
	private wasmInputTraps(input: WasmInput | undefined): number {
		if (!input || this.trappedInputs.size === 0) return 0;
		return this.trappedInputs.get(this.wasmInputKey(input))?.traps ?? 0;
	}

	/**
	 * Forget `input`'s trap entry after it parsed or compiled successfully
	 * (#3678 F-A). A trap can be a one-off on an otherwise healthy input, so a
	 * stale entry would let the next one-off trap charge the input and skip it
	 * for the rest of the process. The hash is already computed on this path,
	 * and the map is non-empty; the process budget still bounds trap absorption.
	 * Only a success by the entry's first trapper decays it (#3678 F2, F4): a
	 * healthy consumer says nothing about another consumer's trap.
	 */
	clearWasmInput(
		input: WasmInput | undefined,
		internalBatchHeal = false,
	): void {
		if (!input || this.trappedInputs.size === 0) return;
		const key = this.wasmInputKey(input);
		const entry = this.trappedInputs.get(key);
		const source = entry?.source;
		if (entry?.by === input.caller) {
			this.trappedInputs.delete(key);
			this.grammarTrapInputs.get(input.languageId)?.delete(key);
			if (!internalBatchHeal) this.queryBatchHealEpoch++;
			// A batch that skipped this input (or cached null after it was charged)
			// is no longer equivalent to a clean rebuild. Invalidate it before the
			// healed entry becomes observable (#3834).
			for (const [batchKey, batch] of this.queryBatchCache) {
				const inputs = this.queryBatchInputs.get(batchKey);
				if (!source || !inputs?.has(source)) continue;
				this.queryBatchCache.delete(batchKey);
				this.queryBatchInputs.delete(batchKey);
				this.retireQueryBatch(batch);
			}
		}
	}

	/** The not-parsed outcome for `thrown` on `input` (#3605). */
	private notParsed(
		thrown: unknown,
		input: WasmInput | undefined,
	): ParsedTreeOutcome<never> {
		if (!input || classifyTreeSitterWasmError(thrown) !== "trap") {
			return NOT_PARSED;
		}
		return {
			parsed: false,
			wasmTrap: this.wasmInputTraps(input) > 1 ? "charged" : "retry",
		};
	}

	/**
	 * O(1) runtime footprint counters (#1123 item 2 memory attribution): every
	 * field is a `Map.size` read, never an iteration over the maps' contents.
	 * `wasmMemoryBytes` is deliberately NOT included here — web-tree-sitter
	 * 0.25.10's Emscripten `Module` (which owns the WASM linear memory /
	 * `HEAPU8.buffer`) is a private closure variable in the package's
	 * `bindings.ts` and is not exposed through any public export (`Parser`,
	 * `Language`, `Query`, ...); reaching it would require either reflecting
	 * into the package's internal module state (brittle across web-tree-sitter
	 * versions/bundling) or overriding Emscripten's `wasmMemory` module option
	 * at `Parser.init()` time with a hand-constructed `WebAssembly.Memory`
	 * matching the library's own default page-count math (risks a memory-import
	 * mismatch that would break ALL structural analysis, for an
	 * observability-only feature). `process.memoryUsage().arrayBuffers` is the
	 * process-wide proxy used instead (WASM linear memory backs an ArrayBuffer,
	 * so it is included there) — see clients/memory-sampler.ts.
	 */
	getRuntimeStats(): {
		languagesLoaded: number;
		parsersLoaded: number;
		queryCacheSize: number;
		queryBatchCacheSize: number;
	} {
		return {
			languagesLoaded: this.languages.size,
			parsersLoaded: this.parsers.size,
			queryCacheSize: this.queryCache.size,
			queryBatchCacheSize: this.queryBatchCache.size,
		};
	}

	getParseCacheStats(): TreeSitterParseCacheStats {
		return {
			...this.treeCache.getStats(),
			...this.parserCounters,
		};
	}

	/**
	 * Grow the tree cache to span a full-project scan's working set (#1715).
	 * The interactive default (50 entries) can't hold a mid/large project's
	 * file count, so a second scan re-parses everything the first scan's LRU
	 * evicted — live dogfood evidence showed every miss on a second 110-file
	 * scan was a `capacityMisses` one. Bounded by
	 * `TREE_CACHE_SCAN_CAPACITY_CEILING` (see `deriveScanTreeCacheCapacity`'s
	 * heap-cost note) and monotonic — a smaller scan never shrinks a capacity
	 * an earlier, larger one already grew.
	 */
	ensureTreeCacheCapacity(fileCount: number): void {
		this.treeCache.setMaxSize(
			deriveScanTreeCacheCapacity(fileCount, this.treeCache.getMaxSize()),
		);
	}

	async withParseCacheMeasurement<T>(
		work: () => Promise<T>,
		onComplete: (stats: TreeSitterParseCacheStats) => void,
	): Promise<T> {
		const measurement: ParseCacheMeasurement = {
			...createTreeCacheCounters(),
			...createParserCounters(),
		};
		this.activeMeasurements++;
		try {
			return await this.parseCacheMeasurement.run(measurement, async () => {
				try {
					return await work();
				} finally {
					const cacheStats = this.treeCache.getStats();
					try {
						onComplete({
							...cacheStats,
							...measurement,
							misses: measurement.lookups - measurement.hits,
						});
					} catch {
						// Telemetry must not fail the measured work.
					}
				}
			});
		} finally {
			// On Node 22 an active AsyncLocalStorage keeps an async_hooks init hook
			// enabled for every promise in the process, so release it once the last
			// overlapping measurement is done rather than taxing the whole session.
			if (--this.activeMeasurements === 0) this.parseCacheMeasurement.disable();
		}
	}

	/** Debug logging helper */
	private dbg(msg: string): void {
		if (this.verbose) {
			// #1333: verbose gating is preserved, but the SINK is tree-sitter.log —
			// a raw write would corrupt pi's frame the moment verbose is enabled.
			logTreeSitterDiagnostic({
				subsystem: "tree-sitter-client",
				level: "debug",
				message: msg,
			});
		}
	}

	/**
	 * web-tree-sitter's installed package directory, through the one shared
	 * ladder in `scripts/lib/web-tree-sitter-dir.mjs` (#3409). Routed through
	 * `grammarDirResolutionDeps` so the resolver context — the thing that
	 * differs on a compiled host — stays the injected seam (#2112/#2136).
	 */
	private webTreeSitterPackageDir(): string | undefined {
		return resolveWebTreeSitterPackageDir({
			resolve: (specifier) =>
				this.grammarDirResolutionDeps.resolvePackage(specifier),
			packageRoot: () => this.grammarDirResolutionDeps.packageRoot(),
			cwd: () => this.grammarDirResolutionDeps.cwd(),
		});
	}

	/**
	 * Resolve a web-tree-sitter asset path:
	 * 1. the asset's own subpath, authoritative when the package `exports` it
	 *    (`tree-sitter.wasm` is exported; `grammars` is NOT in 0.25.10, so this
	 *    rung is dead for the grammars dir — #3409's second symptom);
	 * 2. the asset inside the package directory the shared ladder resolves. That
	 *    ladder's own last two rungs are the package-root walk (#20, for pi's
	 *    temp-dir compile) and the cwd fallback this method used to spell out.
	 */
	private resolveWebTreeSitterAsset(asset: string): string | undefined {
		try {
			const resolved = this.grammarDirResolutionDeps.resolvePackage(
				`web-tree-sitter/${asset}`,
			);
			if (fs.existsSync(resolved)) return resolved;
		} catch {
			/* fall through */
		}

		const pkgDir = this.webTreeSitterPackageDir();
		if (pkgDir) {
			const candidate = path.join(pkgDir, asset);
			if (fs.existsSync(candidate)) return candidate;
		}

		return undefined;
	}

	/**
	 * The `grammars/` dir bundled inside the pi-lens package (the core grammars
	 * shipped in the tarball, so common languages parse offline on every package
	 * manager). Resolved from the package root; cached. Absent in a source
	 * checkout where `prepare` hasn't populated it.
	 */
	private _bundledGrammarsDir?: string;
	private bundledGrammarsDir(): string | undefined {
		// Cache only a positive hit; keep re-checking until it exists (prepare may
		// not have populated it yet at first probe).
		if (this._bundledGrammarsDir) return this._bundledGrammarsDir;
		try {
			const dir = resolvePackagePath(import.meta.url, "grammars");
			if (fs.existsSync(dir)) this._bundledGrammarsDir = dir;
			return this._bundledGrammarsDir;
		} catch {
			return undefined;
		}
	}

	private _vendoredGrammarsDir?: string;
	/**
	 * The committed `vendor/grammars` dir, if it exists. Cached only on a hit,
	 * mirroring `bundledGrammarsDir`.
	 */
	private vendoredGrammarsDir(): string | undefined {
		if (this._vendoredGrammarsDir) return this._vendoredGrammarsDir;
		try {
			const dir = vendoredGrammarsDir();
			if (fs.existsSync(dir)) this._vendoredGrammarsDir = dir;
			return this._vendoredGrammarsDir;
		} catch {
			return undefined;
		}
	}

	/**
	 * All directories that may hold grammar wasms, in precedence order: the
	 * committed vendor dir, the bundled core dir, the resolved
	 * `this.grammarsDir`, and the web-tree-sitter grammars dir (the lazy-fetch
	 * write target). Deduped.
	 *
	 * `vendor/grammars` comes first because it is the ONLY source for a grammar
	 * we build ourselves (`VENDORED_GRAMMARS`) — nothing downloads into the
	 * later dirs for it, so a miss here is a miss everywhere.
	 *
	 * Public so the Vitest grammar prefetch (`tests/support/prewarm-grammars.ts`)
	 * counts a grammar as present exactly where this resolver would find it
	 * (#4342), instead of keeping its own copy of the list.
	 */
	grammarSourceDirs(): string[] {
		const dirs: string[] = [];
		const push = (d: string | undefined): void => {
			if (d && !dirs.includes(d)) dirs.push(d);
		};
		push(this.vendoredGrammarsDir());
		push(this.bundledGrammarsDir());
		push(this.grammarsDir || undefined);
		push(this.resolveWebTreeSitterAsset("grammars"));
		return dirs;
	}

	/**
	 * Absolute path to `grammarFile` across all source dirs, else undefined.
	 *
	 * Existence is not enough (#1548): a file whose first four bytes aren't the
	 * wasm preamble is not a grammar, and returning it would report the language
	 * as available while every `Language.load` fails — the permanent-poisoning
	 * shape this issue is about. #1548 stops NEW poisoned files from being
	 * written, but a file poisoned before that shipped is already on disk, so
	 * the resolve path has to reject it too: a rejected candidate is treated as
	 * absent, which lets `ensureGrammar` re-download over it.
	 */
	private resolveGrammarFile(grammarFile: string): string | undefined {
		for (const dir of this.grammarSourceDirs()) {
			const candidate = path.join(dir, grammarFile);
			const stamp = grammarFileStamp(candidate);
			if (!stamp) continue;
			// #1564: a file that passed the preamble check but failed
			// `Language.load` at this exact stamp is known-bad — treat it as
			// absent so `ensureGrammar` re-fetches over it, same as the
			// non-wasm-magic case below. A stamp mismatch (the file changed —
			// re-downloaded) falls through to re-examine it fresh.
			if (this.decodeFailedGrammarPaths.get(candidate) === stamp) continue;
			if (this.verifiedGrammarPaths.get(candidate) === stamp) {
				if (this.isGrammarVersionCurrent(candidate, grammarFile, stamp)) {
					return candidate;
				}
				continue;
			}
			if (fileHasWasmMagic(candidate)) {
				this.verifiedGrammarPaths.set(candidate, stamp);
				if (this.isGrammarVersionCurrent(candidate, grammarFile, stamp)) {
					return candidate;
				}
				continue;
			}
			this.verifiedGrammarPaths.delete(candidate);
			this.reportPoisonedGrammarFile(candidate, grammarFile);
		}
		return undefined;
	}

	/**
	 * Clear the once-per-session grammar report gates when the degradation
	 * ledger's own generation has moved (#1536 review F5). Lazy
	 * compare-at-use-time against a monotonic counter, bumped by
	 * `resetDegradationLedger`, which `handleSessionStart` calls first thing —
	 * no listener, no retention. Every gate keyed to a SESSION rather than to
	 * the process lives here, so a new one cannot forget to re-arm: a gate that
	 * outlives the ledger it guards silently swallows the record it was only
	 * ever meant to de-duplicate (#1560 review F1).
	 */
	private refreshGrammarSessionLatches(): void {
		const ledgerGen = getDegradationLedgerGeneration();
		if (ledgerGen === this.grammarNotificationsLedgerGen) return;
		this.grammarNotificationsLedgerGen = ledgerGen;
		this.grammarLastNotifiedDelayMs.clear();
		this.poisonedGrammarPaths.clear();
		this.staleReportedGrammarPaths.clear();
		for (const grammarFile of this.retiredGrammars.values()) {
			this.recordGrammarBlocked(grammarFile);
		}
	}

	private recordGrammarBlocked(grammarFile: string): void {
		recordDegradationOnce({
			kind: "grammar-blocked",
			subject: grammarFile,
			reason:
				`grammar retired after ${GRAMMAR_TRAP_LATCH_THRESHOLD} distinct WASM traps; ` +
				"structural analysis is unavailable for this language until restart",
		});
	}

	/**
	 * Log + record a grammar file on disk that isn't a wasm module, once per
	 * path per session. No user notification here: the caller goes on to attempt
	 * a re-download, and `recordGrammarFailure` is what interrupts the user if
	 * that also fails. A silent recovery should stay silent.
	 */
	private reportPoisonedGrammarFile(
		candidate: string,
		grammarFile: string,
	): void {
		// Per SESSION, not per process (#1560 review F1). The file is still
		// poisoned after a session boundary and still degrades the language, so
		// the new session's ledger has to carry the entry — a client-lifetime
		// gate would leave `resetDegradationLedger` with a permanently empty
		// grammar-blocked group and no record of why the language is degraded.
		this.refreshGrammarSessionLatches();
		if (this.poisonedGrammarPaths.has(candidate)) return;
		this.poisonedGrammarPaths.add(candidate);
		logTreeSitterDiagnostic({
			subsystem: "tree-sitter-client",
			level: "warn",
			message:
				`ignoring ${candidate}: the file is not a wasm module (missing the \\0asm preamble) — ` +
				`most likely a captive-portal or proxy page written by an earlier download (#1548). ` +
				`pi-lens will treat the grammar as missing and try to fetch it again.`,
			metadata: { grammarFile, path: candidate, outcome: "not-wasm" },
		});
		incrementDegradationCount({
			kind: "grammar-blocked",
			subject: grammarFile,
			reason:
				"on-disk grammar file is not a wasm module — ignored, re-fetching",
		});
	}

	/**
	 * Is the cached grammar at `candidate` (whose wasm preamble already passed)
	 * still current against the pinned sha256 manifest (#1760)?
	 *
	 * A grammar downloaded once is never revisited when this repo bumps
	 * `TREE_SITTER_WASMS_VERSION` or changes a `SOURCE_OVERRIDES` entry — the
	 * cached file's name carries no version, so a stale build serves forever.
	 * The check is cheap and NEVER touches the network: it compares the
	 * on-disk sha256 (hashed once per `size:mtimeMs` stamp, memoized exactly
	 * like `verifiedGrammarPaths` above so a hot parse loop never re-hashes an
	 * unchanged file) against `pinnedGrammarHash`, which itself is a pure
	 * in-memory manifest lookup. A mismatch also catches on-disk corruption,
	 * which nothing detected before this.
	 *
	 * Vendored grammars (`VENDORED_GRAMMARS`) are skipped: they have no CDN
	 * pin to drift against, and their bytes are already guarded by the
	 * separate build-provenance check (`scripts/check-grammar-provenance.mjs`).
	 * No pinned hash for this filename (manifest missing, or a grammar added
	 * before `--write-manifest` was re-run) is treated as "can't verify" and
	 * trusted, the same fallback `downloadGrammarDetailed`'s own hash check
	 * already uses — never as a forced, unbounded refetch loop.
	 */
	private isGrammarVersionCurrent(
		candidate: string,
		grammarFile: string,
		stamp: string,
	): boolean {
		if (isVendoredGrammar(grammarFile)) return true;
		if (this.staleGrammarVersionAt.get(candidate) === stamp) {
			// #1801 review F1: the hash-verdict memo above is process-lifetime by
			// design (re-hashing an unchanged file on every resolve is the exact
			// cost this whole check exists to avoid), so an early return here must
			// NOT skip the report — a still-stale grammar has to keep showing up
			// in every NEW session's ledger, not just the session that first
			// discovered the mismatch.
			this.reportStaleGrammarVersion(candidate, grammarFile);
			return false;
		}
		if (this.verifiedGrammarVersionAt.get(candidate) === stamp) return true;

		const pinnedHash = pinnedGrammarHash(grammarFile);
		if (!pinnedHash) {
			this.verifiedGrammarVersionAt.set(candidate, stamp);
			return true;
		}
		const actualHash = grammarFileSha256(candidate);
		if (actualHash === pinnedHash) {
			this.verifiedGrammarVersionAt.set(candidate, stamp);
			return true;
		}

		this.verifiedGrammarVersionAt.delete(candidate);
		this.staleGrammarVersionAt.set(candidate, stamp);
		this.reportStaleGrammarVersion(candidate, grammarFile);
		return false;
	}

	/**
	 * Log + record a version-stale (or corrupt) cached grammar, once per path
	 * per SESSION (#1801 review F1). Called from BOTH the memoized-stale path
	 * and the fresh-mismatch path in `isGrammarVersionCurrent`, so the report
	 * gate is independent of `staleGrammarVersionAt`'s own process-lifetime
	 * memo — a grammar that is STILL stale in a later session must still emit
	 * a fresh record into that session's ledger, exactly like
	 * `reportPoisonedGrammarFile` already does for the non-wasm case.
	 */
	private reportStaleGrammarVersion(
		candidate: string,
		grammarFile: string,
	): void {
		this.refreshGrammarSessionLatches();
		if (this.staleReportedGrammarPaths.has(candidate)) return;
		this.staleReportedGrammarPaths.add(candidate);
		logTreeSitterDiagnostic({
			subsystem: "tree-sitter-client",
			level: "warn",
			message:
				`ignoring ${candidate}: its sha256 no longer matches the pinned grammar ` +
				`manifest — the pinned tree-sitter-wasms version (or a SOURCE_OVERRIDES entry) ` +
				`moved since this file was downloaded. pi-lens will treat the grammar as ` +
				`missing and re-fetch the current build (#1760).`,
			metadata: { grammarFile, path: candidate, outcome: "stale-version" },
		});
		incrementDegradationCount({
			kind: "grammar-blocked",
			subject: grammarFile,
			reason:
				"cached grammar no longer matches the pinned manifest hash — ignored, re-fetching",
		});
	}

	/** Find tree-sitter grammar directory */
	private findGrammarsDir(deps = this.grammarDirResolutionDeps): string {
		const grammarsDir = deps.resolveAsset("grammars");
		if (
			grammarsDir &&
			fs.existsSync(path.join(grammarsDir, "tree-sitter-typescript.wasm"))
		) {
			return grammarsDir;
		}

		// Fallback: a real `tree-sitter-wasms` package, if the user installed one
		// (it is not a pi-lens dependency — grammars ship bundled / lazy-fetched).
		try {
			const wasmsOut = path.join(
				path.dirname(deps.resolvePackage("tree-sitter-wasms/package.json")),
				"out",
			);
			if (fs.existsSync(wasmsOut)) return wasmsOut;
		} catch {
			/* fall through */
		}

		const cwdWasms = path.join(
			deps.cwd(),
			"node_modules",
			"tree-sitter-wasms",
			"out",
		);
		if (fs.existsSync(cwdWasms)) return cwdWasms;

		return "";
	}

	/**
	 * The directory where grammars SHOULD live (web-tree-sitter/grammars),
	 * whether or not it exists yet — so we can create + populate it when the
	 * postinstall download was skipped (pnpm/bun). Returns undefined if
	 * web-tree-sitter itself can't be located.
	 *
	 * #3409: this used to resolve the BARE `web-tree-sitter` specifier and
	 * nothing else, which throws MODULE_NOT_FOUND inside the `bun
	 * build --compile` binary pi ships — so on every such host it returned
	 * undefined and NO non-core grammar could ever be fetched. It now shares the
	 * read path's ladder, whose first rung is a subpath that does resolve there.
	 */
	private grammarsWriteDir(): string | undefined {
		const pkgDir = this.webTreeSitterPackageDir();
		return pkgDir ? path.join(pkgDir, "grammars") : undefined;
	}

	/**
	 * Ensure a single grammar wasm is on disk, fetching it at runtime if the
	 * postinstall didn't (pnpm/bun skip lifecycle scripts — the documented
	 * build-scripts gap). Idempotent and de-duplicated per file. Best-effort:
	 * a failed fetch (e.g. offline) degrades to "grammar unavailable", never
	 * throws.
	 */
	private async ensureGrammar(grammarFile: string): Promise<boolean> {
		if (this.resolveGrammarFile(grammarFile)) {
			return true;
		}
		if (!assertInstallAllowed(`tree-sitter grammar fetch: ${grammarFile}`)) {
			const unavailable =
				`tree-sitter grammar '${grammarFile}' is unavailable because the project is not trusted; ` +
				`runtime grammar downloads are disabled until trust is granted.`;
			logTreeSitterDiagnostic({
				subsystem: "tree-sitter-client",
				message: unavailable,
				metadata: { grammarFile, outcome: "trust-gated" },
			});
			recordDegradation({
				kind: "grammar-blocked",
				subject: grammarFile,
				reason: "runtime grammar download blocked because project is untrusted",
			});
			// Lazy clear-on-transition (#1363 review): compare the trust
			// generation at use time -- no listener registration, no retention.
			const generation = getProjectTrustGeneration();
			if (generation !== this.trustNotificationsGeneration) {
				this.trustNotificationsGeneration = generation;
				this.trustBlockedGrammarNotifications.clear();
			}
			if (!this.trustBlockedGrammarNotifications.has(grammarFile)) {
				this.trustBlockedGrammarNotifications.add(grammarFile);
				notifyUserDegradation(`pi-lens: ${unavailable}`);
			}
			return false;
		}
		const inflight = this.grammarEnsurePromises.get(grammarFile);
		if (inflight) return inflight;

		// A failed download only stays refused for its cooldown window (#1536):
		// past that, fall through and retry rather than remembering an offline
		// moment for the life of the process. No download is attempted while the
		// cooldown is live, so a hard-down CDN is not re-hit on every parse. A
		// DURABLE failure (grammarBlockDurable below) sets this to +Infinity,
		// which reads the same as "still cooling down" here — it just never
		// expires, matching the issue's "a genuinely unavailable grammar may
		// still latch" allowance.
		const retryAt = this.grammarRetryAtMs.get(grammarFile);
		if (retryAt !== undefined && Date.now() < retryAt) {
			return false;
		}

		const task = (async (): Promise<boolean> => {
			try {
				return await this.fetchGrammar(grammarFile);
			} catch (err) {
				// Defensive (#1548): nothing in `fetchGrammar` throws today —
				// `downloadGrammarDetailed` catches internally. But a thrown error
				// here used to skip the whole `else` arm, so NO cooldown was armed
				// and the rejection escaped through `task.finally` — the exact
				// pre-#1536 shape (no cooldown, possible unhandled rejection). Funnel
				// it into the same retryable failure path instead, so a future
				// refactor that lets an exception out cannot regress to it.
				const message = err instanceof Error ? err.message : String(err);
				this.recordGrammarFailure(
					grammarFile,
					`The runtime grammar fetch threw an unexpected error (${message}).`,
					/* retryable */ true,
					"download-failed",
				);
				return false;
			}
		})();
		this.grammarEnsurePromises.set(grammarFile, task);
		// Evict on settle regardless of outcome (#1536): a resolved TRUE is
		// superseded by resolveGrammarFile() finding the file on disk on the
		// next call, and a resolved FALSE must not be remembered as the
		// permanent verdict — only concurrent callers during the SAME in-flight
		// attempt should ever observe this promise.
		//
		// The trailing `.catch` is UNFALSIFIABLE scaffolding, not verified
		// defence (#1560 review F3): `finally` returns a DERIVED promise that
		// rejects whenever `task` does, but the task's own try/catch above means
		// it cannot reject, so no test can make this handler fire and removing it
		// changes nothing today. It is here for the day the try/catch above stops
		// being exhaustive — or the eviction callback itself throws — because at
		// that point the fork becomes an unhandled rejection nobody is awaiting.
		void task
			.finally(() => {
				if (this.grammarEnsurePromises.get(grammarFile) === task) {
					this.grammarEnsurePromises.delete(grammarFile);
				}
			})
			.catch(() => {
				/* see above: the task's own catch is the real handler */
			});
		return task;
	}

	/**
	 * One grammar-fetch attempt: locate a writable dir, download, and record the
	 * outcome. Split out of `ensureGrammar` so the whole body sits under one
	 * try/catch that funnels any throw into `recordGrammarFailure` (#1548).
	 */
	private async fetchGrammar(grammarFile: string): Promise<boolean> {
		// BEFORE resolving a write directory: a vendored grammar is never
		// downloaded, so the write dir has no bearing on its verdict. Resolving
		// first let the "no writable grammars directory" branch below answer
		// RETRYABLE for a missing vendored wasm on any host where
		// web-tree-sitter isn't locatable — reporting a packaging fault as a
		// transient download failure, and arming a cooldown for a fetch that can
		// never happen.
		if (isVendoredGrammar(grammarFile)) {
			const { reason } = vendoredGrammarRefusal(grammarFile);
			this.recordGrammarFailure(
				grammarFile,
				reason ?? `${grammarFile} is missing from vendor/grammars/.`,
				/* retryable */ false,
			);
			return false;
		}
		const dir =
			this.grammarsDir && fs.existsSync(this.grammarsDir)
				? this.grammarsDir
				: this.grammarsWriteDir();
		if (!dir) {
			// Nothing to write into: web-tree-sitter is not locatable by ANY rung
			// of the shared ladder (this runtime's resolver, pi-lens's own package
			// root, the working directory), so the package is missing from this
			// install. Still an environment condition, not a CDN verdict — #1536
			// review F2: it gets the same cooldown + notification treatment as a
			// download failure rather than a silent unmemoized `false` that re-does
			// the same failing resolution sweep on every demand.
			//
			// #3409: before the shared ladder, this arm ALSO caught every host
			// whose runtime cannot resolve a bare specifier — where the package was
			// present and the wasm downloadable — and told the user to approve
			// build scripts or restore network access. Hence the cause.
			this.recordGrammarFailure(
				grammarFile,
				"No grammars directory could be resolved for the runtime fetch: the web-tree-sitter package is not locatable from this runtime, from pi-lens's own package root, or from the working directory.",
				/* retryable */ true,
				"write-dir-unresolvable",
			);
			return false;
		}
		// A destination that cannot be written to is not a download problem
		// either (#3409): a root-owned `node_modules` under a global install
		// reaches `downloadGrammarDetailed`'s catch-all, which reports no reason
		// at all, so the user was sent to inspect their package manager and
		// network for an EACCES.
		const writeBlock = grammarWriteBlockedReason(dir);
		if (writeBlock) {
			this.recordGrammarFailure(
				grammarFile,
				`The grammars directory ${dir} cannot be written to (${writeBlock}), so the runtime fetch has nowhere to land.`,
				/* retryable */ true,
				"write-dir-unwritable",
			);
			return false;
		}
		// Reuse the shared single-file downloader (same CDN/source as the
		// postinstall) — see clients/grammar-source.ts.
		const { ok, retryable, reason } = await downloadGrammarDetailed(
			dir,
			grammarFile,
			{ stallMs: this.grammarStallMs },
		);
		if (ok) {
			if (!this.grammarsDir) this.grammarsDir = dir;
			this.grammarRetryAtMs.delete(grammarFile);
			this.grammarFailureAttempts.delete(grammarFile);
			this.grammarLastNotifiedDelayMs.delete(grammarFile);
			logTreeSitterDiagnostic({
				subsystem: "tree-sitter-client",
				level: "warn",
				message: `fetched missing tree-sitter grammar ${grammarFile} at runtime (install scripts were skipped by the package manager)`,
				metadata: { grammarFile, outcome: "fetched" },
			});
		} else {
			// `retryable` distinguishes a durable CDN verdict (404/410 — a
			// retry hits the same answer) from everything else (offline, DNS,
			// a down CDN, a 5xx, a timeout), which says nothing durable about
			// the grammar (#1536 review F4). Only the retryable case gets the
			// bounded cooldown; a durable failure keeps the pre-#1536 latched
			// behavior, matching the issue's own allowance.
			//
			// `reason`, when the downloader supplies one, names the actual failure
			// shape (#1548: "returned an HTML page, not a wasm module") instead of
			// the generic guess — the difference between a diagnosable log line
			// and one that sends the user to inspect their package manager while a
			// captive portal is the real cause.
			this.recordGrammarFailure(
				grammarFile,
				reason ??
					"The package manager skipped install scripts and the runtime download failed.",
				retryable,
				"download-failed",
			);
		}
		return ok;
	}

	/**
	 * Record one failed grammar-ensure attempt: arm (or extend) the retry
	 * cooldown, record the degradation, and notify the user at most once per
	 * session per DISTINCT retry delay (#1536 review F1/F2/F4/F5/F6). Shared
	 * by the "no writable directory" and "download failed" arms of
	 * `ensureGrammar` — both are failures of the SAME ensure attempt, just
	 * with a different point of failure.
	 *
	 * `cause` is that point of failure (#3409). It picks the REMEDY the user is
	 * told and lands in the durable record, so `~/.pi-lens` forensics can tell
	 * "this host has nowhere to write" from "this download failed" — the two
	 * were one string, and the one it carried named build scripts and the
	 * network for a cause that is neither.
	 */
	private recordGrammarFailure(
		grammarFile: string,
		detail: string,
		retryable: boolean,
		cause?: GrammarFetchFailureCause,
	): void {
		const attempts = (this.grammarFailureAttempts.get(grammarFile) ?? 0) + 1;
		this.grammarFailureAttempts.set(grammarFile, attempts);
		// A durable verdict (404/410) never expires -- matches the issue's "a
		// genuinely unavailable grammar may still latch" allowance. Everything
		// else gets the bounded exponential cooldown.
		const retryDelayMs = retryable
			? transientRetryDelayMs(attempts, "probe-timeout")
			: undefined;
		this.grammarRetryAtMs.set(
			grammarFile,
			retryDelayMs === undefined
				? Number.POSITIVE_INFINITY
				: Date.now() + retryDelayMs,
		);

		// The remedy the user is given, keyed to WHERE the attempt failed. The
		// last two arms are the pre-existing strings, byte for byte; the first
		// two exist because sending someone to `pnpm approve-builds` and their
		// network for a resolution or permission fault is the #3409 complaint.
		const remedy =
			cause === "write-dir-unresolvable"
				? `This is a packaging/module-resolution fault, not a download problem: reinstall pi-lens so its ` +
					`web-tree-sitter dependency is present, or drop the wasm into pi-lens's own grammars/ directory.`
				: cause === "write-dir-unwritable"
					? `This is a filesystem-permission fault, not a download problem: make that directory writable ` +
						`for the user pi-lens runs as, or reinstall pi-lens as that user.`
					: cause === "load-timed-out"
						? `This is a local hang while loading the grammar, not a download problem: if it keeps ` +
							`timing out, restart pi and attach the tree-sitter log to a bug report.`
						: retryable
							? `if the problem persists, allow the package manager's build scripts ` +
								`(pnpm approve-builds / bun trustedDependencies) or restore network access.`
							: `Fix: reinstall with a manager that runs postinstall, allow its build scripts ` +
								`(pnpm approve-builds / bun trustedDependencies), or restore network access.`;
		const unavailable =
			`tree-sitter grammar '${grammarFile}' is unavailable — symbol search, ` +
			`module reports and structural rules for this language will be degraded. ` +
			`${detail} ` +
			(retryable
				? `pi-lens will retry automatically in ${Math.round((retryDelayMs as number) / 1000)}s; `
				: `The grammar source reports it does not exist (not a network problem), so this will not ` +
					`resolve on retry. `) +
			remedy;

		logTreeSitterDiagnostic({
			subsystem: "tree-sitter-client",
			message: unavailable,
			metadata: {
				grammarFile,
				outcome: "unavailable",
				retryable,
				retryDelayMs,
				attempts,
				// Omitted, not defaulted, for the arms that are neither a fetch
				// destination nor a download verdict (a vendored grammar is never
				// downloaded; a decode failure happened AFTER a successful one), so
				// those records keep their pre-#3409 shape rather than carrying a
				// cause that is not true of them.
				...(cause ? { cause } : {}),
			},
		});
		// #1536 review F1: incrementDegradationCount keeps ONE ring-buffer slot
		// per subject (bumping its count in place) instead of recordDegradation's
		// one-new-entry-per-call — a grammar retrying every cooldown window would
		// otherwise flood the "grammar-blocked" kind's 20-slot ring and evict
		// unrelated entries (e.g. a different grammar's V8-crash block reason from
		// loadLanguage/grammarBlockReason) after ~20 cycles. #5400 moved the
		// PowerShell `-File` run failures (the one non-grammar producer this kind
		// had) to `powershell-run-failed`, so the ring's population is grammars
		// again: an eviction can only displace another grammar's reason, never an
		// unrelated tool's, and the bound itself is unchanged.
		incrementDegradationCount({
			kind: "grammar-blocked",
			subject: grammarFile,
			// #1548: carry `detail` into the RETRYABLE reason too. All retryable
			// failures used to share one string, so the ledger could not tell an
			// offline laptop from a captive portal serving HTML — the two need
			// different user actions, and the ledger is what a bug report shows.
			// A hung load of a file already on disk is not a download failure (#4224).
			reason:
				cause === "load-timed-out"
					? `grammar load timed out — retryable (${detail.trim()})`
					: retryable
						? `runtime grammar download failed — retryable (${detail.trim()})`
						: `runtime grammar download failed — durable (${detail.trim()})`,
		});

		this.refreshGrammarSessionLatches();
		// HUMAN-audience: an offline grammar fetch silently degrades this
		// language's features, so it reaches the user through the HOST's render
		// path (#1333) rather than a raw terminal write. Notify once per DISTINCT
		// retry delay this session (#1536 review F6) -- a fresh failure streak or
		// an escalated backoff is new information worth surfacing; an unchanged
		// repeat during the same cooldown tier is not.
		const notifyKey = retryDelayMs ?? -1;
		if (this.grammarLastNotifiedDelayMs.get(grammarFile) !== notifyKey) {
			this.grammarLastNotifiedDelayMs.set(grammarFile, notifyKey);
			notifyUserDegradation(`pi-lens: ${unavailable}`);
		}
	}

	/**
	 * Record a `Language.load` failure on a file `resolveGrammarFile` had just
	 * vouched for (#1564) — the diagnosis gap #1548 left open: the preamble
	 * check proves the first four bytes are `\0asm`, not that the whole body
	 * decodes. A decode error here (a truncated download, on-disk corruption)
	 * is evidence the FILE is bad, so it gets the exact same treatment as an
	 * ensure-time download failure: invalidate the resolve memo so the next
	 * demand re-fetches instead of reusing the same broken file forever, and
	 * reuse `recordGrammarFailure`'s cooldown/degradation/notification
	 * machinery rather than hand-rolling a parallel one — a persistently
	 * truncated CDN response would otherwise re-download and re-fail on every
	 * single parse.
	 *
	 * A DURABLE decode failure (the bytes are complete and correct, but ABI-
	 * incompatible with the installed `web-tree-sitter` — a version drift, not
	 * a truncation) is classified `retryable` here too, same as everything
	 * else this method sees: there is no way to tell "truncated" from "wrong
	 * ABI" from the error message alone, so it re-downloads and re-fails once
	 * per cooldown tier instead of latching forever. That is bounded by the
	 * cooldown ladder (this never re-fetches faster than #1536's backoff) and
	 * by `BLOCKED_GRAMMARS` for the narrower case that's fatal to the process
	 * rather than just wrong (`grammar-source.ts`). The redownload only helps
	 * if a fresh fetch could actually be a DIFFERENT (compatible) build,
	 * which is exactly what the `grammar-source.test.ts` version/lock sync
	 * guard (`lock.version === TREE_SITTER_WASMS_VERSION`) exists to keep
	 * true — without it, a version bump with a stale lock would make every
	 * redownload land the identical bytes and spin the ladder against a file
	 * that can never pass.
	 */
	private recordGrammarLoadFailure(
		grammarPath: string,
		grammarFile: string,
		err: unknown,
		cause?: GrammarFetchFailureCause,
	): void {
		const stamp = grammarFileStamp(grammarPath);
		this.verifiedGrammarPaths.delete(grammarPath);
		if (stamp) this.decodeFailedGrammarPaths.set(grammarPath, stamp);
		const message = err instanceof Error ? err.message : String(err);
		// A load that hung on a file already on disk gives no sign of a truncated
		// download (#4224). The recovery is the same, so only the diagnosis changes.
		// This is why the timeout passes its own cause.
		logTreeSitterDiagnostic({
			subsystem: "tree-sitter-client",
			level: "warn",
			message:
				cause === "load-timed-out"
					? `Language.load did not settle for ${grammarPath} (${message}) — a hang in the ` +
						`local load of a file that passed the wasm preamble check, with no sign of a ` +
						`truncated download. Treating the grammar as missing so the next demand re-fetches it.`
					: `Language.load failed for ${grammarPath} even though the wasm preamble check ` +
						`passed (${message}) — most likely a truncated download (#1564). Treating the ` +
						`grammar as missing so the next demand re-fetches it.`,
			metadata: { grammarFile, path: grammarPath, outcome: "load-failed" },
		});
		this.recordGrammarFailure(
			grammarFile,
			`Language.load failed on a resolved grammar file (${message}).`,
			/* retryable */ true,
			cause,
		);
	}

	/**
	 * Watch a `Language.load` that the bound abandoned (#4224). web-tree-sitter
	 * gives the load no abort, so it keeps running and settles later, and
	 * `withDeadline` hands that late settle to a catch that records nothing.
	 * Mirrors #1716's late-answer watch on a timed-out nav request.
	 *
	 * Every late failure is logged once to `tree-sitter.log`. Then:
	 *
	 * - An Emscripten abort kills the runtime whenever it lands, so it reaches
	 *   the same latch an on-time abort does (AGENTS.md shape 60). A trap takes
	 *   the other arm, as it does on time: charged to the grammar, not the budget.
	 * - Any other failure says the load ended rather than hung. It leaves one
	 *   bounded `grammar-blocked` record naming the grammar and the failure. The
	 *   timeout already notified the user and climbed the cooldown ladder for
	 *   this load, so neither happens again.
	 * - A late success is dropped. The caller was answered null and the grammar
	 *   sits on its cooldown, so keeping the language would make the answer depend
	 *   on when the load happened to finish.
	 *
	 * One abandoned load has one watch, so a late settle is one record however
	 * many callers joined the build that started it.
	 *
	 * No caller awaits the watch, so it ends in a logging catch: a handler that
	 * throws (the host's `onWasmAbort` can) is written to `tree-sitter.log`
	 * rather than escaping as an unhandled rejection.
	 */
	private observeAbandonedLoad(
		loading: Promise<TreeSitterLanguage>,
		grammarPath: string,
		grammarFile: string,
	): void {
		loading
			.then(
				() => {
					this.dbg(
						`Abandoned Language.load for ${grammarFile} succeeded after the bound; ignored`,
					);
				},
				(late: unknown) => {
					const message = late instanceof Error ? late.message : String(late);
					logTreeSitterDiagnostic({
						subsystem: "tree-sitter-client",
						level: "warn",
						message:
							`Language.load for ${grammarPath} settled after its ${GRAMMAR_LOAD_TIMEOUT_MS}ms ` +
							`bound and failed (${message}).`,
						metadata: { grammarFile, outcome: "late-load-failed" },
					});
					if (classifyTreeSitterWasmError(late) === "abort") {
						this.reportWasmAbort(late);
					} else {
						incrementDegradationCount({
							kind: "grammar-blocked",
							subject: grammarFile,
							reason: `Language.load failed after its ${GRAMMAR_LOAD_TIMEOUT_MS}ms bound (${message}).`,
						});
					}
				},
			)
			// No caller awaits this chain, so a throw from either handler (the host's
			// `onWasmAbort` is the live source) would be an unhandled rejection, which
			// ends the process under Node's default. Log it with the grammar's name.
			.catch((handlerErr: unknown) => {
				const message =
					handlerErr instanceof Error ? handlerErr.message : String(handlerErr);
				logTreeSitterDiagnostic({
					subsystem: "tree-sitter-client",
					level: "warn",
					message: `The late-settle handler for Language.load of ${grammarPath} threw (${message}).`,
					metadata: { grammarFile, outcome: "late-load-handler-failed" },
				});
			});
	}

	/** Initialize tree-sitter WASM runtime */
	async init(): Promise<boolean> {
		if (this.wasmAborted) return false;
		if (this.initialized) return true;
		if (this.webTreeSitterLoadFailed) return false;
		if (this.initPromise) return this.initPromise;

		this.initPromise = (async () => {
			try {
				let mod: Awaited<ReturnType<typeof loadWebTreeSitter>>;
				try {
					mod = await loadWebTreeSitter();
				} catch (err) {
					// See webTreeSitterLoadFailed's doc: an EVALUATION-shaped
					// rejection is a dead retry, so latch instead of leaving
					// initPromise clearable (the finally below would otherwise let
					// the very next parse call re-import the same doomed URL). A
					// RESOLUTION-shaped rejection is left alone — initPromise still
					// clears below, so the next init() call retries for real.
					const classification = classifyWebTreeSitterLoadFailure(err);
					if (classification === "evaluation") {
						this.webTreeSitterLoadFailed = true;
					}
					recordDegradationOnce({
						kind: "web-tree-sitter-load-failed",
						subject: "web-tree-sitter",
						reason:
							(err instanceof Error ? err.message : String(err)) +
							(classification === "resolution"
								? " (resolution failure — retryable)"
								: " (evaluation failure — latched for the session)"),
					});
					throw err;
				}
				// biome-ignore lint/suspicious/noExplicitAny: web-tree-sitter module shape varies (Parser direct / default-wrapped)
				const anyMod = mod as any;
				const ParserClass = anyMod.Parser || anyMod.default || anyMod;
				if (!ParserClass || typeof ParserClass.init !== "function") {
					this.dbg("Parser class not found or missing init method");
					return false;
				}

				// biome-ignore lint/suspicious/noExplicitAny: Parser class type
				this.ParserClass = ParserClass as any;
				// Store Language loader from module (not from Parser)
				this.LanguageLoader = mod.Language;

				// Resolve WASM path using same multi-strategy helper (hoisted installs +
				// on-the-fly compilation by pi).
				const wasmPath = this.resolveWebTreeSitterAsset("tree-sitter.wasm");
				if (!wasmPath) {
					this.dbg("Could not resolve tree-sitter.wasm");
					return false;
				}
				const wasmDir = path.dirname(wasmPath);
				this.dbg(
					`Looking for WASM at: ${wasmPath}, exists: ${fs.existsSync(wasmPath)}`,
				);

				await ParserClass.init({
					locateFile: (scriptName: string) => {
						const fullPath = path.join(wasmDir, scriptName);
						this.dbg(`locateFile: ${scriptName} -> ${fullPath}`);
						return fullPath;
					},
				});
				this.initialized = true;
				return true;
			} catch (err) {
				this.reportWasmAbort(err);
				this.dbg(`Init error: ${err}`);
				return false;
			} finally {
				this.initPromise = null;
			}
		})();

		return this.initPromise;
	}

	/**
	 * Re-arm the web-tree-sitter load latch for a new session (#1592 review
	 * round 2 F2). Deliberately does NOT touch `wasmAborted` or `initialized`
	 * — see `webTreeSitterLoadFailed`'s doc for why the abort case stays
	 * process-lifetime, and a successful init has nothing to re-arm. Called
	 * from `resetTreeSitterClientLoadState()` (tree-sitter-shared.ts), wired
	 * into `resetDispatchBaselines()` beside `resetAstGrepNapiLoadState()`.
	 */
	resetLoadStateForSession(): void {
		this.webTreeSitterLoadFailed = false;
		this.refreshGrammarSessionLatches();
	}

	/** Load language grammar */
	private async loadLanguage(
		languageId: string,
	): Promise<TreeSitterLanguage | null> {
		if (this.wasmAborted) return null;
		this.dbg(`Loading language: ${languageId}`);
		if (this.retiredGrammars.has(languageId)) return null;

		if (this.languages.has(languageId)) {
			this.dbg(`Language ${languageId} already loaded`);
			return this.languages.get(languageId)!;
		}

		if (!this.ParserClass) {
			this.dbg(`ParserClass not initialized`);
			return null;
		}

		const grammarFile = LANGUAGE_TO_GRAMMAR[languageId];
		if (!grammarFile) {
			this.dbg(`No grammar file for ${languageId}`);
			return null;
		}

		// A grammar that fatally crashes this runtime (uncatchable V8 abort) must
		// never be loaded — skip it and degrade to "unavailable" (#423/#432). The
		// grammar-health nightly is what decides membership of BLOCKED_GRAMMARS.
		const blockReason = grammarBlockReason(grammarFile);
		if (blockReason) {
			this.dbg(
				`Grammar ${grammarFile} blocked on this runtime — ${blockReason}`,
			);
			recordDegradation({
				kind: "grammar-blocked",
				subject: grammarFile,
				reason: blockReason,
			});
			return null;
		}

		// Look across the bundled core `grammars/` dir and the postinstall/lazy
		// dir. Lazily fetch only if the grammar is in neither (pnpm/bun skip
		// postinstall; the long-tail grammars aren't bundled). Only the language
		// actually being parsed is fetched.
		let grammarPath = this.resolveGrammarFile(grammarFile);
		if (!grammarPath) {
			if (await this.ensureGrammar(grammarFile)) {
				grammarPath = this.resolveGrammarFile(grammarFile);
			}
		}
		this.dbg(
			`Grammar path: ${grammarPath}, exists: ${grammarPath && fs.existsSync(grammarPath)}`,
		);

		if (!grammarPath || !fs.existsSync(grammarPath)) {
			this.dbg(`Grammar file not found: ${grammarPath}`);
			return null;
		}

		// Kept outside the race so a timeout's catch still holds a handle on the
		// load it abandoned (#4224).
		let loading: Promise<TreeSitterLanguage> | undefined;
		try {
			if (!this.LanguageLoader?.load) {
				this.dbg(`LanguageLoader.load not available`);
				return null;
			}
			this.dbg(`Calling Language.load...`);
			// #4224: a load that never settles would hold every caller for this
			// language, and the in-flight batch build later callers join. The
			// timeout takes the failure path below, so the build settles, its record
			// clears, and the grammar's cooldown keeps the next call from waiting
			// out the bound again.
			const started: Promise<TreeSitterLanguage> =
				this.LanguageLoader.load(grammarPath);
			loading = started;
			const language = await withDeadline<TreeSitterLanguage>(started, {
				ms: GRAMMAR_LOAD_TIMEOUT_MS,
			});
			this.dbg(`Language loaded: ${language?.name || "unknown"}`);
			if (language) {
				this.languages.set(languageId, language);
			}
			return language;
		} catch (err) {
			this.recordLanguageLoadFailure(err, loading, grammarPath, grammarFile);
			this.dbg(`Language load error: ${err}`);
			return null;
		}
	}

	/**
	 * The one place a failed `Language.load` is recorded, so every path out of
	 * `loadLanguage`'s catch publishes something.
	 */
	private recordLanguageLoadFailure(
		err: unknown,
		loading: Promise<TreeSitterLanguage> | undefined,
		grammarPath: string,
		grammarFile: string,
	): void {
		// When the bound won the race the load is still running and its own
		// settle is yet to come. Watch it, or an abort that lands later is lost.
		const abandoned = isGrammarLoadTimeout(err) ? loading : undefined;
		if (abandoned) {
			this.observeAbandonedLoad(abandoned, grammarPath, grammarFile);
		}
		// An uncatchable-shaped WASM abort poisons the whole process (#402) —
		// `reportWasmAbort` already records + handles it. Everything else
		// (#1564) is a DECODE failure on a file `resolveGrammarFile` just
		// vouched for — e.g. "Code section extends past end of the module" on
		// a truncated-but-magic-valid download. That is evidence the file
		// itself is bad, not the runtime, so record it and stop vouching for
		// this exact file so the next demand can re-fetch it. A trap here
		// runs in the grammar's own module code, so it is charged to the
		// file too, not to the trap budget: one bad grammar must not
		// poison every language (#3605).
		if (classifyTreeSitterWasmError(err) === "abort") {
			this.reportWasmAbort(err);
		} else {
			this.recordGrammarLoadFailure(
				grammarPath,
				grammarFile,
				err,
				abandoned ? "load-timed-out" : undefined,
			);
		}
	}

	/** Get or create parser for a language */
	private async getParser(
		languageId: string,
	): Promise<TreeSitterParserInstance | null> {
		if (this.wasmAborted) return null;
		if (this.parsers.has(languageId)) {
			return this.parsers.get(languageId)!;
		}

		const language = await this.loadLanguage(languageId);
		if (!language || !this.ParserClass) return null;

		const parser = new this.ParserClass();
		parser.setLanguage(language);
		this.parsers.set(languageId, parser);
		return parser;
	}

	/**
	 * Parse a file and return the AST tree. The tree stays valid only until the
	 * caller's next `await` — prefer `withParsedTree`, which extracts inside the
	 * cache-safe window (#417/#675).
	 */
	async parseFile(
		filePath: string,
		languageId: string,
		contentOverride?: string,
	): Promise<TreeSitterTree | null> {
		const outcome = await this.parseFileAndUse(
			filePath,
			languageId,
			contentOverride,
			(tree) => tree,
			"parseFile",
		);
		return outcome.parsed ? outcome.value : null;
	}

	async withParsedTree<T>(
		filePath: string,
		languageId: string,
		contentOverride: string | undefined,
		consume: (tree: TreeSitterTree) => T,
		caller = "withParsedTree",
	): Promise<ParsedTreeOutcome<T>> {
		return this.parseFileAndUse(
			filePath,
			languageId,
			contentOverride,
			consume,
			caller,
		);
	}

	private async parseFileAndUse<T>(
		filePath: string,
		languageId: string,
		contentOverride: string | undefined,
		consume: (tree: TreeSitterTree) => T,
		caller: string,
	): Promise<ParsedTreeOutcome<T>> {
		this.dbg(`Parsing ${filePath} with language ${languageId}`);
		const parser = await this.getParser(languageId);
		if (!parser) {
			this.dbg(`Failed to get parser for ${languageId}`);
			return NOT_PARSED;
		}

		let tree: TreeSitterTree;
		let input: WasmInput | undefined;
		try {
			const content = contentOverride ?? fs.readFileSync(filePath, "utf-8");
			this.dbg(`File content length: ${content.length}`);
			// #3678 F5: the parse carries no caller; the content traps it for all.
			input = { languageId, source: content };
			// #3605: an input that trapped twice is not parsed again.
			if (this.wasmInputTraps(input) > 1) {
				return { parsed: false, wasmTrap: "charged" };
			}

			const cachedTree = this.treeCache.get(filePath, content, languageId);
			if (cachedTree) {
				this.dbg(`Using cached tree for ${filePath}`);
				tree = cachedTree;
			} else {
				const parseStartedAt = performance.now();
				this.recordParserCounter("parserInvocations");
				try {
					tree = parser.parse(content);
				} catch (err) {
					this.recordParserCounter("parserFailures");
					throw err;
				} finally {
					this.recordParserCounter(
						"parserDurationMs",
						performance.now() - parseStartedAt,
					);
				}
				this.dbg(`Parsed, root node type: ${tree.rootNode.type}`);
				this.treeCache.set(filePath, content, languageId, tree);
			}
		} catch (err) {
			this.reportWasmAbort(err, input);
			this.dbg(`Parse error: ${err}`);
			return this.notParsed(err, input);
		}
		// #3678 F-A: a clean parse heals a parse-phase entry, whoever asked.
		this.clearWasmInput(input);
		// The consumer shares the parse's entry and key; its identity decides
		// only which of its own successes may decay that entry (#3678 F2, F4).
		input = { ...input, caller };
		try {
			this.activeWasmInput = input;
			// #3678 F1: an entry a trap sets inside `consume` must survive the
			// success path. A swallowing consumer returns normally after it
			// reports the trap, so snapshot the count and clear only when this
			// call did not charge the input itself.
			const trapsBefore = this.wasmInputTraps(input);
			const value = consume(tree);
			if (this.wasmInputTraps(input) <= trapsBefore) {
				// #3678 F-A: a healthy consume by the consumer that trapped drops
				// its entry, so a later one-off trap starts from `retry`.
				this.clearWasmInput(input);
			}
			return { parsed: true, value };
		} catch (thrown) {
			// #3605: a wasm abort or trap while querying the tree degrades this
			// file alone, like a failed parse; any other error is a bug.
			this.reportWasmAbort(thrown);
			if (classifyTreeSitterWasmError(thrown)) {
				return this.notParsed(thrown, input);
			}
			throw thrown;
		} finally {
			this.activeWasmInput = undefined;
		}
	}

	/**
	 * Detect and extract injected content from template literals
	 * Used for security analysis (SQL injection, unsafe regex, etc.)
	 */
	extractInjections(
		filePath: string,
		content: string,
	): Array<{
		type: "sql" | "css" | "html" | "gql" | "regex";
		content: string;
		line: number;
		column: number;
	}> {
		const injections: Array<{
			type: "sql" | "css" | "html" | "gql" | "regex";
			content: string;
			line: number;
			column: number;
		}> = [];

		// Pattern: sql`SELECT * FROM users` or query`...`
		const sqlPattern = /\b(sql|query|execute)\s*`([^`]+)`/gi;
		let match: RegExpExecArray | null;
		while ((match = sqlPattern.exec(content)) !== null) {
			const lines = content.slice(0, match.index).split("\n");
			injections.push({
				type: "sql",
				content: match[2],
				line: lines.length,
				column: lines[lines.length - 1].length,
			});
		}

		// Pattern: styled.div`color: red;` or css`...`
		const cssPattern = /\b(styled(?:\.\w+)?|css)\s*`([^`]+)`/gi;
		while ((match = cssPattern.exec(content)) !== null) {
			const lines = content.slice(0, match.index).split("\n");
			injections.push({
				type: "css",
				content: match[2],
				line: lines.length,
				column: lines[lines.length - 1].length,
			});
		}

		// Pattern: new RegExp(`pattern`)
		const regexPattern = /new\s+RegExp\s*\(\s*`([^`]+)`/gi;
		while ((match = regexPattern.exec(content)) !== null) {
			const lines = content.slice(0, match.index).split("\n");
			injections.push({
				type: "regex",
				content: match[1],
				line: lines.length,
				column: lines[lines.length - 1].length,
			});
		}

		this.dbg(`Found ${injections.length} injections in ${filePath}`);
		return injections;
	}

	/** Check if tree-sitter is available (a core grammar resolves somewhere). */
	isAvailable(): boolean {
		if (this.wasmAborted) return false;
		// Available if the core TS grammar resolves in ANY source dir — the bundled
		// `grammars/` counts even when web-tree-sitter/grammars is empty (no
		// postinstall on pnpm/bun, or a fresh CI checkout).
		if (this.resolveGrammarFile("tree-sitter-typescript.wasm")) return true;
		// Re-evaluate the legacy dir in case grammars were installed after start.
		const dir = this.findGrammarsDir();
		this.grammarsDir = dir;
		return !!dir && fs.existsSync(dir);
	}

	/** Check if specific language is supported */
	async isLanguageSupported(languageId: string): Promise<boolean> {
		if (this.wasmAborted) return false;
		if (!this.initialized) await this.init();
		const language = await this.loadLanguage(languageId);
		return language !== null;
	}

	/** Get loaded language for symbol extraction */
	getLanguage(languageId: string): TreeSitterLanguage | null {
		if (this.wasmAborted || this.retiredGrammars.has(languageId)) return null;
		return this.languages.get(languageId) || null;
	}

	// --- Structural Search ---

	/**
	 * Search for a structural pattern in files
	 *
	 * @param pattern - Pattern with metavariables (e.g., "console.log($MSG)")
	 * @param languageId - Language ID (typescript, python, etc.)
	 * @param rootDir - Directory to search
	 * @param options - Search options
	 * @returns Array of matches with captures
	 */
	async structuralSearch(
		pattern: string,
		languageId: string,
		rootDir: string,
		options: {
			maxResults?: number;
			fileFilter?: (path: string) => boolean;
		} = {},
	): Promise<StructuralMatch[]> {
		if (!this.initialized) {
			const ok = await this.init();
			if (!ok) return [];
		}

		let rules: readonly TreeSitterQuery[] = [];
		try {
			rules = queriesForLanguage(
				await this.queryLoader.loadQueries(rootDir),
				languageId,
			);
		} catch (err) {
			this.dbg(`Failed to load queries for ${rootDir}: ${err}`);
		}

		// Compile pattern into tree-sitter query
		this.dbg(`Compiling pattern: ${pattern.slice(0, 50)}...`);
		const compiled = await this.compileQuery(pattern, languageId, rules);
		if (!compiled) {
			this.dbg(`Pattern compilation failed`);
			return [];
		}
		this.dbg(`Pattern compiled, metavars: ${compiled.metavars.join(", ")}`);

		// Collect source files
		const files = this.collectFiles(rootDir, languageId, options.fileFilter);
		this.dbg(`Scanning ${files.length} files...`);

		const matches: StructuralMatch[] = [];
		const maxResults = options.maxResults ?? 50;

		for (const file of files) {
			if (matches.length >= maxResults) break;

			const fileMatches = await this.searchFileWithQuery(
				file,
				compiled.query,
				compiled.metavars,
				languageId,
				pattern,
				compiled.postFilter,
				compiled.postFilterParams,
			);
			matches.push(...fileMatches.matches);
		}

		return matches.slice(0, maxResults);
	}

	/**
	 * Run a preloaded query definition against a single file.
	 *
	 * Optimized for dispatch runner usage to avoid per-query directory scans.
	 */
	async runQueryOnFile(
		queryDef: TreeSitterQuery,
		filePath: string,
		languageId: string,
		options: { maxResults?: number } = {},
		contentOverride?: string,
	): Promise<StructuralMatch[]> {
		return (
			await this.runQueryChecked(
				queryDef,
				filePath,
				languageId,
				options,
				contentOverride,
			)
		).matches;
	}

	/**
	 * {@link runQueryOnFile} with what it drops (#5258): `ran` when the rule
	 * compiled and matched without error, `incompatible` when it does not apply
	 * to this grammar, `faulted` when a trap, a matching error or a grammar that
	 * would not load cost it its run.
	 */
	private async runQueryChecked(
		queryDef: TreeSitterQuery,
		filePath: string,
		languageId: string,
		options: { maxResults?: number } = {},
		contentOverride?: string,
	): Promise<{
		matches: StructuralMatch[];
		status: "ran" | "incompatible" | "faulted";
	}> {
		if (!this.initialized) {
			const ok = await this.init();
			if (!ok) return { matches: [], status: "faulted" };
		}

		// Compile against the language the FILE is parsed as, never the query's
		// own `language:` key. A Query is bound to the grammar it compiled
		// against; run it on a tree from another grammar and tree-sitter returns
		// zero matches forever — which is what the javascript→typescript rule
		// merge had been doing (31 queries per JS file, structurally unable to
		// fire). `getQueryCacheKey` already namespaces by language.
		const compiled = await this.compileRawQuery(
			queryDef.id,
			queryDef.query,
			queryDef.metavars,
			languageId,
			queryDef.post_filter,
			queryDef.post_filter_params,
		);
		if ("skipped" in compiled) {
			return { matches: [], status: compiled.skipped };
		}

		const found = await this.searchFileWithQuery(
			filePath,
			compiled.compiled.query,
			compiled.compiled.metavars,
			languageId,
			`${queryDef.id}\0${queryDef.query}`,
			compiled.compiled.postFilter,
			compiled.compiled.postFilterParams,
			contentOverride,
		);

		const maxResults = options.maxResults ?? 50;
		return {
			matches: found.matches.slice(0, maxResults),
			status: found.failed ? "faulted" : "ran",
		};
	}

	/**
	 * Run a whole rule set against one file in a SINGLE tree walk (#675).
	 *
	 * Calling `runQueryOnFile` per rule re-walks the tree once per rule — ~34
	 * walks per file on a project scan, measured at 3.3× the cost of one
	 * combined query for byte-identical matches. Patterns are concatenated in
	 * rule order and `match.patternIndex` maps back to the owning rule, so
	 * per-rule metavars, predicates, post-filters and caps still apply and
	 * results stay grouped in rule order. Rules that don't compile against this
	 * language are dropped individually (never poisoning the batch), and a
	 * combined query that fails to compile falls back to per-rule execution.
	 */
	async runQueriesOnFile(
		queryDefs: TreeSitterQuery[],
		filePath: string,
		languageId: string,
		options: { maxResults?: number } = {},
		contentOverride?: string,
	): Promise<Array<{ queryDef: TreeSitterQuery; match: StructuralMatch }>> {
		const run = await this.runQueriesChecked(
			queryDefs,
			filePath,
			languageId,
			options,
			contentOverride,
		);
		return run.parsed ? run.value.matches : [];
	}

	/**
	 * {@link runQueriesOnFile} with the outcome it drops (#5258): `parsed: false`
	 * when the file was not parsed (no runtime, no grammar, an unreadable file, a
	 * wasm trap), and `complete: false` when it was parsed but a rule was lost to
	 * a runtime fault or none ran, with the matches that were found kept. Zero
	 * matches from a complete run are an answer; `[]` from the flat form is not
	 * one. The dispatch runner and the project scan read this form.
	 */
	async runQueriesChecked(
		queryDefs: TreeSitterQuery[],
		filePath: string,
		languageId: string,
		options: { maxResults?: number } = {},
		contentOverride?: string,
	): Promise<ParsedTreeOutcome<CheckedQueryRun>> {
		if (queryDefs.length === 0) {
			return { parsed: true, value: { matches: [], complete: true } };
		}
		if (!this.initialized) {
			const ok = await this.init();
			if (!ok) return NOT_PARSED;
		}
		const maxResults = options.maxResults ?? 50;

		const batch = await this.compileQueryBatch(queryDefs, languageId, true);
		if (!batch) {
			// A file that does not parse fails every rule alike, and each per-rule
			// run below answers `[]` for it, so ask once (the tree is cached).
			const probe = await this.parseFileAndUse(
				filePath,
				languageId,
				contentOverride,
				() => true,
				"runQueriesOnFile",
			);
			if (!probe.parsed) return probe;
			// Fallback: one walk per rule, preserving rule order.
			const results: CheckedQueryRun["matches"] = [];
			let ran = 0;
			let faulted = 0;
			for (const queryDef of queryDefs) {
				const run = await this.runQueryChecked(
					queryDef,
					filePath,
					languageId,
					options,
					contentOverride,
				);
				if (run.status === "ran") ran++;
				else if (run.status === "faulted") faulted++;
				for (const match of run.matches) results.push({ queryDef, match });
			}
			// No rule ran, or one was lost to a fault: the matches stand, the rest of
			// the file is unchecked (#5258).
			return {
				parsed: true,
				value: { matches: results, complete: ran > 0 && faulted === 0 },
			};
		}
		const perQuery = new Map<number, StructuralMatch[]>();
		let matchingFailed = false;
		const outcome = await this.parseFileAndUse(
			filePath,
			languageId,
			contentOverride,
			(tree) => {
				try {
					const rootNode = tree.rootNode;
					const invocationState: { reactContext?: boolean } = {};
					for (const match of batch.query.matches(rootNode)) {
						const owner = batch.ownerOfPattern[match.patternIndex];
						if (owner === undefined) continue;
						const bucket = perQuery.get(owner) ?? [];
						if (bucket.length >= maxResults) continue;
						const entry = batch.entries[owner];
						const captures: Record<string, TreeSitterNode> = {};
						for (const capture of match.captures) {
							if (entry.metavars.includes(capture.name)) {
								captures[capture.name] = capture.node;
							}
						}
						if (!this.evaluatePredicates(batch.query, match)) continue;
						if (
							entry.postFilter &&
							!evaluatePostFilter(
								entry.postFilter,
								entry.postFilterParams,
								captures,
								rootNode,
								invocationState,
								this.postFilterEnv,
							)
						) {
							continue;
						}
						if (match.captures.length === 0) continue;
						const firstNode = match.captures[0].node;
						const textCaptures: Record<string, string> = {};
						for (const [name, node] of Object.entries(captures)) {
							textCaptures[name] = (node as TreeSitterNode).text;
						}
						bucket.push({
							file: filePath,
							line: firstNode.startPosition.row + 1,
							column: firstNode.startPosition.column + 1,
							matchedText: firstNode.text,
							nodeType: firstNode.type as string | undefined,
							captures: textCaptures,
						});
						perQuery.set(owner, bucket);
					}
				} catch (err) {
					matchingFailed = true;
					this.reportWasmAbort(err);
					this.dbg(`Batched query matching error: ${err}`);
				}
			},
			// #3678 F4: the scanner and the dispatch runner run different rule
			// sets under this one call site.
			`runQueriesOnFile\0${batch.key}`,
		).finally(() => this.releaseQueryBatch(batch));
		if (!outcome.parsed) return outcome;

		const results: CheckedQueryRun["matches"] = [];
		for (let i = 0; i < batch.entries.length; i++) {
			for (const match of perQuery.get(i) ?? []) {
				results.push({ queryDef: batch.entries[i].queryDef, match });
			}
		}
		// A matching error after some matches were accepted keeps them: the run is
		// partial, not unparsed. A rule the batch lost to a trap says the same.
		return {
			parsed: true,
			value: {
				matches: results,
				complete: !matchingFailed && batch.faultedRules === 0,
			},
		};
	}

	/**
	 * Compile `queryDefs` into one multi-pattern Query for `languageId`, with a
	 * pattern-index → rule map. Cached per language + rule-set identity.
	 */
	private async compileQueryBatch(
		queryDefs: TreeSitterQuery[],
		languageId: string,
		retain = false,
	): Promise<QueryBatch | null> {
		const cacheKey = this.getQueryCacheKey(
			`batch:${queryBatchIdentity(queryDefs)}`,
			languageId,
		);
		const cached = this.queryBatchCache.get(cacheKey);
		if (cached !== undefined) {
			this.queryBatchCache.delete(cacheKey);
			this.queryBatchCache.set(cacheKey, cached);
			if (retain && cached) this.retainQueryBatch(cached);
			return cached;
		}
		const inFlight = this.queryBatchBuilds.get(cacheKey);
		if (inFlight) {
			// Lease rule (#4207 F9): a waiter counts its lease when it joins, not
			// when the shared build resolves — a heal that lands between the
			// publication and a late retain would otherwise dispose the native
			// Query under every coalesced scan. A build that has already decided
			// drained its counter, so the lease goes onto the batch directly.
			if (retain) {
				const decided = inFlight.lease.batch;
				if (decided === undefined) inFlight.lease.count++;
				else if (decided) this.retainQueryBatch(decided);
			}
			return inFlight.promise;
		}

		const lease: QueryBatchLease = { count: retain ? 1 : 0, batch: undefined };
		const promise = this.compileQueryBatchOnce(queryDefs, languageId, lease);
		const build: QueryBatchBuild = { promise, lease };
		this.queryBatchBuilds.set(cacheKey, build);
		try {
			// The owner's lease is already counted in `lease`; the publication
			// section moves it onto the batch, so no retain happens here.
			return await promise;
		} finally {
			if (this.queryBatchBuilds.get(cacheKey) === build) {
				this.queryBatchBuilds.delete(cacheKey);
			}
		}
	}

	private async compileQueryBatchOnce(
		queryDefs: TreeSitterQuery[],
		languageId: string,
		lease: QueryBatchLease,
	): Promise<QueryBatch | null> {
		// Same key as `compileQueryBatch` computed (see `queryBatchIdentity`).
		const cacheKey = this.getQueryCacheKey(
			`batch:${queryBatchIdentity(queryDefs)}`,
			languageId,
		);
		const inputKeys = [
			cacheKey,
			...queryDefs.map((queryDef) =>
				this.getQueryCacheKey(
					`raw:${queryDef.id}:${queryDef.query}`,
					languageId,
				),
			),
		];
		const cached = this.queryBatchCache.get(cacheKey);
		if (cached !== undefined) {
			this.queryBatchCache.delete(cacheKey);
			this.queryBatchCache.set(cacheKey, cached);
			// Defensive: the caller checked this key in the same synchronous
			// section, so nothing can have published in between. Settled anyway,
			// because a counted lease that no batch receives would be released
			// against another consumer's count (#4207 F9).
			return this.takeQueryBatchLeases(lease, cached);
		}
		const healEpoch = this.queryBatchHealEpoch;

		// A loadLanguage() failure is transient (offline lazy grammar fetch,
		// transient mid-scan load error) — do NOT cache null for it, or every
		// later scan pays the ~3.3x per-rule fallback for the process lifetime
		// (#889). Retry on the next call, bounded so a grammar that never loads
		// doesn't re-attempt every scan.
		const language = await this.loadLanguage(languageId);
		if (!language) {
			const failures = (this.queryBatchLoadFailures.get(cacheKey) ?? 0) + 1;
			if (failures >= QUERY_BATCH_MAX_LOAD_FAILURES) {
				this.dbg(
					`Batch: grammar for ${languageId} failed to load ${failures} times — caching miss`,
				);
				this.queryBatchLoadFailures.delete(cacheKey);
				this.cacheQueryBatch(cacheKey, null, inputKeys);
			} else {
				this.queryBatchLoadFailures.set(cacheKey, failures);
			}
			return this.takeQueryBatchLeases(lease, null);
		}
		this.queryBatchLoadFailures.delete(cacheKey);

		// #3707: a compile that trapped this build makes the result degraded (a
		// rule skipped, or the batch nulled). A transient trap must not stay
		// cached for the process, so such a build is not cached below.
		let trapped = false;
		// One entry per query source (#3605): the combined compile is charged to
		// the batch key, each probe to the rule's raw-query key, which
		// `compileRawQuery` shares. A charged key is never compiled again, so
		// its cached result is permanent either way.
		const batchInput = wasmQueryInput(cacheKey);

		const build = async (): Promise<QueryBatch | null> => {
			if (this.wasmInputTraps(batchInput) > 1) return null;
			const Query = (await loadWebTreeSitter()).Query;

			// Shipped rules skip the per-rule probe (#5260): it costs more than the
			// combined compile, and a one-shot process (the Claude Code edit hook)
			// pays it on every edit. `tree-sitter-rule-compile-guard.test.ts`
			// compiles each of them alone instead. Offsets cannot replace that: a
			// rule may borrow a neighbour's capture and compile only when joined.
			// Once an input has trapped, the probes name the rule and decay its
			// entry, so they run again.
			if (
				this.trappedInputs.size === 0 &&
				queryDefs.every((queryDef) => isBundledQueryFile(queryDef.filePath))
			) {
				try {
					const sources = queryDefs.map((queryDef) => queryDef.query);
					// biome-ignore lint/suspicious/noExplicitAny: Language type compatibility
					const query = new Query(language as any, sources.join("\n"));
					return newQueryBatch(cacheKey, query, {
						entries: queryDefs.map(queryBatchEntry),
						ownerOfPattern: patternOwners(query, sources),
						faultedRules: 0,
					});
				} catch (err) {
					// none: the probes below compile each rule and report the one at fault.
					if (this.reportWasmAbort(err, batchInput)) return null;
					this.dbg(`Batch: probing each rule for ${languageId}: ${err}`);
				}
			}

			const probed = this.probeBatchRules(
				Query,
				language,
				queryDefs,
				languageId,
			);
			trapped = probed.trapped;
			if (probed.aborted || probed.entries.length === 0) return null;

			try {
				// biome-ignore lint/suspicious/noExplicitAny: Language type compatibility
				const query = new Query(language as any, probed.sources.join("\n"));
				if (query.patternCount() !== probed.ownerOfPattern.length) {
					this.dbg(
						`Batch pattern count mismatch for ${languageId} (${query.patternCount()} vs ${probed.ownerOfPattern.length}) — falling back`,
					);
					return null;
				}
				this.clearWasmInput(batchInput, true);
				return newQueryBatch(cacheKey, query, probed);
			} catch (err) {
				if (this.reportWasmAbort(err, batchInput)) return null;
				if (classifyTreeSitterWasmError(err) === "trap") trapped = true;
				this.dbg(`Batch compile failed for ${languageId}: ${err}`);
				return null;
			}
		};

		const batch = await build();
		const published = !trapped && this.queryBatchHealEpoch === healEpoch;
		// Lease rule (#4207 F9): the consumers counted at join take their leases
		// before the batch becomes visible, in the same synchronous section that
		// publishes it.
		this.takeQueryBatchLeases(lease, batch);
		if (published) {
			this.cacheQueryBatch(cacheKey, batch, inputKeys);
		} else {
			// Disposal rule (#4207 F10): a batch this build does not publish is
			// unreachable through the cache, so retire it here and let the last
			// consumer's release free the native Query. Without this, every
			// epoch-skipped or trapped build leaks one Query for the process
			// lifetime, and nothing the process reclaims bounds the count.
			this.retireQueryBatch(batch);
		}
		return batch;
	}

	/**
	 * Compile each rule on its own, so a rule that cannot compile here is named
	 * and left out instead of failing the combined compile.
	 */
	private probeBatchRules(
		// biome-ignore lint/suspicious/noExplicitAny: Query constructor from web-tree-sitter
		Query: any,
		language: unknown,
		queryDefs: TreeSitterQuery[],
		languageId: string,
	): ProbedRules {
		const probed: ProbedRules = {
			entries: [],
			sources: [],
			ownerOfPattern: [],
			faultedRules: 0,
			trapped: false,
			aborted: false,
		};
		for (const queryDef of queryDefs) {
			let patternCount: number;
			const probeInput = wasmQueryInput(
				this.getQueryCacheKey(
					`raw:${queryDef.id}:${queryDef.query}`,
					languageId,
				),
			);
			if (this.wasmInputTraps(probeInput) > 1) {
				this.dbg(`Batch: skipping ${queryDef.id}, its compile trapped twice`);
				probed.faultedRules++;
				continue;
			}
			try {
				const probe = new Query(language, queryDef.query);
				patternCount = probe.patternCount();
				probe.delete?.();
				this.clearWasmInput(probeInput, true);
			} catch (err) {
				if (this.reportWasmAbort(err, probeInput)) {
					probed.aborted = true;
					return probed;
				}
				if (classifyTreeSitterWasmError(err) === "trap") {
					probed.trapped = true;
					probed.faultedRules++;
				}
				// A rule that can't compile against THIS grammar is simply not
				// applicable here (e.g. a `type_annotation` pattern on javascript).
				this.dbg(`Batch: skipping ${queryDef.id} for ${languageId}: ${err}`);
				this.reportQueryCompileFailure(queryDef.id, languageId, err);
				continue;
			}
			const owner = probed.entries.length;
			probed.entries.push(queryBatchEntry(queryDef));
			probed.sources.push(queryDef.query);
			for (let i = 0; i < patternCount; i++) probed.ownerOfPattern.push(owner);
		}
		return probed;
	}

	/**
	 * Convert pattern to tree-sitter query
	 * First tries to load from query files, then falls back to inline patterns
	 */
	private patternToQuery(
		pattern: string,
		rules: readonly TreeSitterQuery[],
	): {
		query: string;
		metavars: string[];
		postFilter?: string;
		// biome-ignore lint/suspicious/noExplicitAny: Post filter params
		postFilterParams?: any;
		queryDef?: TreeSitterQuery;
	} {
		// Try to find matching query from loaded files
		const loadedQuery = this.queryLoader.findMatchingQuery(pattern, rules);

		if (loadedQuery) {
			this.dbg(`Using loaded query: ${loadedQuery.id}`);
			return {
				query: loadedQuery.query,
				metavars: loadedQuery.metavars,
				postFilter: loadedQuery.post_filter,
				postFilterParams: loadedQuery.post_filter_params,
				queryDef: loadedQuery,
			};
		}

		// Fallback to inline patterns
		return this.getInlinePattern(pattern);
	}

	/**
	 * Inline patterns as fallback when no query file matches
	 */
	private getInlinePattern(pattern: string): {
		query: string;
		metavars: string[];
		postFilter?: string;
		// biome-ignore lint/suspicious/noExplicitAny: Post filter params
		postFilterParams?: any;
	} {
		// Pattern: async function $NAME($$$PARAMS) { $BODY }
		if (pattern.includes("async function") && pattern.includes("$NAME")) {
			return {
				query: `(function_declaration
					"async"
					name: (identifier) @NAME
					parameters: (formal_parameters) @PARAMS
					body: (statement_block) @BODY)`,
				metavars: ["NAME", "PARAMS", "BODY"],
			};
		}

		// Pattern: console.$METHOD($MSG)
		if (pattern.includes("console")) {
			return {
				query: `(call_expression
					function: (member_expression
						object: (identifier) @OBJ (#eq? @OBJ "console")
						property: (property_identifier) @METHOD)
					arguments: (arguments) @ARGS)`,
				metavars: ["OBJ", "METHOD", "ARGS"],
			};
		}

		// Pattern: function $NAME($$$PARAMS) { $BODY } - match long parameter lists
		if (pattern.includes("function $NAME") && pattern.includes("PARAMS")) {
			return {
				query: `(function_declaration
					name: (identifier) @NAME
					parameters: (formal_parameters) @PARAMS
					body: (statement_block) @BODY)`,
				metavars: ["NAME", "PARAMS", "BODY"],
				postFilter: "count_params",
				postFilterParams: { min_params: 6 },
			};
		}

		// Pattern: promise chains with .then().catch().then() - 3+ levels
		if (pattern.includes(".then") && pattern.includes(".catch")) {
			return {
				query: `(call_expression
					function: (member_expression
						object: (call_expression
							function: (member_expression
								object: (call_expression
									function: (member_expression
										property: (property_identifier) @M1)
									arguments: (arguments))
								property: (property_identifier) @M2)
							arguments: (arguments))
						property: (property_identifier) @M3)
					arguments: (arguments))
					(#match? @M1 "^(then|catch)$")
					(#match? @M2 "^(then|catch)$")
					(#match? @M3 "^(then|catch)$")`,
				metavars: ["M1", "M2", "M3"],
			};
		}

		// Fallback: try to create a simple identifier capture
		const simpleMatch = pattern.match(/\$([A-Z_][A-Z0-9_]*)/);
		if (simpleMatch) {
			const name = simpleMatch[1];
			return {
				query: `(identifier) @${name}`,
				metavars: [name],
			};
		}

		// If we can't convert, return empty to trigger fallback
		return { query: "", metavars: [] };
	}

	/**
	 * Inject native tree-sitter predicates into S-expression query
	 * This moves text filtering to WASM for better performance
	 */
	/** Generate cache key for compiled query */
	private getQueryCacheKey(pattern: string, languageId: string): string {
		// Full pattern text as the key. The previous 32-bit hash could collide
		// across rules and permanently poison a cache slot with the wrong
		// compiled query (or a null meant for a different rule set) (#889).
		return `${languageId}:${pattern}`;
	}

	/** Compile a pattern into a tree-sitter Query with caching */
	private async compileQuery(
		pattern: string,
		languageId: string,
		rules: readonly TreeSitterQuery[],
	): Promise<{
		query: any;
		metavars: string[];
		postFilter?: string;
		postFilterParams?: unknown;
	} | null> {
		const {
			query: queryStr,
			metavars,
			postFilter,
			postFilterParams,
		} = this.patternToQuery(pattern, rules);
		const rule = { metavars, postFilter, postFilterParams };
		// Two projects can define one pattern's rule differently, so the key holds
		// the query and only the compiled query is cached (#6591).
		const cacheKey = this.getQueryCacheKey(
			`${pattern}:${queryStr}`,
			languageId,
		);

		// Check cache first
		if (this.queryCache.has(cacheKey)) {
			this.dbg(`Query cache hit: ${cacheKey}`);
			const cached = this.queryCache.get(cacheKey);
			this.queryCache.delete(cacheKey);
			this.queryCache.set(cacheKey, cached);
			return { ...cached, ...rule };
		}

		// #3605: a query whose compile trapped twice is not compiled again.
		const input = wasmQueryInput(cacheKey);
		if (this.wasmInputTraps(input) > 1) return null;

		const language = await this.loadLanguage(languageId);
		if (!language) {
			this.dbg(`Could not load language ${languageId}`);
			return null;
		}

		this.dbg(`Query string: ${queryStr.slice(0, 100)}...`);

		try {
			// biome-ignore lint/suspicious/noExplicitAny: Query constructor
			const Query = (await loadWebTreeSitter()).Query;
			// biome-ignore lint/suspicious/noExplicitAny: Language type compatibility
			const query = new Query(language as any, queryStr);
			this.dbg(`Query compiled with ${query.patternCount()} patterns`);

			// #3678 F-A: a successful compile drops this query source's entry.
			this.clearWasmInput(input);
			this.cacheQuery(cacheKey, { query });
			return { query, ...rule };
		} catch (err) {
			this.reportWasmAbort(err, input);
			this.dbg(`Query compilation failed: ${err}`);
			return null;
		}
	}

	/** Compile a raw tree-sitter query string with caching */
	private async compileRawQuery(
		queryId: string,
		queryStr: string,
		metavars: string[],
		languageId: string,
		postFilter?: string,
		postFilterParams?: unknown,
	): Promise<RawCompile> {
		const cacheKey = this.getQueryCacheKey(
			`raw:${queryId}:${queryStr}`,
			languageId,
		);
		// Another project's rule can share the id and query, so these never come
		// from the cache (#6591).
		const rule = { metavars, postFilter, postFilterParams };

		if (this.queryCache.has(cacheKey)) {
			const cached = this.queryCache.get(cacheKey);
			this.queryCache.delete(cacheKey);
			this.queryCache.set(cacheKey, cached);
			return { compiled: { ...cached, ...rule } };
		}

		// #3605: a query whose compile trapped twice is not compiled again.
		const input = wasmQueryInput(cacheKey);
		if (this.wasmInputTraps(input) > 1) return { skipped: "faulted" };

		const language = await this.loadLanguage(languageId);
		if (!language) return { skipped: "faulted" };

		try {
			// biome-ignore lint/suspicious/noExplicitAny: Query constructor from web-tree-sitter
			const Query = (await loadWebTreeSitter()).Query;
			// biome-ignore lint/suspicious/noExplicitAny: Language type compatibility
			const query = new Query(language as any, queryStr);
			// #3678 F-A: a successful compile drops this query source's entry.
			this.clearWasmInput(input);
			this.cacheQuery(cacheKey, { query });
			return { compiled: { query, ...rule } };
		} catch (err) {
			this.reportWasmAbort(err, input);
			this.dbg(`Raw query compilation failed (${queryId}): ${err}`);
			this.reportQueryCompileFailure(queryId, languageId, err);
			// A trap is this run's fault; any other compile error means the rule
			// does not apply to this grammar (#5258).
			return {
				skipped:
					classifyTreeSitterWasmError(err) === "trap"
						? "faulted"
						: "incompatible",
			};
		}
	}

	private reportedCompileFailures = new Set<string>();

	/** Warn once per rule+grammar pair whose query fails to compile — a silently-dead rule needs a trail. */
	private reportQueryCompileFailure(
		ruleId: string,
		languageId: string,
		err: unknown,
	): void {
		// Keyed by rule AND language: a rule can be dispatched against more than one
		// grammar (`queriesForLanguage` hands the typescript set to tsx too), and
		// failing on one must not mute the report for the others.
		const key = `${ruleId}:${languageId}`;
		if (this.reportedCompileFailures.has(key)) return;
		this.reportedCompileFailures.add(key);
		logTreeSitterDiagnostic({
			subsystem: "tree-sitter-client",
			languageId,
			message:
				`tree-sitter rule '${ruleId}' failed to compile against '${languageId}' — ` +
				`matches for this rule are silently dropped rather than reported. ` +
				`Fix the query in the rule definition to re-enable it. (${err})`,
			metadata: { ruleId },
		});
	}

	private reportedMissingPostFilters = new Set<string>();
	private reportedPostFilterFailures = new Set<string>();

	/** Keep a failed post-filter match and leave a bounded diagnostic trail. */
	private reportPostFilterFailure(postFilter: string, reason: string): void {
		if (this.reportedPostFilterFailures.has(postFilter)) return;
		this.reportedPostFilterFailures.add(postFilter);
		logTreeSitterDiagnostic({
			subsystem: "tree-sitter-client",
			message:
				`tree-sitter rule post_filter '${postFilter}' failed — ` +
				`keeping the diagnostic (fail-open): ${reason}.`,
			metadata: { postFilter },
		});
	}

	/** Warn once per unimplemented post_filter — a silent rule needs a trail. */
	private reportMissingPostFilter(postFilter: string): void {
		if (this.reportedMissingPostFilters.has(postFilter)) return;
		this.reportedMissingPostFilters.add(postFilter);
		logTreeSitterDiagnostic({
			subsystem: "tree-sitter-client",
			message:
				`tree-sitter rule post_filter '${postFilter}' is not implemented — ` +
				`matches for the rules using it are suppressed rather than reported unfiltered. ` +
				`Implement it in evaluatePostFilter (clients/tree-sitter-post-filters.ts) to re-enable them.`,
			metadata: { postFilter },
		});
	}

	/**
	 * Latch so the "textPredicates is malformed" diagnostic log line fires once
	 * per `TreeSitterClient` instance for the life of the process (this client is
	 * a process-wide singleton in production — see clients/tree-sitter-shared.ts),
	 * not once per call. This gates ONLY the log line: process-wide log volume is
	 * the concern here, not the user-facing degradation record below, which must
	 * re-arm every session (see recordDegradationOnce) — including for a Query
	 * object the LRU query cache (queryCache/queryBatchCache above) kept alive
	 * across a session boundary, since the cache is evicted, never cleared.
	 */
	private textPredicatesInvalidLogged = false;

	/**
	 * Typed accessor for `query.textPredicates`. If the property is missing or the
	 * wrong shape — e.g. a future web-tree-sitter upgrade renames or removes it —
	 * `query.textPredicates?.[i] ?? []` would silently mean "no predicates for this
	 * pattern," passing every match through unfiltered. That's a silent fail-open on
	 * #match?/#eq? predicates that rules rely on for correctness, and because this
	 * runs for every match of every query, it would zero out ALL structural matches
	 * across every language while pi-lens reports "no issues found." Fail loud (log
	 * once per client instance, record a degradation so it reaches the user) and
	 * closed (report the query has no usable predicates) instead of guessing.
	 *
	 * No WeakSet short-circuit for already-known-bad queries here (#1523 review
	 * R1): `Array.isArray` is O(1), so memoizing it buys nothing, and a
	 * process-lifetime WeakSet would make the SAME cached Query object (the query
	 * cache is LRU-evicted, never cleared) skip straight past
	 * `recordDegradationOnce` on every call after the first — which is exactly
	 * what made the degradation record fail to re-arm across a session boundary
	 * for a query the cache kept warm. `recordDegradationOnce` itself is called
	 * unconditionally on every invalid check; the ledger's own once-per-kind/
	 * subject dedupe (cleared by resetDegradationLedger, which handleSessionStart
	 * calls first thing — clients/runtime-session.ts) is the single source of
	 * truth for "how often does this actually get recorded."
	 */
	// biome-ignore lint/suspicious/noExplicitAny: web-tree-sitter Query instances
	private hasValidTextPredicates(query: any): boolean {
		const valid = Array.isArray(query?.textPredicates);
		if (!valid) {
			if (!this.textPredicatesInvalidLogged) {
				this.textPredicatesInvalidLogged = true;
				logTreeSitterDiagnostic({
					subsystem: "tree-sitter-client",
					message:
						"web-tree-sitter Query.textPredicates is missing or not an array — " +
						"#match?/#eq? predicates cannot be evaluated. Failing CLOSED: matches " +
						"for this query are dropped rather than reported unfiltered.",
					metadata: { textPredicatesType: typeof query?.textPredicates },
				});
			}
			// User-facing signal (#1523 review F1). Called unconditionally on every
			// invalid check (not gated by a client-lifetime latch) so it re-arms
			// every session, per the R1 fix above.
			recordDegradationOnce({
				kind: "query-predicates-invalid",
				subject: "web-tree-sitter",
				reason:
					"Query.textPredicates is missing or not an array — #match?/#eq? " +
					"predicates cannot be evaluated; structural matches relying on them " +
					"are dropped fail-closed",
			});
		}
		return valid;
	}

	/**
	 * Evaluate text predicates (#match?, #eq?) for a query match. web-tree-sitter
	 * 0.25's `Query.matches()` DOES apply these predicates itself (probed on the
	 * shipped grammars — see clients/tree-sitter-symbol-extractor.ts), so this is a
	 * belt-and-braces re-filter, not a workaround for missing enforcement. It also
	 * doubles as the fail-closed guard (#1523): if `query.textPredicates` is ever
	 * missing or malformed, this drops the match instead of assuming it already
	 * passed upstream.
	 */
	// biome-ignore lint/suspicious/noExplicitAny: web-tree-sitter types
	private evaluatePredicates(query: any, match: any): boolean {
		if (!this.hasValidTextPredicates(query)) return false;
		// `?.` guards a post-validation removal of the property (e.g. a later
		// mutation strips it after the first successful check) so the read can't
		// throw here — an uncaught throw would be swallowed by the outer try/catch
		// in searchFileWithQuery and silently zero out matches for the whole file.
		const predicates: Array<(captures: unknown) => boolean> =
			query.textPredicates?.[match.patternIndex] ?? [];
		return predicates.every((fn) => fn(match.captures));
	}

	/** Search a single file using tree-sitter Query */
	private async searchFileWithQuery(
		filePath: string,
		// biome-ignore lint/suspicious/noExplicitAny: Query type from web-tree-sitter
		query: any,
		metavars: string[],
		languageId: string,
		queryKey: string,
		postFilter?: string,
		// biome-ignore lint/suspicious/noExplicitAny: Post filter params
		postFilterParams?: any,
		contentOverride?: string,
	): Promise<{ matches: StructuralMatch[]; failed: boolean }> {
		const matches: StructuralMatch[] = [];
		let failed = false;

		const outcome = await this.parseFileAndUse(
			filePath,
			languageId,
			contentOverride,
			(tree) => {
				try {
					const rootNode = tree.rootNode;
					const invocationState: { reactContext?: boolean } = {};
					const queryMatches = query.matches(rootNode);

					for (const match of queryMatches) {
						const captures: Record<string, TreeSitterNode> = {};

						for (const capture of match.captures) {
							if (metavars.includes(capture.name)) {
								captures[capture.name] = capture.node;
							}
						}

						// Belt-and-braces re-check of #match?/#eq? predicates (web-tree-sitter
						// 0.25's Query.matches() already applies them) plus the fail-closed
						// guard for a malformed query.textPredicates (see evaluatePredicates).
						if (!this.evaluatePredicates(query, match)) {
							continue;
						}

						if (
							postFilter &&
							!evaluatePostFilter(
								postFilter,
								postFilterParams,
								captures,
								rootNode,
								invocationState,
								this.postFilterEnv,
							)
						) {
							continue;
						}

						if (match.captures.length > 0) {
							const firstNode = match.captures[0].node;
							const textCaptures: Record<string, string> = {};
							for (const [name, node] of Object.entries(captures)) {
								textCaptures[name] = (node as TreeSitterNode).text;
							}
							matches.push({
								file: filePath,
								line: firstNode.startPosition.row + 1,
								column: firstNode.startPosition.column + 1,
								matchedText: firstNode.text,
								nodeType: firstNode.type as string | undefined,
								captures: textCaptures,
							});
						}
					}

					if (matches.length > 0) {
						this.dbg(
							`Found ${matches.length} matches in ${path.basename(filePath)}`,
						);
					}
				} catch (err) {
					failed = true;
					this.reportWasmAbort(err);
					this.dbg(`Query matching error: ${err}`);
				}
			},
			// #3678 F4: every rule and pattern searched here is its own consumer.
			`runQueryOnFile\0${queryKey}`,
		);

		return { matches, failed: failed || !outcome.parsed };
	}

	/** Collect source files for a language */
	private collectFiles(
		dir: string,
		languageId: string,
		fileFilter?: (path: string) => boolean,
	): string[] {
		const files: string[] = [];
		const extensions = this.getExtensionsForLanguage(languageId);
		const rootDir = path.resolve(dir);
		const ignoreMatcher = getProjectIgnoreMatcher(rootDir);

		// Hard cap on the walk itself (not just result collection). The per-file
		// `maxResults` break upstream only stops gathering matches *after* the walk
		// has already enumerated the whole tree — so a misrooted structuralSearch
		// would still synchronously read every directory. Bound the walk (#262).
		const scan = (d: string) => {
			if (files.length >= TREE_SITTER_MAX_SCAN_FILES) return;
			try {
				const entries = fs.readdirSync(d, { withFileTypes: true });
				for (const entry of entries) {
					if (files.length >= TREE_SITTER_MAX_SCAN_FILES) return;
					const full = path.join(d, entry.name);
					if (entry.isDirectory()) {
						if (isExcludedDirName(entry.name)) continue;
						if (ignoreMatcher.isIgnored(full, true)) continue;
						scan(full);
					} else if (extensions.some((ext) => entry.name.endsWith(ext))) {
						if (ignoreMatcher.isIgnored(full, false)) continue;
						if (!fileFilter || fileFilter(full)) {
							files.push(full);
						}
					}
				}
			} catch {}
		};

		scan(rootDir);
		return files;
	}

	/**
	 * Get file extensions for a language. Hand-kept sibling of the registry
	 * (docs/invariants/language-config.md): a new row copies
	 * `extensionsForLanguage(id)` until the table is folded onto it.
	 */
	private getExtensionsForLanguage(languageId: string): string[] {
		const mapping: Record<string, string[]> = {
			typescript: [".ts", ".mts", ".cts"],
			tsx: [".tsx"],
			javascript: [".js", ".mjs", ".cjs"],
			python: [".py"],
			rust: [".rs"],
			go: [".go"],
			java: [".java"],
			kotlin: [".kt", ".kts"],
			dart: [".dart"],
			c: [".c", ".h"],
			cpp: [".cpp", ".hpp", ".cc", ".hh"],
			elixir: [".ex", ".exs"],
			ruby: [".rb"],
			groovy: [".groovy", ".gvy", ".gy", ".gsh"],
		};
		return mapping[languageId] || [];
	}
}

// --- Simplified Pattern Search (regex fallback) ---
