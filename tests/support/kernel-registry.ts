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
 * - a row pins each site's {@link stableOccurrenceKey} (the enclosing
 *   declaration and a hash of the flagged line), as a multiset: the live keys
 *   must be a sub-multiset of the pinned ones (one-sided, `auditSymbolCounts`
 *   per key). A fix that removes a site needs no edit here; a new key, a swap
 *   (one pinned site out, another in) and a key live more times than pinned
 *   are red, so a row whose file fell to zero admits only its old lines. An
 *   edit to a flagged line, or a rename of the declaration above it, re-keys
 *   the site and asks for a re-pin, as the #4689 sweep's identity hash did;
 * - a row whose file left the scanned tree is red, so it cannot pre-admit a
 *   file that comes back;
 * - each primitive's live population must clear {@link floorOf}, four fifths
 *   of its pinned keys, so a matcher that went partly blind is red, and so are
 *   fallen keys left unpruned past a fifth;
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

import { scanFindingKeySites } from "./finding-key-scan.js";
import { scanPathIdentitySites } from "./path-identity-scan.js";
import { isUnadmittedShape, scanFileSource } from "./project-json-read-scan.js";
import { auditSymbolCounts, stableOccurrenceKey } from "./sweep-kit.js";

/** One site of a primitive, as a matcher reports it. */
export interface KernelSite {
	readonly primitive: string;
	/** 1-based line. */
	readonly line: number;
	/** Which form matched, for a legible failure. */
	readonly form: string;
}

/** A site the census read, with its key inside its row. */
export interface CensusSite extends KernelSite {
	/** {@link stableOccurrenceKey} without its `<file>#` prefix. */
	readonly key: string;
}

export interface KernelException {
	/**
	 * Each admitted site's key (`<enclosing declaration>:<line hash>`, or the
	 * hash alone at module scope), once per site: two identical lines in one
	 * declaration share a key and list it twice. Print the live keys with
	 * `PI_LENS_PRINT_PINS=1`.
	 */
	readonly sites: readonly string[];
	/** Why these sites are not owed to the owner. */
	readonly reason: string;
}

export interface Kernel {
	readonly id: string;
	/** Repo-relative posix path of the module that owns the kernel; never scanned. */
	readonly owner: string;
	/** Each primitive's id. */
	readonly primitives: readonly string[];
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
	"importCache (`importsChanged`) and scanInFlight (`runFullScan`'s in-flight dedupe) are spelling memos: each is written and read by the same `path.resolve` of the caller's value, and a second spelling costs a duplicate parse or scan. circularFiles is not one: it is keyed by `normalizeMapKey` since #2556, so the cycle lookup no longer depends on the spelling";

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
	// 91 path-resolve-keyed, 4 hand-rolled-upward-walk and 8 raw-file-uri
	// sites, every one on a row.
	primitives: [
		"hand-rolled-upward-walk",
		"path-resolve-keyed",
		"raw-file-uri",
		"raw-realpath",
	],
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
			sites: ["statEntryMtime:544e105c"],
			reason: MODULE_LOCATION,
		}, // :80 (`entryImportMetaUrl`)
		"clients/config-resolve.ts#hand-rolled-upward-walk": {
			sites: ["ignoreBaseDir:966ec349"],
			reason: ANCHOR_PREFIX_COUNTED_CLIMB,
		}, // :293 (moved from rule-policy.ts, #5871)
		"clients/dead-code-client.ts#path-resolve-keyed": {
			sites: [
				"PythonDeadCodeClient:971e1a36",
				"PythonDeadCodeClient:fea3fb33",
				"PythonDeadCodeClient:fea3fb33",
				"PythonDeadCodeClient:c6c813a4",
			],
			reason: SPELLING_MEMO,
		}, // :460, :471, :473
		"clients/dependency-checker.ts#path-resolve-keyed": {
			sites: [
				"DependencyChecker:a37db0f4",
				"DependencyChecker:e11eca45",
				"DependencyChecker:bf90d488",
				"DependencyChecker:9a155165",
				"DependencyChecker:84804b98",
				"DependencyChecker:07a516a3",
				"DependencyChecker:975d87f7",
			],
			reason: DEPENDENCY_CHECKER_KEYS,
		}, // :649, :654, :673, :1127, :1139, :1140, :1143 (9 -> 7: circularFiles is keyed by `normalizeMapKey`, #2556)
		"clients/deps/ast-grep-napi.ts#raw-file-uri": {
			sites: ["loadAstGrepNapi:4f92022c"],
			reason: DYNAMIC_IMPORT_SPECIFIER,
		}, // :23
		"clients/deps/web-tree-sitter.ts#raw-file-uri": {
			sites: ["loadWebTreeSitter:7d0413a7"],
			reason: DYNAMIC_IMPORT_SPECIFIER,
		}, // :25
		"clients/dispatch/runners/helm-lint.ts#path-resolve-keyed": {
			sites: [
				"helmLintRunner:61ba40be",
				"helmLintRunner:f422e6dc",
				"helmLintRunner:440e218c",
				"helmLintRunner:770c1b94",
			],
			reason: SPELLING_MEMO,
		}, // :225, :228, :229, :231
		"clients/dispatch/runners/helm-render.ts#path-resolve-keyed": {
			sites: [
				"runIacPass:8fd36f8c",
				"helmRenderRunner:61ba40be",
				"helmRenderRunner:f422e6dc",
				"helmRenderRunner:440e218c",
				"helmRenderRunner:770c1b94",
			],
			reason: HELM_RENDER_KEYS,
		}, // :845, :1151, :1155, :1156, :1159
		"clients/dispatch/runners/helm-render.ts#raw-realpath": {
			sites: [
				"resolveTemplateSource:bc943df6",
				"resolveTemplateSource:ca8adba7",
				"canonicalChartRoot:895033de",
			],
			reason: HELM_CONTAINMENT,
		}, // :216, :217, :231
		"clients/dispatch/runners/utils/runner-helpers.ts#path-resolve-keyed": {
			sites: [
				"createAvailabilityChecker:6f45396a",
				"createAvailabilityChecker:4fc57373",
				"createAvailabilityChecker:ac379c61",
				"createAvailabilityChecker:ebea8983",
				"createAvailabilityChecker:917aef0b",
				"createAvailabilityChecker:aea1a785",
				"createAvailabilityChecker:ac379c61",
				"createAvailabilityChecker:e10a19e5",
				"createCwdCachedProbe:ebea8983",
				"createCwdCachedProbe:6859e999",
				"createCwdCachedProbe:ac379c61",
				"createCwdCachedProbe:3c2f7961",
			],
			reason: SPELLING_MEMO,
		}, // :1402, :1409, :1502, :1527, :1545, :1753, :1755, :1758, :1943, :2017, :2019, :2022
		"clients/dispatch/runners/utils/runner-helpers.ts#raw-realpath": {
			sites: [
				"resolveAdoptedRootCommand:3df8f725",
				"resolveAdoptedRootCommand:e937eba2",
			],
			reason: BIN_CONTAINMENT,
		}, // :514, :519
		"clients/file-time.ts#path-resolve-keyed": {
			sites: [
				"FileTime:ac58cba7",
				"FileTime:5ba3e085",
				"FileTime:26801b45",
				"FileTime:26801b45",
				"FileTime:440663a4",
			],
			reason: FILE_TIME_ONE_FORM,
		}, // :56, :66, :76, :110, :135 (9 -> 5, #5120: withLock's four lock-map keys went with it)
		"clients/file-utils.ts#path-resolve-keyed": {
			sites: [
				"getProjectIgnoreGlobs:c14a6fab",
				"getProjectIgnoreGlobs:2e4823d0",
			],
			reason: SPELLING_MEMO,
		}, // :1524, :1535 (#4689 batch 7 moved them; count and identity unchanged)
		"clients/install-diagnostics.ts#hand-rolled-upward-walk": {
			sites: ["collectInstallDiagnostics:6f90ceed"],
			reason: INSTALL_ANCHOR_WALK,
		}, // :135
		"clients/install-diagnostics.ts#raw-realpath": {
			sites: ["collectInstallDiagnostics:a27aee4b"],
			reason: INSTALL_SELF_CONTAINED,
		}, // :157
		"clients/installer/index.ts#path-resolve-keyed": {
			sites: [
				"getNpmGlobalBinCandidates:4e4da8ed",
				"getNpmGlobalBinCandidates:72ae6f90",
			],
			reason: LOCAL_DEDUPE,
		}, // :3622, :3623
		"clients/knip-client.ts#path-resolve-keyed": {
			sites: [
				"KnipClient:894bd942",
				"KnipClient:971e1a36",
				"KnipClient:9fdd17f5",
				"KnipClient:3f117265",
				"KnipClient:00870078",
				"KnipClient:fea3fb33",
				"KnipClient:fea3fb33",
				"KnipClient:c6c813a4",
			],
			reason: SPELLING_MEMO,
		}, // :565, :591, :601, :602, :608, :621, :623
		"clients/lsp/created-import-targets.ts#path-resolve-keyed": {
			sites: ["goPackageFilesToAnnounce:0d7ac883"],
			reason: LOCAL_DEDUPE,
		}, // :254
		"clients/lsp/edits.ts#hand-rolled-upward-walk": {
			sites: ["planWorkspaceEdit:e897a1aa"],
			reason: URI_KEY_INDEX_WALK,
		},
		"clients/lsp/edits.ts#raw-realpath": {
			sites: [
				"35f7afe3",
				"captureRenameExpectedContent:f74ad27b",
				"captureRenameExpectedContent:63a8311c",
			],
			reason: RENAME_EXPECTED_CONTENT,
		}, // :6, :879, :891
		"clients/lsp/index.ts#path-resolve-keyed": {
			sites: ["LSPService:66ddea34"],
			reason: LSP_RESYNC_TARGETS,
		}, // :3707
		"clients/lsp/server-roots.ts#path-resolve-keyed": {
			sites: [
				"posixFilesystemIsCaseInsensitive:b6ba9f07",
				"posixFilesystemIsCaseInsensitive:f3043b86",
				"isSameOrWithin:477fef4e",
				"isSameOrWithin:f180b3a7",
			],
			reason: LSP_SERVER_PROBE_MEMO,
		}, // :343, :363, :398, :401 (#277: from clients/lsp/server.ts)
		"clients/lsp/servers/typescript.ts#raw-realpath": {
			sites: [
				"f4d8f0f8",
				"absoluteCommandPath:0e57c34b",
				"findTsserverPath:f1a49cd2",
				"findTsserverPath:003b7fd4",
			],
			reason: LSP_BINARY_PROVENANCE,
		}, // :55, :222, :240, :248 (#277: from clients/lsp/server.ts)
		"clients/lsp/session-roots.ts#path-resolve-keyed": {
			sites: ["shouldInitializeSessionRoot:af644c7f"],
			reason: SPELLING_MEMO,
		}, // :268 (5 -> 1, #5954: sessionRoots moved to normalizeMapKey; only readyRoots.has memo remains)
		"clients/lsp/tsserver-sync.ts#raw-file-uri": {
			sites: ["6813747a"],
			reason: FILE_URI_CARRIER,
		}, // :85 `TsserverFileRequestArgs`
		"clients/lsp/workspace-diagnostics-cache.ts#path-resolve-keyed": {
			sites: [
				"createWorkspaceDiagnosticsCacheContext:5799bc37",
				"createWorkspaceDiagnosticsCacheContext:d3f63168",
			],
			reason: LSP_REGISTERED_CACHE_ROOTS,
		}, // :748, :749
		"clients/mcp/analyze.ts#path-resolve-keyed": {
			sites: [
				"acquireWarmWordIndex:af7516a1",
				"acquireWarmWordIndex:13b8f995",
				"acquireWarmWordIndex:2aaf0654",
				"adoptPublishedWarmWordIndex:08d1808b",
			],
			reason: SPELLING_MEMO,
		}, // :174, :187, :201, :226
		"clients/ndjson-logger.ts#path-resolve-keyed": {
			sites: ["createNdjsonLogger:7bde783f", "createNdjsonLogger:e4866438"],
			reason: LOCAL_DEDUPE,
		}, // :945, :948
		"clients/package-manager.ts#path-resolve-keyed": {
			sites: [
				"allAvailableGlobalBinDirs:160de7d8",
				"allAvailableGlobalBinDirs:72ae6f90",
			],
			reason: LOCAL_DEDUPE,
		}, // :435, :436
		"clients/package-root.ts#raw-file-uri": {
			sites: ["getPackageRoot:aaccb5c9"],
			reason: MODULE_LOCATION,
		}, // :29 (`importMetaUrl`)
		"clients/pipeline.ts#path-resolve-keyed": {
			sites: ["snapshotDirInto:9d0b3964", "runAutofix:7e0619f6"],
			reason: PIPELINE_ONE_FORM,
		}, // :215, :1054
		"clients/project-lens-config.ts#path-resolve-keyed": {
			sites: ["discoveryEntryFor:529933ac", "discoveryEntryFor:306730e2"],
			reason: SPELLING_MEMO,
		}, // :469, :472
		"clients/project-snapshot.ts#raw-file-uri": {
			sites: ["resolveSnapshotPersistWorkerPath:4de06f5d"],
			reason: MODULE_LOCATION,
		}, // :2005 (persist worker beside the module)
		"clients/review-graph/builder.ts#raw-file-uri": {
			sites: ["resolvePersistWorkerPath:4de06f5d"],
			reason: MODULE_LOCATION,
		}, // :2744 (persist worker beside the module)
		"clients/review-graph/import-resolvers.ts#hand-rolled-upward-walk": {
			sites: ["resolvePython:e21a9e15"],
			reason: PYTHON_RELATIVE_LEVELS,
		}, // :415
		"clients/review-graph/import-resolvers.ts#path-resolve-keyed": {
			sites: ["pythonRoots:d4b34bc8"],
			reason: LOCAL_DEDUPE,
		}, // :401
		"clients/review-graph/tsconfig-paths.ts#path-resolve-keyed": {
			sites: [
				"configDependencyPaths:07fa2e22",
				"configDependencyPaths:a63d08fb",
				"readConfig:f228f881",
				"readConfig:72ae6f90",
				"collectReferencedProjects:37f72ad4",
				"collectReferencedProjects:733dbf5d",
			],
			reason: LOCAL_DEDUPE,
		}, // :93, :94, :134, :135, :243, :244
		"clients/runtime-agent-end.ts#path-resolve-keyed": {
			sites: ["handleAgentEnd:1ade65b2", "handleAgentEnd:bcfa813a"],
			reason: RUN_LOCAL_ITERATED,
		}, // :562, :812
		"clients/runtime-coordinator.ts#path-resolve-keyed": {
			sites: ["RuntimeCoordinator:c27a685a", "RuntimeCoordinator:c3438b3e"],
			reason: LOCAL_DEDUPE,
		}, // :997, :1002 (8 -> 2: the read-warm map and the crash counters moved to `PathKeyedMap`; `applyInlineBlockerPolicyVerdicts` builds its set and probes it from the same record's `filePath` in one call)
		"clients/runtime-turn.ts#path-resolve-keyed": {
			sites: ["handleTurnEnd:0adf6aff"],
			reason: RUN_LOCAL_ITERATED,
		}, // :3811
		"clients/skills-resolver.ts#raw-file-uri": {
			sites: ["resolveSkillPaths:fa7b3f76"],
			reason: MODULE_LOCATION,
		}, // :102 (`importMetaUrl`)
		"clients/test-runner-client.ts#path-resolve-keyed": {
			sites: ["TestRunnerClient:b80606c1", "TestRunnerClient:142e9aef"],
			reason: LOCAL_DEDUPE,
		}, // :2144, :2145
		"clients/test-runner-client.ts#raw-realpath": {
			sites: [
				"recordCheckoutIdentityGap:b6f59c09",
				"foreignGitRoot:9aabf13a",
				"foreignGitRoot:84da9c11",
				"foreignGitRoot:3ba52dbd",
			],
			reason: FOREIGN_CHECKOUT_FAIL_CLOSED,
		}, // :306, :327, :328, :343 (:327 and :328 are the calls; :306 and :343 are the gap record's `realpath` label)
		"clients/workspace-topology.ts#path-resolve-keyed": {
			sites: [
				"getDirectoryMarkers:25f07579",
				"getDirectoryMarkers:effcbd8d",
				"getDirectoryMarkers:1296c921",
			],
			reason: SPELLING_MEMO,
		}, // :219, :267, :272
		"index.ts#path-resolve-keyed": {
			sites: ["ensureLSPConfigInitialized:7f1edc74"],
			reason: SPELLING_MEMO,
		}, // :696
		"mcp/server.ts#path-resolve-keyed": {
			sites: ["ensureReady:a427573e"],
			reason: SPELLING_MEMO,
		}, // :243
		"tools/lens-diagnostics.ts#path-resolve-keyed": {
			sites: [
				"appendProjectDiagnosticsDeltaLines:39ed1843",
				"appendProjectDiagnosticsDeltaLines:79bc3595",
			],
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
	primitives: ["json-parse-of-file-text"],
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
			sites: ["AstGrepClient:d63156d7"],
			reason: NOT_A_FILE + " (ast-grep outline stdout)",
		},
		"clients/bounded-pid-file-lock.ts#json-parse-of-file-text": {
			sites: [
				"releaseQuarantineLock:fb642f7b",
				"reclaimQuarantineLock:fb642f7b",
				"tryAcquireQuarantineLock:e3014465",
			],
			reason: OWN + " (the lock owner record)",
		},
		"clients/build-identity.ts#json-parse-of-file-text": {
			sites: ["readPackageVersion:0410b7c8"],
			reason:
				OWN + " (pi-lens's own shipped package.json, never the project's)",
		},
		"clients/call-graph.ts#json-parse-of-file-text": {
			sites: ["loadCallGraph:cc4b96c6"],
			reason: OWN + " (the call-graph cache)",
		},
		"clients/codebase-model.ts#json-parse-of-file-text": {
			sites: ["loadCodebaseModel:cc4b96c6"],
			reason: OWN + " (the codebase-model cache)",
		},
		"clients/dependency-checker.ts#json-parse-of-file-text": {
			sites: ["parseMadgeCycles:9f317b5b"],
			reason: NOT_A_FILE + " (madge stdout)",
		},
		"clients/dispatch/runners/helm-render.ts#json-parse-of-file-text": {
			sites: ["parseRenderedTrivyOutput:1dde079a"],
			reason: NOT_A_FILE + " (trivy stdout over a rendered chart)",
		},
		"clients/dispatch/runners/phpstan.ts#json-parse-of-file-text": {
			sites: ["parsePhpstanJson:66ecf3fc", "anchorPhpstanConfig:029eb495"],
			reason: NOT_A_FILE + " (phpstan analyse and dump-parameters stdout)",
		},
		"clients/dispatch/runners/psscriptanalyzer.ts#json-parse-of-file-text": {
			sites: ["parsePSAnalyzerOutput:6c8a6016"],
			reason: NOT_A_FILE + " (PSScriptAnalyzer stdout)",
		},
		"clients/dispatch/runners/trivy-config.ts#json-parse-of-file-text": {
			sites: ["parseTrivyConfigOutput:1dde079a"],
			reason: NOT_A_FILE + " (trivy config stdout)",
		},
		"clients/durable-store.ts#json-parse-of-file-text": {
			sites: ["parseJsonObjectStore:26fd7127"],
			reason:
				OWN + " (the disposition and suppression stores, handed in as text)",
		},
		"clients/fix-worklog.ts#json-parse-of-file-text": {
			sites: ["readWorklog:3eb0f3c9"],
			reason: OWN + " (the fix worklog, one JSON object per line)",
		},
		"clients/govulncheck-client.ts#json-parse-of-file-text": {
			sites: ["splitJsonStream:6e84c195", "extractBalancedObjects:746b5fab"],
			reason: NOT_A_FILE + " (govulncheck JSON stream on stdout)",
		},
		"clients/grammar-source.ts#json-parse-of-file-text": {
			sites: ["resolveGrammarManifest:3502b7de"],
			reason: OWN + " (the grammar manifest shipped inside the package)",
		},
		"clients/install-diagnostics.ts#json-parse-of-file-text": {
			sites: ["collectInstallDiagnostics:f60fc01e"],
			reason:
				OWN + " (pi-lens's own shipped package.json, never the project's)",
		},
		"clients/installer/index.ts#json-parse-of-file-text": {
			sites: [
				"legacyInstallLockIsStale:fb642f7b",
				"installLockOwner:fb642f7b",
				"readProbeCache:86de79f1",
				"deserializeProbeCache:26fd7127",
				"verifyNpmPackageEntry:712638bc",
				"installGitHubTool:40dcf246",
				"refreshGitHubManagedTool:8ca04986",
			],
			reason:
				"pi-lens writes it itself (install lock, probe cache, managed package.json) or not a file (GitHub release JSON)",
		},
		"clients/installer/managed-tool-refresh.ts#json-parse-of-file-text": {
			sites: ["parseState:26fd7127", "readInstalledVersion:86de79f1"],
			reason: OWN + " (the refresh state and the managed tool's package.json)",
		},
		"clients/instance-reaper.ts#json-parse-of-file-text": {
			sites: ["readBackstopStamp:86de79f1"],
			reason: OWN + " (the orphan-backstop stamp)",
		},
		"clients/instance-registry.ts#json-parse-of-file-text": {
			sites: ["parseRegistryText:1b70f5f2"],
			reason: OWN + " (the instance registry)",
		},
		"clients/knip-client.ts#json-parse-of-file-text": {
			sites: ["KnipClient:115bcd91"],
			reason: NOT_A_FILE + " (knip stdout)",
		},
		"clients/mcp/ipc.ts#json-parse-of-file-text": {
			sites: [
				"requestOverWarmIpc:20aef469",
				"readTurnEndStatus:356cf105",
				"requestWarmAnalyze:20aef469",
			],
			reason:
				"pi-lens writes it itself (the turn-end status file) or not a file (warm socket lines)",
		},
		"clients/mcp/review.ts#json-parse-of-file-text": {
			sites: ["analyzeFileFresh:c86b6aae"],
			reason: NOT_A_FILE + " (the analyze CLI's stdout)",
		},
		"clients/metrics-history.ts#json-parse-of-file-text": {
			sites: ["loadHistory:af881e25"],
			reason: OWN + " (the metrics history)",
		},
		"clients/mutation-attribution.ts#json-parse-of-file-text": {
			sites: ["readPersisted:16790564"],
			reason: OWN + " (the mutation attribution file)",
		},
		"clients/performance-report.ts#json-parse-of-file-text": {
			sites: ["readPhaseLogTail:94a4d955"],
			reason: OWN + " (one line of pi-lens's latency log)",
		},
		"clients/project-changes.ts#json-parse-of-file-text": {
			sites: ["parseChangeLine:5934d29d"],
			reason: OWN + " (one line of the change log)",
		},
		"clients/project-snapshot.ts#json-parse-of-file-text": {
			sites: [
				"readSnapshotBody:3e1bb1b9",
				"stripTopLevelJsonKeys:caf02f93",
				"parseExportsAndRulesOnly:4aaa9921",
			],
			reason: OWN + " (the project snapshot, gzip body and narrowed text)",
		},
		"clients/read-guard-branch.ts#json-parse-of-file-text": {
			sites: ["readSessionHeaderId:04ad1830"],
			reason:
				"the host writes this file: the header line of a pi session JSONL, UTF-8 by construction",
		},
		"clients/recent-touches.ts#json-parse-of-file-text": {
			sites: ["parseRecentTouchesRecord:66f0a045"],
			reason: OWN + " (the recent-touches record)",
		},
		"clients/report-scan.ts#json-parse-of-file-text": {
			sites: ["parseReportJson:373c239e"],
			reason:
				"a scanner report pi-lens asks the tool to write into its own scratch directory, per run",
		},
		"clients/review-graph/builder.ts#json-parse-of-file-text": {
			sites: [
				"loadPersistedGraph:44089edf",
				"loadReviewGraphCheckpoint:9fc76269",
			],
			reason: OWN + " (the gzip graph cache and checkpoint)",
		},
		"clients/review-graph/tsconfig-paths.ts#json-parse-of-file-text": {
			sites: ["parseJsonc:3279c3d4"],
			reason:
				"parseJsonc, the JSONC text decoder: it takes text, never a path, and every caller (the tsconfig reads, the pyrightconfig read, the markdownlint rules read) hands it the text readProjectJson decoded",
		},
		"clients/ruff-client.ts#json-parse-of-file-text": {
			sites: ["RuffClient:50cf4f43"],
			reason: NOT_A_FILE + " (ruff stdout)",
		},
		"clients/sg-runner.ts#json-parse-of-file-text": {
			sites: ["tryParseSgMatches:c49b644e"],
			reason: NOT_A_FILE + " (ast-grep stdout)",
		},
		"clients/smells-rollup.ts#json-parse-of-file-text": {
			sites: ["countMatchingLines:58000ba9"],
			reason: OWN + " (one line of pi-lens's smell log)",
		},
		"clients/test-runner-client.ts#json-parse-of-file-text": {
			sites: ["TestRunnerClient:4317d0d0"],
			reason: NOT_A_FILE + " (a test runner's JSON stdout)",
		},
		"index.ts#json-parse-of-file-text": {
			sites: ["cleanStaleTsBuildInfo:53113920"],
			reason:
				"the .tsbuildinfo tsc wrote: a build artifact, never hand-authored, and tsc writes it without a byte order mark",
		},
		"mcp/server.ts#json-parse-of-file-text": {
			sites: [
				"findRepoRoot:b09e715d",
				"startIpcServer:4446aaa5",
				"handleRequest:2b8c5d26",
			],
			reason:
				NOT_A_FILE +
				" (JSON-RPC and warm-socket lines on stdin and sockets) or pi-lens's own shipped package.json, never the project's",
		},
	},
};

// ── finding key (#6085) ─────────────────────────────────────────────────────

/*
 * "Is this the same finding" has three answers in `clients/finding-identity.ts`
 * (`crossLaneKey`, `findingIdentity`, the mark anchor), and its module header
 * says which asks which. Before #6085 five more keys answered it privately
 * (`findingKey`, `diagnosticDedupKey`, `laneKey`, `cascadeErrorKey`, and the
 * replay and cited-row keys that wrap the kernel), and 15 fix PRs since
 * 2026-09-01 came from two of them disagreeing.
 *
 * The matcher is `tests/support/finding-key-scan.ts`: a function that takes a
 * finding and returns a string. It cannot tell a key from a line of text, so
 * a renderer is a row too, and the reason says so. A NEW key is a row only
 * with a reason that names the question it answers that the three kernel keys
 * do not; the PR body names why the kernel cannot take it.
 */

const FINDING_TEXT =
	'renders findings as text for the agent or a tool result: it keys nothing, so it gives no second answer to "is this the same finding" for the kernel to take';

const FINDING_ID_PREFIX =
	"builds a stored warning id through stableFindingId with its own namespace prefix (or the pre-#1816 formula kept to look up persisted ids): the kernel owns the hash and the path, this owns the prefix";

const FINDING_FIELD_READ =
	"reads one field of a finding (its rule, its tool, a code): the input of a key, not a key";

const FINDING_KEY: Kernel = {
	id: "finding-key",
	owner: "clients/finding-identity.ts",
	// 33 sites in 18 files on the authoring head (2026-12-11).
	primitives: ["finding-key-function"],
	match: (source) =>
		scanFindingKeySites(source).map((site) => ({
			primitive: "finding-key-function",
			line: site.line,
			form: site.form,
		})),
	remedy:
		"Ask the question through clients/finding-identity.ts: crossLaneKey for the same finding from another lane, findingIdentity (or foldedFindingIdentity) for the same finding at a later look, stableFindingId for a mark anchor. A function that takes a finding and returns a string is a key until its row says it renders text or answers a question those three do not. Refs #6085.",
	exceptions: {
		"clients/actionable-warnings.ts#finding-key-function": {
			sites: [
				"_setBeforeWarningStateLockForTests:87931450",
				"createActionableWarningId:aa73ca65",
			],
			reason: FINDING_ID_PREFIX,
		}, // :259 createActionableWarningId, :298 legacyActionableWarningId
		"clients/ast-grep-client.ts#finding-key-function": {
			sites: ["AstGrepClient:4ae608ba"],
			reason: FINDING_TEXT + " (formatDiagnostics)",
		},
		"clients/cascade-format.ts#finding-key-function": {
			sites: ["6b721178", "pendingNeighbors:e921f5b5"],
			reason:
				"formatCascadeNeighborDiagnostics renders the lines the agent reads; cascadeErrorKey names one lane's output across turns by its id, position and EXACT message, the line the agent read, so a reworded line is another line and a normalizeMessage fold would call it `still present since turn N` (#6085: stays, not folded)",
		},
		"clients/code-quality-warnings.ts#finding-key-function": {
			sites: ["TIER_BUDGET_ORDER:372be640"],
			reason: FINDING_ID_PREFIX,
		}, // :109 createCodeQualityWarningId
		"clients/diagnostic-dispositions.ts#finding-key-function": {
			sites: ["messageAliases:9790bc1b"],
			reason:
				"messageAliases' keyOf is the mark seam's own owner key for a spelled alias (tool, rule and the kernel's normalizeMessage, #5367): a question about which finding a mark's spelling belongs to, asked only where marks are applied",
		}, // :818
		"clients/dispatch/integration.ts#finding-key-function": {
			sites: ["resetSessionSlopScore:3e14aaad"],
			reason:
				"detectFactRuleId looks a finding's rule or tool up in a closed table of fact rules and returns the rule's name; it is a table lookup, not an identity",
		}, // :422
		"clients/dispatch/lane-copies.ts#finding-key-function": {
			sites: ["semanticRank:dfc33b42"],
			reason:
				"laneKey (#4509) asks whether the answering lane already delivers this rule on this line, over one file's lane list and ranked by severity, with the column outside it by that decision: a different question from `same finding`, which crossLaneKey would answer with the column and no rank (#6085: stays, not folded)",
		}, // :27
		"clients/dispatch/rule-id-normalize.ts#finding-key-function": {
			sites: ["findingClassOf:bc0d5dc5"],
			reason:
				"findingClassKey (#5416) is the one place two tools' DIFFERENT rules are one finding, keyed by a closed class table beside normalizeRuleId; the table's cell `classKey` pins it, and crossLaneKey keeps those rules apart on purpose",
		}, // :184
		"clients/dispatch/utils/format-utils.ts#finding-key-function": {
			sites: [
				"EMOJI:9d736adf",
				"crossFileRowLabel:c349fff0",
				"PROMOTION_NOTES:3adfd516",
				"formatPromotionNotes:8e76c248",
			],
			reason: FINDING_TEXT,
		}, // :26, :46, :96, :108
		"clients/finding-delivery-gate.ts#finding-key-function": {
			sites: ["deliveredUnconfirmedReplay:902a3944"],
			reason:
				"replayIdentity is the replay latch's key: the kernel's findingIdentity plus the exact coordinates, file and confirmation state, because a replay is held back only when nothing the agent would read changed (#5784); it wraps the kernel and adds the delivery state",
		}, // :475
		"clients/inline-blocker-fields.ts#finding-key-function": {
			sites: ["e7c694b4"],
			reason:
				FINDING_FIELD_READ +
				" (the source label inlineBlockerSourceOf reads from the tool)",
		}, // :24
		"clients/install-diagnostics.ts#finding-key-function": {
			sites: ["collectInstallDiagnostics:6299363f"],
			reason:
				"formatInstallDiagnostics renders install problems as text; an install diagnostic shares the type name with a finding and is none of the user's code",
		}, // :230
		"clients/pipeline.ts#finding-key-function": {
			sites: [
				"buildAllClearOutput:cbfce938",
				"shortBlockerRule:5856555f",
				"noteSuffix:b388c813",
				"formatWithheldBlockerLine:bf859720",
				"runFormatPhase:3fa7e936",
			],
			reason: FINDING_TEXT,
		}, // :1912, :1957, :1989, :2018, :2189
		"clients/runtime-coordinator.ts#finding-key-function": {
			sites: ["RuntimeCoordinator:a67d8c2a"],
			reason:
				"the record merge's `identity` (#4484 round 5) keys a settled blocker against the recorded ones: findingClassKey, else the kernel's foldedFindingIdentity with the exact line and column, so a carried blocker and its settled copy are one entry; it is built on the kernel's own keys and answers a record question (stays; named in #6085)",
		}, // :2126
		"clients/widget-state.ts#finding-key-function": {
			sites: ["getFileDiagnostics:b6052ee9"],
			reason:
				"citedRowKey names one cited row for retirement: the cited file, the line and the kernel's findingIdentity, so the gate's retire reaches the widget's twin row and no other (#5020); it wraps the kernel and adds the cite",
		}, // :2375
		"tools/lens-diagnostics.ts#finding-key-function": {
			sites: [
				"createLensDiagnosticsTool:8c01f484",
				"lspSeverityName:7143167f",
				"listedFindings:5bd1e35a",
			],
			reason:
				FINDING_TEXT +
				" (formatProjectDeltaDiagnostic); " +
				FINDING_FIELD_READ +
				" (lspRuleId, runnerIdOf)",
		}, // :994, :1935, :2048
		"tools/lsp-diagnostics.ts#finding-key-function": {
			sites: [
				"collectFileDiagnosticResult:b50dcdda",
				"describeDirectoriesWithoutFiles:09e8f3eb",
				"formatDisplayDiag:17dbcaf1",
			],
			reason: FINDING_TEXT + " (the file and directory reports, formatDiag)",
		}, // :2086, :3340, :3571
		"tools/lsp-navigation-text.ts#finding-key-function": {
			sites: ["diagnosticCode:23260956"],
			reason: FINDING_TEXT + " (renderWorkspaceDiagnostics)",
		}, // :491
	},
};

export const KERNELS: readonly Kernel[] = [
	PATH_IDENTITY,
	PROJECT_JSON_READ,
	FINDING_KEY,
];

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
	readonly sites: ReadonlyMap<string, readonly CensusSite[]>;
}

/**
 * The live census of `files`. Each file's tree is parsed inside the matcher and
 * dropped when it returns, then the loop turns the event loop once: the native
 * finalizer that frees a dropped tree runs only when the loop turns, so a loop
 * that never turns holds every tree (AGENTS.md shape 81; #6019 review F1).
 */
export async function censusKernel(
	kernel: Kernel,
	files: readonly ScannedFile[],
): Promise<KernelCensus> {
	const sites = new Map<string, CensusSite[]>();
	let scanned = 0;
	for (const file of files) {
		if (file.rel === kernel.owner) continue;
		scanned += 1;
		const found = kernel.match(file.source);
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (found.length === 0) continue;
		const lines = file.source.split("\n");
		for (const site of found) {
			const row = `${file.rel}#${site.primitive}`;
			const key = stableOccurrenceKey(file.rel, lines, site.line - 1).slice(
				file.rel.length + 1,
			);
			sites.set(row, [...(sites.get(row) ?? []), { ...site, key }]);
		}
	}
	return { scanned, sites };
}

/**
 * Every site whose key its row does not admit, and every row that names a
 * file the scan did not read. Empty means clean.
 */
export async function auditKernel(
	kernel: Kernel,
	files: readonly ScannedFile[],
	census?: KernelCensus,
): Promise<string[]> {
	census ??= await censusKernel(kernel, files);
	// One audited item per `<row> <key>`, its count the key's multiplicity.
	const item = (row: string, key: string) => `${row} ${key}`;
	const counts: Record<string, number> = {};
	const pinned: Record<string, number> = {};
	const read = new Set(files.map((file) => file.rel));
	for (const [row, pin] of Object.entries(kernel.exceptions))
		for (const key of pin.sites) {
			const at = item(row, key);
			pinned[at] = (pinned[at] ?? 0) + 1;
			if (read.has(row.slice(0, row.lastIndexOf("#")))) counts[at] = 0;
		}
	for (const [row, sites] of census.sites)
		for (const site of sites) {
			const at = item(row, site.key);
			counts[at] = (counts[at] ?? 0) + 1;
		}
	const audit = auditSymbolCounts({
		sweepName: `kernel ${kernel.id} (owner ${kernel.owner})`,
		counts,
		pinned,
		oneSided: true,
		remediation: kernel.remedy,
	});
	const rows = new Set(
		audit.unaccounted.map((at) => at.slice(0, at.indexOf(" "))),
	);
	const where = [...rows].map((row) => {
		const lines = (census.sites.get(row) ?? []).map(
			(site) => `:${site.line} ${site.key} ${site.form}`,
		);
		return `  ${row} sites: ${lines.join(" | ")}`;
	});
	return where.length === 0 ? audit.problems : [...audit.problems, ...where];
}

/** The live sites of one primitive, pinned or not. */
function population(census: KernelCensus, primitive: string): number {
	let live = 0;
	for (const [row, sites] of census.sites)
		if (row.endsWith(`#${primitive}`)) live += sites.length;
	return live;
}

/**
 * The live population one primitive must clear: four fifths of its pinned
 * keys, and at least one. A one-sided audit passes every fall, so this floor
 * is what catches a matcher that stopped matching some of its sites (#6019
 * review F2: a matcher blind on files over 20,000 characters fell from 95
 * path-resolve-keyed sites to 17). At most a fifth of the pinned keys may fall
 * before the floor asks for the fallen keys to be pruned; the floor rounds up,
 * so four pinned keys give 4, never the 3 (75%) that rounding down gave (#6019
 * review T6).
 */
export function floorOf(kernel: Kernel, primitive: string): number {
	let pinned = 0;
	for (const [row, pin] of Object.entries(kernel.exceptions))
		if (row.endsWith(`#${primitive}`)) pinned += pin.sites.length;
	return Math.max(1, Math.ceil((pinned * 4) / 5));
}

/** Each primitive whose live population is under {@link floorOf}. */
export function floorProblems(kernel: Kernel, census: KernelCensus): string[] {
	return kernel.primitives.flatMap((primitive) => {
		const live = population(census, primitive);
		const floor = floorOf(kernel, primitive);
		return live >= floor
			? []
			: [
					`kernel ${kernel.id}: ${primitive} has ${live} live sites, under its floor of ${floor} (four fifths of its pinned keys). Either the matcher went blind on some sites, or the fallen keys need pruning: print the live keys with PI_LENS_PRINT_PINS=1 and delete the pinned keys no site has.`,
				];
	});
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
		if (!kernel.primitives.includes(primitive))
			problems.push(`${row}: ${kernel.id} has no primitive ${primitive}`);
		if (file === kernel.owner)
			problems.push(`${row}: the owner needs no row; it is never scanned`);
		if (pin.sites.length === 0) problems.push(`${row}: the row pins no site`);
		for (const key of pin.sites)
			if (!SITE_KEY.test(key))
				problems.push(`${row}: ${JSON.stringify(key)} is not a site key`);
		if (pin.reason.trim().length < MIN_REASON_LENGTH)
			problems.push(
				`${row}: the reason is under ${MIN_REASON_LENGTH} characters`,
			);
	}
	return problems;
}

/** `<declaration>:<8 hex>` or `<8 hex>`, as {@link stableOccurrenceKey} ends. */
const SITE_KEY = /^(?:[^\s#]+:)?[0-9a-f]{8}$/;
