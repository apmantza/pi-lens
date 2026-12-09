/**
 * The kernel registry (#6001): one row per shared kernel, read by the one
 * sweep that enforces them all (`tests/config/kernel-registry-sweep.test.ts`).
 *
 * A row names the module that owns the kernel, the primitives that bypass it,
 * and the pinned exceptions. The sweep scans the shipped runtime (`clients/`,
 * `tools/`, `mcp/` and `index.ts`, without tests) and refuses every site of a
 * primitive outside the owner unless its `<file>#<primitive>` row admits it:
 *
 * - a site in a file with no row is red;
 * - a row's count is a ceiling (one-sided, `auditSymbolCounts`): a fix that
 *   removes a site needs no edit here, and a rise is red;
 * - a row whose file left the scanned tree is red, so it cannot pre-admit a
 *   file that comes back;
 * - every row needs a reason of at least {@link MIN_REASON_LENGTH} characters.
 *
 * The exception list only shrinks: a new row is a new bypass, and its PR body
 * names why the owner cannot take it. A change that introduces a shared
 * kernel adds its row in the same commit.
 *
 * Each primitive's matcher parses or blanks the source before it matches, so
 * a comment is never code and a string counts only where the matcher says so
 * (`docs/engineering-principles.md` "Detectors match code, not prose"). An
 * aliased or computed reach of a primitive is a site, not a pass; each
 * matcher's admitted forms and named misses are in its own module header.
 */

import { scanPathIdentitySites } from "./path-identity-scan.js";
import { isUnadmittedShape, scanFileSource } from "./project-json-read-scan.js";
import { auditSymbolCounts } from "./sweep-kit.js";

/** One site of a primitive, as a matcher reports it. */
export interface KernelSite {
	readonly primitive: string;
	/** 1-based line. */
	readonly line: number;
	/** Which form matched, for a legible failure. */
	readonly form: string;
}

export interface KernelException {
	/** The most sites of this primitive the file may hold (a ceiling). */
	readonly count: number;
	/** Why these sites are not owed to the owner. */
	readonly reason: string;
}

export interface Kernel {
	readonly id: string;
	/** Repo-relative posix path of the module that owns the kernel; never scanned. */
	readonly owner: string;
	/** Each primitive's id, with the floor its live population must clear. */
	readonly primitives: Readonly<Record<string, number>>;
	/** Every site of a primitive in one source text. Pure: no file access. */
	readonly match: (source: string) => readonly KernelSite[];
	/** `<file>#<primitive>` → the pinned exception, sorted by key. */
	readonly exceptions: Readonly<Record<string, KernelException>>;
	/** What a red tells the author to do. */
	readonly remedy: string;
}

/** The shipped runtime the sweep scans: these trees, plus {@link SCAN_ROOT_FILES}. */
export const SCAN_ROOTS: readonly string[] = ["clients", "tools", "mcp"];
export const SCAN_ROOT_FILES: readonly string[] = ["index.ts"];
/** About half of the 567 runtime files on the authoring head (2026-12-10). */
export const MIN_SCANNED_FILES = 265;
export const MIN_REASON_LENGTH = 30;

// ── path identity (#4689, #4966, #5970) ─────────────────────────────────────

const DEPENDENCY_CHECKER_KEYS =
	"importCache (`importsChanged`) and scanInFlight (`runFullScan`'s in-flight dedupe) are spelling memos: each is written and read by the same `path.resolve` of the caller's value, and a second spelling costs a duplicate parse or scan. circularFiles is NOT one form: `parseMadgeCycles` writes madge's report resolved under the project root's spelling, while `isInCircular` and `checkFile`'s cache hit read the checked file's own spelling, so a file spelled outside the root's spelling misses its cycle on a cache hit. That split is an open defect on its own seam, not a URI site, and stays pinned here until its fix (#5970 PR body, Accepted residuals)";

const HELM_RENDER_KEYS =
	"sourceByRendered is a PathKeyedMap built with normalizeMapKey, so the `path.resolve` only absolutizes trivy's relative target before the map takes the identity; inFlightByChartRoot is an in-flight dedupe keyed by the chart root's spelling, where a second spelling costs a duplicate render";

const FILE_TIME_ONE_FORM =
	"FileTime keys every read, get, assert and clear by `path.resolve` of its argument inside one class, and each production caller passes one form: the read guard its `this.key` identity, the format service `realpathOrResolve` (re-derived for #5970 on 2026-12-09); a caller passing a second spelling would split it";

const PIPELINE_ONE_FORM =
	"the fix-run snapshot (`snapshotTree`) and the per-call changedFiles set are written by `path.resolve` of the walked or dispatched path and read back through the same expression in the same fix run (re-derived for #5970)";

const RUN_LOCAL_ITERATED =
	"a set local to one agent_end or turn_end run that is only iterated or read back by the expression that built it in the same call: a second spelling repeats an entry, never misses one (re-derived for #5970)";

const MODULE_LOCATION =
	"a module's own location: `import.meta.url` passed in by the caller (package root, skills, build stamp) or a sibling worker script resolved from it (`new URL(<literal>, import.meta.url)`). It names an installed file of pi-lens, never a document a server or a user names, so no wire and no identity key reads it; the shape admission takes only the literal `import.meta.url` argument, so these computed forms are rows";

const DYNAMIC_IMPORT_SPECIFIER =
	"the `import()` specifier of a dependency resolved through createRequire: Node's ESM loader needs a file URL for an absolute Windows path, and the value is a module specifier, never a document URI sent to a server or compared as an identity";

const FILE_URI_CARRIER =
	"`TsserverFileRequestArgs` is the typed wire field of #5970 acceptance 3: it is used only to annotate `executeCommand` parameters, and every value placed in it comes from `pathToUri`. A cast to this alias in another module would forge the brand, and the per-file needle cannot see that cast (the FileUri doc comment in clients/path-utils.ts names it); in this file there is none";

const SPELLING_MEMO =
	"a process-local memo, in-flight dedupe or latch keyed by the caller's spelling of a root or file, read back only by the same spelling path: a second spelling of one target costs a duplicate computation, never a verdict split between two writers";

const LOCAL_DEDUPE =
	"a dedupe set or grouping map local to one call or one walk: every lookup is spelled by the same code path in the same call, so no other writer can disagree with its key";

const LSP_SERVER_PROBE_MEMO =
	"posixCaseInsensitiveByPath memoizes one directory's case-sensitivity probe by the resolved spelling it probed, read back only by the same resolve in the same two functions: a second spelling of one root costs a duplicate probe, never a different answer";

const LSP_BINARY_PROVENANCE =
	"tsserver and PATH-binary provenance: a candidate's kernel-real target decides whether the binary is project-supplied, and a realpath that throws refuses the candidate (catch -> undefined) where realpathOrResolve's fallback would admit it by its spelling. The project-roots fold beside them is the realpathOrResolveAsync shape and is counted here with the import";

const LSP_REGISTERED_CACHE_ROOTS =
	"_registeredCwds records the spelling each workspace diagnostics cache was written under and is read only by iteration (`clearAllWorkspaceDiagnosticsCaches` clears every entry), so a second spelling adds an entry to clear, never a missed clear";

const LSP_RESYNC_TARGETS =
	"a per-call target set in resyncGitChangedFiles: a file reached under two spellings (the changed path as resolved, an importer as the reverse index stores it) is listed twice, and the drift queue keys every target by normalizeMapKey (`DocumentDrift.enqueueResync`), so both enqueue one entry";

const RENAME_EXPECTED_CONTENT =
	"the rename flows' expected-content keys (`captureRenameExpectedContent`): a key is the kernel-real file a text edit lands on, and a realpath that throws leaves that file unbound (catch -> undefined or continue), where realpathOrResolve's fallback would bind a missing path by its spelling";

const HELM_CONTAINMENT =
	"chart containment: a template's kernel-real path is checked against the chart's kernel-real root, and a realpath that throws refuses the template (catch -> null), which realpathOrResolve's fallback would turn into a spelling compare; `canonicalChartRoot` is the realpathOrResolve shape, named in the #4689 class sweep";

const BIN_CONTAINMENT =
	"project-local bin containment (#2556): a PATH shim's kernel-real target is checked against the kernel-real roots and a realpath that throws refuses the binary, which realpathOrResolve's fallback would turn into a spelling compare";

const FOREIGN_CHECKOUT_FAIL_CLOSED =
	"foreignGitRoot's two realpaths fail closed by errno: ENOENT/ENOTDIR on either side is no proof of a foreign checkout (null, silent), and any other refusal (EACCES, ELOOP) records one `test-checkout-identity-unavailable` gap and also returns null. realpathOrResolve's sync fallback returns an ancestor-plus-tail guess instead, so a missing target would be walked for a foreign `.git` and the gap record would never fire; the sync seam has no `kernelConfirmed` (only the async one does). #4689 batch 8 tried the swap and the worktree-isolation cells went red";

const INSTALL_SELF_CONTAINED =
	"clients/install-diagnostics.ts is the paste-able report for an install whose runtime dependencies did not resolve (#285/#335) and imports nothing from clients/: clients/path-utils.ts imports minimatch, so routing its one realpath (the symlinked-install probe, which compares the kernel-real package dir with the spelled one on purpose) through realpathOrResolve would stop the report loading exactly when it is needed; the import census in tests/clients/install-diagnostics.test.ts refuses any relative or bare specifier there, so that swap reds it";

const INSTALL_ANCHOR_WALK =
	"clients/install-diagnostics.ts walks up from its own module to the package.json that holds its version, six levels at most, to describe an install whose dependencies did not resolve (#285/#335); it imports nothing from clients/ (INSTALL_SELF_CONTAINED), so walkUpDirs is out of reach, and the walk is compared with the spelled package dir on purpose to report a symlinked install";

const URI_KEY_INDEX_WALK =
	"clients/lsp/edits.ts addIndex climbs the segments of a normalized URI index KEY (the descendants index of a workspace edit), not a directory on disk: the key's own separator and root semantics decide the ancestors, and walkUpDirs would resolve each one through the host filesystem and change the keys the index is read back by";

const PYTHON_RELATIVE_LEVELS =
	"a Python relative import climbs a COUNTED number of package levels (the leading dots), not to a marker: `from ..x import y` is `dots - 1` parents of the importing file's directory by package nesting, which the language defines on the spelled module path, so there is no ceiling or root to compare and no identity to take";

const ANCHOR_PREFIX_COUNTED_CLIMB =
	"clients/config-resolve.ts ignoreBaseDir climbs a COUNTED number of segments: one dirname per segment of the config location's relativePath (its spelling below the directory that owns the file, such as `.pi-lens.json`), so the owning directory is a count fixed by that location, not a walk to a marker or a root; walkUpDirs stops on a marker or a root and cannot express the count, and the result only names the declaring directory for ignorePaths anchoring; the identity comparisons on it are made by the seam's own predicates (isUnderDir, pathsEqual), not by this climb";

const PATH_IDENTITY: Kernel = {
	id: "path-identity",
	owner: "clients/path-utils.ts",
	// Live populations on the authoring head (2026-12-10): 17 raw-realpath,
	// 95 path-resolve-keyed, 4 hand-rolled-upward-walk and 8 raw-file-uri
	// sites, every one on a row.
	primitives: {
		"hand-rolled-upward-walk": 1,
		"path-resolve-keyed": 5,
		"raw-file-uri": 5,
		"raw-realpath": 5,
	},
	match: (source) =>
		scanPathIdentitySites(source).map((site) => ({
			primitive: site.needle,
			line: site.line + 1,
			form: site.form,
		})),
	remedy:
		"Derive the key through clients/path-utils.ts (normalizeMapKey for a map key, realpathOrResolve for a native-form identity, walkUpDirs for an upward climb; pathToUri to build a file URI, uriToPath, uriToDiskPath or decodeFileUri to read one), or pin the row with the reason it is not an identity derivation (a spelling memo, a call-local dedupe, a containment that must refuse a missing path, a module's own location). Refs #4689, #4966, #5970.",
	exceptions: {
		"clients/build-identity.ts#raw-file-uri": {
			count: 1,
			reason: MODULE_LOCATION,
		}, // :80 (`entryImportMetaUrl`)
		"clients/config-resolve.ts#hand-rolled-upward-walk": {
			count: 1,
			reason: ANCHOR_PREFIX_COUNTED_CLIMB,
		}, // :293 (moved from rule-policy.ts, #5871)
		"clients/dead-code-client.ts#path-resolve-keyed": {
			count: 4,
			reason: SPELLING_MEMO,
		}, // :460, :471, :473
		"clients/dependency-checker.ts#path-resolve-keyed": {
			count: 9,
			reason: DEPENDENCY_CHECKER_KEYS,
		}, // :563, :622, :627, :644, :688, :1093, :1105, :1106, :1109
		"clients/deps/ast-grep-napi.ts#raw-file-uri": {
			count: 1,
			reason: DYNAMIC_IMPORT_SPECIFIER,
		}, // :23
		"clients/deps/web-tree-sitter.ts#raw-file-uri": {
			count: 1,
			reason: DYNAMIC_IMPORT_SPECIFIER,
		}, // :25
		"clients/dispatch/runners/helm-lint.ts#path-resolve-keyed": {
			count: 4,
			reason: SPELLING_MEMO,
		}, // :225, :228, :229, :231
		"clients/dispatch/runners/helm-render.ts#path-resolve-keyed": {
			count: 5,
			reason: HELM_RENDER_KEYS,
		}, // :845, :1151, :1155, :1156, :1159
		"clients/dispatch/runners/helm-render.ts#raw-realpath": {
			count: 3,
			reason: HELM_CONTAINMENT,
		}, // :216, :217, :231
		"clients/dispatch/runners/utils/runner-helpers.ts#path-resolve-keyed": {
			count: 12,
			reason: SPELLING_MEMO,
		}, // :1402, :1409, :1502, :1527, :1545, :1753, :1755, :1758, :1943, :2017, :2019, :2022
		"clients/dispatch/runners/utils/runner-helpers.ts#raw-realpath": {
			count: 2,
			reason: BIN_CONTAINMENT,
		}, // :514, :519
		"clients/file-time.ts#path-resolve-keyed": {
			count: 5,
			reason: FILE_TIME_ONE_FORM,
		}, // :56, :66, :76, :110, :135 (9 -> 5, #5120: withLock's four lock-map keys went with it)
		"clients/file-utils.ts#path-resolve-keyed": {
			count: 2,
			reason: SPELLING_MEMO,
		}, // :1524, :1535 (#4689 batch 7 moved them; count and identity unchanged)
		"clients/install-diagnostics.ts#hand-rolled-upward-walk": {
			count: 1,
			reason: INSTALL_ANCHOR_WALK,
		}, // :135
		"clients/install-diagnostics.ts#raw-realpath": {
			count: 1,
			reason: INSTALL_SELF_CONTAINED,
		}, // :157
		"clients/installer/index.ts#path-resolve-keyed": {
			count: 2,
			reason: LOCAL_DEDUPE,
		}, // :3622, :3623
		"clients/knip-client.ts#path-resolve-keyed": {
			count: 8,
			reason: SPELLING_MEMO,
		}, // :565, :591, :601, :602, :608, :621, :623
		"clients/lsp/created-import-targets.ts#path-resolve-keyed": {
			count: 1,
			reason: LOCAL_DEDUPE,
		}, // :254
		"clients/lsp/edits.ts#hand-rolled-upward-walk": {
			count: 1,
			reason: URI_KEY_INDEX_WALK,
		},
		"clients/lsp/edits.ts#raw-realpath": {
			count: 3,
			reason: RENAME_EXPECTED_CONTENT,
		}, // :6, :879, :891
		"clients/lsp/index.ts#path-resolve-keyed": {
			count: 1,
			reason: LSP_RESYNC_TARGETS,
		}, // :3707
		"clients/lsp/server.ts#path-resolve-keyed": {
			count: 4,
			reason: LSP_SERVER_PROBE_MEMO,
		}, // :319, :339, :374, :377
		"clients/lsp/server.ts#raw-realpath": {
			count: 4,
			reason: LSP_BINARY_PROVENANCE,
		}, // :11, :2211, :2229, :2237
		"clients/lsp/session-roots.ts#path-resolve-keyed": {
			count: 1,
			reason: SPELLING_MEMO,
		}, // :268 (5 -> 1, #5954: sessionRoots moved to normalizeMapKey; only readyRoots.has memo remains)
		"clients/lsp/tsserver-sync.ts#raw-file-uri": {
			count: 1,
			reason: FILE_URI_CARRIER,
		}, // :85 `TsserverFileRequestArgs`
		"clients/lsp/workspace-diagnostics-cache.ts#path-resolve-keyed": {
			count: 2,
			reason: LSP_REGISTERED_CACHE_ROOTS,
		}, // :748, :749
		"clients/mcp/analyze.ts#path-resolve-keyed": {
			count: 4,
			reason: SPELLING_MEMO,
		}, // :174, :187, :201, :226
		"clients/ndjson-logger.ts#path-resolve-keyed": {
			count: 2,
			reason: LOCAL_DEDUPE,
		}, // :945, :948
		"clients/package-manager.ts#path-resolve-keyed": {
			count: 2,
			reason: LOCAL_DEDUPE,
		}, // :435, :436
		"clients/package-root.ts#raw-file-uri": {
			count: 1,
			reason: MODULE_LOCATION,
		}, // :29 (`importMetaUrl`)
		"clients/pipeline.ts#path-resolve-keyed": {
			count: 2,
			reason: PIPELINE_ONE_FORM,
		}, // :215, :1054
		"clients/project-lens-config.ts#path-resolve-keyed": {
			count: 2,
			reason: SPELLING_MEMO,
		}, // :469, :472
		"clients/project-snapshot.ts#raw-file-uri": {
			count: 1,
			reason: MODULE_LOCATION,
		}, // :2005 (persist worker beside the module)
		"clients/review-graph/builder.ts#raw-file-uri": {
			count: 1,
			reason: MODULE_LOCATION,
		}, // :2744 (persist worker beside the module)
		"clients/review-graph/import-resolvers.ts#hand-rolled-upward-walk": {
			count: 1,
			reason: PYTHON_RELATIVE_LEVELS,
		}, // :415
		"clients/review-graph/import-resolvers.ts#path-resolve-keyed": {
			count: 1,
			reason: LOCAL_DEDUPE,
		}, // :401
		"clients/review-graph/tsconfig-paths.ts#path-resolve-keyed": {
			count: 6,
			reason: LOCAL_DEDUPE,
		}, // :93, :94, :134, :135, :243, :244
		"clients/runtime-agent-end.ts#path-resolve-keyed": {
			count: 2,
			reason: RUN_LOCAL_ITERATED,
		}, // :562, :812
		"clients/runtime-coordinator.ts#path-resolve-keyed": {
			count: 2,
			reason: LOCAL_DEDUPE,
		}, // :997, :1002 (8 -> 2: the read-warm map and the crash counters moved to `PathKeyedMap`; `applyInlineBlockerPolicyVerdicts` builds its set and probes it from the same record's `filePath` in one call)
		"clients/runtime-tool-result.ts#path-resolve-keyed": {
			count: 2,
			reason: LOCAL_DEDUPE,
		}, // :1652, :1654
		"clients/runtime-turn.ts#path-resolve-keyed": {
			count: 1,
			reason: RUN_LOCAL_ITERATED,
		}, // :3811
		"clients/skills-resolver.ts#raw-file-uri": {
			count: 1,
			reason: MODULE_LOCATION,
		}, // :102 (`importMetaUrl`)
		"clients/test-runner-client.ts#path-resolve-keyed": {
			count: 2,
			reason: LOCAL_DEDUPE,
		}, // :2144, :2145
		"clients/test-runner-client.ts#raw-realpath": {
			count: 4,
			reason: FOREIGN_CHECKOUT_FAIL_CLOSED,
		}, // :306, :327, :328, :343 (:327 and :328 are the calls; :306 and :343 are the gap record's `realpath` label)
		"clients/workspace-topology.ts#path-resolve-keyed": {
			count: 3,
			reason: SPELLING_MEMO,
		}, // :219, :267, :272
		"index.ts#path-resolve-keyed": { count: 1, reason: SPELLING_MEMO }, // :696
		"mcp/server.ts#path-resolve-keyed": { count: 1, reason: SPELLING_MEMO }, // :243
		"tools/lens-diagnostics.ts#path-resolve-keyed": {
			count: 2,
			reason: LOCAL_DEDUPE,
		}, // :895, :897 (a per-call bucket; `getDeltaFileGroup` keys the group by identity)
	},
};

// ── project JSON read (#5980) ───────────────────────────────────────────────

/*
 * `tsconfig.json` and `.pi-lens.json` were parsed with a bare
 * `JSON.parse(fs.readFileSync(...))`, which throws on the U+FEFF Visual Studio
 * and Windows PowerShell 5.1 write, and about twenty sibling sites did the
 * same behind a bare `catch`, so a BOM file read as "no config". The reader
 * strips the BOM and names UTF-16 as its own state.
 *
 * The matcher decides per file, with no value tracing: a file that can hold
 * file text and uses `JSON` for anything but `stringify` has one site per such
 * use. A row is for a file pi-lens writes itself (its caches, records, locks
 * and state), for text that is not a file at all (a tool's stdout, a network
 * body, a line of an NDJSON stream), or for a text decoder that never reads a
 * path (`parseJsonc`). A user-owned file (`tsconfig.json`, `package.json`,
 * `.pi-lens.json`) never gets a row: it goes through the reader.
 */

/** A file pi-lens writes itself, as UTF-8 JSON: no user or tool edits it. */
const OWN = "pi-lens writes this file itself as UTF-8 JSON";
/** Text that never was a file: a tool's stdout, a network body, a stream line. */
const NOT_A_FILE = "parses process output, a network body or a stream line";

const PROJECT_JSON_READ: Kernel = {
	id: "project-json-read",
	owner: "clients/json-cache-read.ts",
	// 56 sites in 38 files on the authoring head (2026-12-10).
	primitives: { "json-parse-of-file-text": 5 },
	match: (source) => {
		const scan = scanFileSource(source);
		if (!isUnadmittedShape(scan)) return [];
		return scan.sinks.map((sink) => ({
			primitive: "json-parse-of-file-text",
			line: sink.line,
			form: `${scan.readReasons.join(", ")}: ${sink.text}`,
		}));
	},
	remedy:
		"Read a user-owned JSON file through clients/json-cache-read.ts (readProjectJson, readJsonCache), which strips a BOM and refuses UTF-16; pin a row only for a file pi-lens writes itself or for text that is not a file. Refs #5980.",
	exceptions: {
		"clients/ast-grep-client.ts#json-parse-of-file-text": {
			count: 1,
			reason: NOT_A_FILE + " (ast-grep outline stdout)",
		},
		"clients/bounded-pid-file-lock.ts#json-parse-of-file-text": {
			count: 3,
			reason: OWN + " (the lock owner record)",
		},
		"clients/build-identity.ts#json-parse-of-file-text": {
			count: 1,
			reason:
				OWN + " (pi-lens's own shipped package.json, never the project's)",
		},
		"clients/call-graph.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (the call-graph cache)",
		},
		"clients/codebase-model.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (the codebase-model cache)",
		},
		"clients/dependency-checker.ts#json-parse-of-file-text": {
			count: 1,
			reason: NOT_A_FILE + " (madge stdout)",
		},
		"clients/dispatch/runners/helm-render.ts#json-parse-of-file-text": {
			count: 1,
			reason: NOT_A_FILE + " (trivy stdout over a rendered chart)",
		},
		"clients/dispatch/runners/phpstan.ts#json-parse-of-file-text": {
			count: 2,
			reason: NOT_A_FILE + " (phpstan analyse and dump-parameters stdout)",
		},
		"clients/dispatch/runners/psscriptanalyzer.ts#json-parse-of-file-text": {
			count: 1,
			reason: NOT_A_FILE + " (PSScriptAnalyzer stdout)",
		},
		"clients/dispatch/runners/trivy-config.ts#json-parse-of-file-text": {
			count: 1,
			reason: NOT_A_FILE + " (trivy config stdout)",
		},
		"clients/durable-store.ts#json-parse-of-file-text": {
			count: 1,
			reason:
				OWN + " (the disposition and suppression stores, handed in as text)",
		},
		"clients/fix-worklog.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (the fix worklog, one JSON object per line)",
		},
		"clients/govulncheck-client.ts#json-parse-of-file-text": {
			count: 2,
			reason: NOT_A_FILE + " (govulncheck JSON stream on stdout)",
		},
		"clients/grammar-source.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (the grammar manifest shipped inside the package)",
		},
		"clients/install-diagnostics.ts#json-parse-of-file-text": {
			count: 1,
			reason:
				OWN + " (pi-lens's own shipped package.json, never the project's)",
		},
		"clients/installer/index.ts#json-parse-of-file-text": {
			count: 7,
			reason:
				"pi-lens writes it itself (install lock, probe cache, managed package.json) or not a file (GitHub release JSON)",
		},
		"clients/installer/managed-tool-refresh.ts#json-parse-of-file-text": {
			count: 2,
			reason: OWN + " (the refresh state and the managed tool's package.json)",
		},
		"clients/instance-reaper.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (the orphan-backstop stamp)",
		},
		"clients/instance-registry.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (the instance registry)",
		},
		"clients/knip-client.ts#json-parse-of-file-text": {
			count: 1,
			reason: NOT_A_FILE + " (knip stdout)",
		},
		"clients/mcp/ipc.ts#json-parse-of-file-text": {
			count: 3,
			reason:
				"pi-lens writes it itself (the turn-end status file) or not a file (warm socket lines)",
		},
		"clients/mcp/review.ts#json-parse-of-file-text": {
			count: 1,
			reason: NOT_A_FILE + " (the analyze CLI's stdout)",
		},
		"clients/metrics-history.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (the metrics history)",
		},
		"clients/mutation-attribution.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (the mutation attribution file)",
		},
		"clients/performance-report.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (one line of pi-lens's latency log)",
		},
		"clients/project-changes.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (one line of the change log)",
		},
		"clients/project-snapshot.ts#json-parse-of-file-text": {
			count: 3,
			reason: OWN + " (the project snapshot, gzip body and narrowed text)",
		},
		"clients/read-guard-branch.ts#json-parse-of-file-text": {
			count: 1,
			reason:
				"the host writes this file: the header line of a pi session JSONL, UTF-8 by construction",
		},
		"clients/recent-touches.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (the recent-touches record)",
		},
		"clients/report-scan.ts#json-parse-of-file-text": {
			count: 1,
			reason:
				"a scanner report pi-lens asks the tool to write into its own scratch directory, per run",
		},
		"clients/review-graph/builder.ts#json-parse-of-file-text": {
			count: 2,
			reason: OWN + " (the gzip graph cache and checkpoint)",
		},
		"clients/review-graph/tsconfig-paths.ts#json-parse-of-file-text": {
			count: 1,
			reason:
				"parseJsonc, the JSONC text decoder: it takes text, never a path, and strips a BOM itself; each file read reaches it through readProjectJson",
		},
		"clients/ruff-client.ts#json-parse-of-file-text": {
			count: 1,
			reason: NOT_A_FILE + " (ruff stdout)",
		},
		"clients/sg-runner.ts#json-parse-of-file-text": {
			count: 1,
			reason: NOT_A_FILE + " (ast-grep stdout)",
		},
		"clients/smells-rollup.ts#json-parse-of-file-text": {
			count: 1,
			reason: OWN + " (one line of pi-lens's smell log)",
		},
		"clients/test-runner-client.ts#json-parse-of-file-text": {
			count: 1,
			reason: NOT_A_FILE + " (a test runner's JSON stdout)",
		},
		"index.ts#json-parse-of-file-text": {
			count: 1,
			reason:
				"the .tsbuildinfo tsc wrote: a build artifact, never hand-authored, and tsc writes it without a byte order mark",
		},
		"mcp/server.ts#json-parse-of-file-text": {
			count: 3,
			reason:
				NOT_A_FILE +
				" (JSON-RPC and warm-socket lines on stdin and sockets) or pi-lens's own shipped package.json, never the project's",
		},
	},
};

export const KERNELS: readonly Kernel[] = [PATH_IDENTITY, PROJECT_JSON_READ];

/** One runtime file the sweep read. */
export interface ScannedFile {
	/** Repo-relative posix path. */
	readonly rel: string;
	readonly source: string;
}

export interface KernelCensus {
	/** Files the matcher read (the owner excluded). */
	readonly scanned: number;
	/** `<file>#<primitive>` → its sites, for every row with one. */
	readonly sites: ReadonlyMap<string, readonly KernelSite[]>;
}

export function censusKernel(
	kernel: Kernel,
	files: readonly ScannedFile[],
): KernelCensus {
	const sites = new Map<string, KernelSite[]>();
	let scanned = 0;
	for (const file of files) {
		if (file.rel === kernel.owner) continue;
		scanned += 1;
		for (const site of kernel.match(file.source)) {
			const row = `${file.rel}#${site.primitive}`;
			sites.set(row, [...(sites.get(row) ?? []), site]);
		}
	}
	return { scanned, sites };
}

/**
 * Every site the kernel's rows do not admit, and every row that names a file
 * the scan did not read. Empty means clean.
 */
export function auditKernel(
	kernel: Kernel,
	files: readonly ScannedFile[],
	census: KernelCensus = censusKernel(kernel, files),
): string[] {
	const counts: Record<string, number> = {};
	const read = new Set(files.map((file) => file.rel));
	for (const row of Object.keys(kernel.exceptions))
		if (read.has(row.slice(0, row.lastIndexOf("#")))) counts[row] = 0;
	for (const [row, sites] of census.sites) counts[row] = sites.length;
	const pinned = Object.fromEntries(
		Object.entries(kernel.exceptions).map(([row, pin]) => [row, pin.count]),
	);
	const audit = auditSymbolCounts({
		sweepName: `kernel ${kernel.id} (owner ${kernel.owner})`,
		counts,
		pinned,
		oneSided: true,
		remediation: kernel.remedy,
	});
	const where = audit.unaccounted.map((item) => {
		const row = item.slice(0, item.indexOf("@"));
		const lines = (census.sites.get(row) ?? []).map(
			(site) => `:${site.line} ${site.form}`,
		);
		return `  ${row} sites: ${lines.join(" | ")}`;
	});
	return where.length === 0 ? audit.problems : [...audit.problems, ...where];
}

/**
 * The live sites of one primitive, pinned or not. A one-sided audit passes a
 * matcher that stopped matching (every count fell), so this population and
 * its floor are what catch a dead matcher.
 */
export function population(census: KernelCensus, primitive: string): number {
	let live = 0;
	for (const [row, sites] of census.sites)
		if (row.endsWith(`#${primitive}`)) live += sites.length;
	return live;
}

/** Rows that cannot mean what they say. Pure: reads no file. */
export function rowProblems(kernel: Kernel): string[] {
	const problems: string[] = [];
	const rows = Object.keys(kernel.exceptions);
	const sorted = [...rows].sort();
	if (rows.some((row, index) => row !== sorted[index]))
		problems.push(`kernel ${kernel.id}: rows are not sorted by key`);
	for (const [row, pin] of Object.entries(kernel.exceptions)) {
		const at = row.lastIndexOf("#");
		const file = row.slice(0, at);
		const primitive = row.slice(at + 1);
		if (!Object.hasOwn(kernel.primitives, primitive))
			problems.push(`${row}: ${kernel.id} has no primitive ${primitive}`);
		if (file === kernel.owner)
			problems.push(`${row}: the owner needs no row; it is never scanned`);
		if (!Number.isInteger(pin.count) || pin.count < 1)
			problems.push(`${row}: count ${pin.count} is not a positive integer`);
		if (pin.reason.trim().length < MIN_REASON_LENGTH)
			problems.push(
				`${row}: the reason is under ${MIN_REASON_LENGTH} characters`,
			);
	}
	return problems;
}
