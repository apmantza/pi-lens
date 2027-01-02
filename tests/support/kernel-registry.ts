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

import { scanPathIdentitySites } from "./path-identity-scan.js";
import { isUnadmittedShape, scanFileSource } from "./project-json-read-scan.js";
import { flatMarkers, ROOT_RULES } from "../../clients/tool-cwd.js";
import {
	scanMarkerListSites,
	scanRootClimbSites,
} from "./project-root-scan.js";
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

const PATH_KEY_CARRIER =
	"a type that carries PathKey from `revivePathKey` or `fromTurnStateKey` to its reader; it casts nothing, so no string becomes a key here (#6375)";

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

const LINK_CHAIN_HOPS =
	"clients/lsp/edits.ts isLinkToDestination follows a symlink's own text one hop at a time (readlink, each hop resolved against the link's directory) to list the entries its chain passes through (#6285 r2 N1), not a climb toward a root: walkUpDirs would resolve the very links the check inspects";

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
		"Derive the key through clients/path-utils.ts (normalizeMapKey for a map key, realpathOrResolve for a native-form identity, walkUpDirs for an upward climb; pathToUri to build a file URI, diskPathOfUri, uriKey, keyOfUri or decodeFileUri to read one), or pin the row with the reason it is not an identity derivation (a spelling memo, a call-local dedupe, a containment that must refuse a missing path, a module's own location). Refs #4689, #4966, #5970.",
	exceptions: {
		"clients/actionable-warnings.ts#raw-file-uri": {
			sites: [
				"ACTIONABLE_WARNINGS_MAX_CODE_ACTIONS_PER_FILE:73233522",
				"ACTIONABLE_WARNINGS_MAX_CODE_ACTIONS_PER_FILE:5a4e78bb",
			],
			reason: PATH_KEY_CARRIER,
		},
		"clients/advisory-provenance.ts#raw-file-uri": {
			sites: [
				"parseScannedAtMs:96adf7de",
				"parseScannedAtMs:7ed0b5ff",
				"partitionFindingsByCitedPath:b9ab7c60",
			],
			reason: PATH_KEY_CARRIER,
		},
		"clients/blocker-ledger.ts#path-resolve-keyed": {
			sites: ["BlockerLedger:c27a685a", "BlockerLedger:c3438b3e"],
			reason: LOCAL_DEDUPE,
		}, // `applyInlineBlockerPolicyVerdicts` builds its set and probes it from the same record's `filePath` in one call (moved from `runtime-coordinator.ts`, #5999 S2)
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
		"clients/git-guard.ts#raw-file-uri": {
			sites: ["blockerSectionFile:c23c6e89", "attributedLines:34ed8677"],
			reason: PATH_KEY_CARRIER,
		},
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
		"clients/lsp/document-drift.ts#path-resolve-keyed": {
			sites: ["DocumentDriftSync:66ddea34"],
			reason: LSP_RESYNC_TARGETS,
		},
		"clients/lsp/edits.ts#hand-rolled-upward-walk": {
			sites: ["isLinkToDestination:47798997", "planWorkspaceEdit:e897a1aa"],
			reason: URI_KEY_INDEX_WALK + "; " + LINK_CHAIN_HOPS,
		},
		"clients/lsp/edits.ts#raw-realpath": {
			sites: [
				"35f7afe3",
				"captureRenameExpectedContent:f74ad27b",
				"captureRenameExpectedContent:63a8311c",
			],
			reason: RENAME_EXPECTED_CONTENT,
		}, // :6, :879, :891
		"clients/lsp/opengrep-private-root.ts#raw-file-uri": {
			sites: [
				"SESSION_DIR:1711a769",
				"SESSION_DIR:6d24eaee",
				"opengrepPrivateRoot:3e03287a",
			],
			reason:
				"PathKey as the type of the scan maps (#6375); the keys come from keyOfUri and pathKeyOf",
		},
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
		"clients/path-types.ts#raw-file-uri": {
			sites: [
				"08801b69",
				"31fddca5",
				"4799a1bf",
				"f1af317b",
				"22b60251",
				"a26c211d",
				"ae8388f3",
				"toolBaseDir:4996f3c2",
				"diskFrom:360ef317",
				"pathKeyOf:4226a0bb",
				"diskPathOfUri:0b2d65bc",
				"keyOfUri:d21983d4",
				"revivePathKey:96cd8212",
			],
			reason:
				"declares the path brands and holds their only casts (#6375); it builds no file URI, and it reads one and derives a key only through path-utils",
		},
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
			sites: ["drainAgentEnd:1ade65b2", "drainAgentEnd:bcfa813a"],
			reason: RUN_LOCAL_ITERATED,
		}, // :562, :812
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
		"clients/tool-config-presence.ts#hand-rolled-upward-walk": {
			sites: ["configIgnoresFiles:a710b5e0"],
			reason:
				"follows a yamllint config's `extends` chain from file to base, not a climb to the root",
		},
		"clients/turn-end/lanes/dead-code.ts#raw-file-uri": {
			sites: ["87345fc8", "72750585", "c9697957"],
			reason: PATH_KEY_CARRIER,
		},
		"clients/turn-end/lanes/madge.ts#path-resolve-keyed": {
			sites: ["checkTurnEndCircularImports:ddbece4c"],
			reason: RUN_LOCAL_ITERATED,
		},
		"clients/word-index-live.ts#path-resolve-keyed": {
			sites: [
				"acquireWarmWordIndex:af7516a1",
				"acquireWarmWordIndex:13b8f995",
				"acquireWarmWordIndex:2aaf0654",
				"adoptPublishedWarmWordIndex:08d1808b",
			],
			reason: SPELLING_MEMO,
		}, // :174, :187, :201, :226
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
			sites: ["parseRenderedTrivyOutput:f9c5acee"],
			reason: NOT_A_FILE + " (trivy stdout over a rendered chart)",
		},
		"clients/dispatch/runners/phpstan.ts#json-parse-of-file-text": {
			sites: ["parsePhpstanJson:66ecf3fc", "anchorPhpstanConfig:5c74fbe2"],
			reason: NOT_A_FILE + " (phpstan analyse and dump-parameters stdout)",
		},
		"clients/dispatch/runners/psscriptanalyzer.ts#json-parse-of-file-text": {
			sites: ["parsePSAnalyzerOutput:504d6822"],
			reason: NOT_A_FILE + " (PSScriptAnalyzer stdout)",
		},
		"clients/dispatch/runners/trivy-config.ts#json-parse-of-file-text": {
			sites: ["parseTrivyConfigOutput:f9c5acee"],
			reason: NOT_A_FILE + " (trivy config stdout)",
		},
		"clients/dispatch/runners/utils/tool-failure.ts#json-parse-of-file-text": {
			sites: ["readReport:35a08267"],
			reason: NOT_A_FILE + " (a tool's printed report)",
		},
		"clients/durable-store.ts#json-parse-of-file-text": {
			sites: ["parseJsonObjectStore:26fd7127"],
			reason:
				OWN + " (the disposition and suppression stores, handed in as text)",
		},
		"clients/file-utils.ts#json-parse-of-file-text": {
			sites: ["hasReport:27add329"],
			reason: NOT_A_FILE + " (a fixer's stdout report)",
		},
		"clients/fix-worklog.ts#json-parse-of-file-text": {
			sites: ["readWorklog:3eb0f3c9"],
			reason: OWN + " (the fix worklog, one JSON object per line)",
		},
		"clients/govulncheck-client.ts#json-parse-of-file-text": {
			sites: ["readJsonValues:7fcc1073"],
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
		"clients/lsp/client.ts#json-parse-of-file-text": {
			sites: ["attachWireTap:42c12571"],
			reason:
				"parses nothing: the wire tap names vscode-jsonrpc's `TraceFormat.JSON` trace option, and the file's fs reads are document text, never JSON (#6247)",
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
			sites: ["cleanStaleTsBuildInfo:a3321aff"],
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

// ── project root (#6086) ────────────────────────────────────────────────────

const LSP_SERVER_ROOT_RULE =
	"an LSP server's root engine: the async, memoised climb (#3412, #5814) that `serverRoot` builds from the server's `lsp:<id>` row of ROOT_RULES in clients/tool-cwd.ts, and the workspace hoist that row names (the #5978 venv veto, the #1671 and #5937 manifest hoists, the #1412 tsconfig rule). The markers are the row's; tests/clients/project-root-agreement-6086.test.ts checks every server reads its own row and pins its answer beside the runner and formatter roots";

const DISPATCH_LANGUAGE_ROOT =
	"resolveLanguageRootForFile is the dispatch context's language root (`ctx.cwd`), the start the tool-cwd seam climbs from and bounds by; it reads the same language table (`rootMarkersForFile`) the seam reads, and the agreement grid pins it";

const WALK_ENGINE =
	"the walk itself: path-utils.ts defines walkUpDirs and the marker finders built on it, and workspace-topology.ts is the cached sync listing; both are engines a root rule calls, not a rule of their own, and the audit's fold keeps them as the two engines";

const TOOL_AGREEMENT_EVIDENCE =
	"tool-agreement evidence: which package.json and lockfile declare a tool's version (#3005), read for the version they hold; the climb picks no spawn root, and a tool's root is its row in clients/tool-cwd.ts";

const HELM_CHART_ROOT =
	"a Helm chart root (the nearest Chart.yaml): a chart is a unit helm renders, not a project root, and helm-render passes it to the seam through `ctx.rootMarkers` already";

const SESSION_CLASSIFICATION =
	"who owns a file or a session, not a tool's root: analysis-root classifies an out-of-session file (#4242, #6192), startup-scan and runtime-session ask whether the session cwd is a project (above HOME too), and the ephemeral and session-repository checks classify a directory";

const OWN_INSTALL =
	"pi-lens's own install or repository root (the package that holds this module, the warm-build checkout), found from its own location; it never names a user's project";

const CONFIG_LOOKUP =
	"a config or environment lookup that reads a value out of the file it finds (a config's presence or settings, a Cargo edition, a Gradle style, a venv, a uv workspace); config presence is clients/tool-config-presence.ts's seam (#5408), and none of these picks a spawn root";

const BINARY_LOOKUP =
	"a binary, grammar or node_modules lookup that climbs for an executable or an install, not a root: which tool runs is the resolver's question (#5410), and the spawn root still comes from tool-cwd";

const HOST_PACKAGE_LOOKUP =
	"the running host package manifest is a module-install lookup, not a project root: host-version finds the installed @earendil-works/pi-coding-agent package.json from process.argv, process.execPath or this module's node_modules, never a user project root (#6362)";

const GIT_BOUNDARY =
	"a git boundary: whether a file sits in a repository, a nested repository or a foreign checkout, and where its .git or .gitignore root is; a repository is not a tool's project root";

const MODULE_RESOLUTION =
	"import resolution for the review graph: the nearest tsconfig, go.mod or source root for an import specifier is the language's module resolution, which #6086 lists outside its scope";

const KIND_DETECTION =
	"which language, test runner or server a file or project is, detected by a named file's presence: file-kinds' named files and the shared Lean, .NET and Terragrunt lists ROOT_RULES reads, the language registry, the startup language profile (PROJECT_MARKERS_BY_KIND) and a server's handled files; no directory is picked as a root";

const NAME_FILTER =
	"a file-name or directory-name filter (generated lockfiles, out-of-band changes, scan excludes, scratch trees, comment syntax, trivy targets): it classifies a path by its own name and never climbs to a root";

const LSP_CLIENT_COALESCING =
	"LSP client coalescing (#1373, #4548, #5964) and the excluded-root fallback: whether a nested server root keeps its own client, and where a file in a fixture or staging directory is hosted; the server's own root is its `lsp:<id>` row of ROOT_RULES, and these lists move into it with the coalescing rule";

const TEST_RUNNER_DETECTION =
	"the test-runner table (which runner a project uses, by its config files) and the foreign-checkout check of a test file's .git; the runner's spawn cwd is resolveToolCwd's, and the agreement census pins its spawnCwdMarkers carrier";

const EXISTING_ANCESTOR =
	"the nearest ancestor that exists, or every ancestor of a path (a cache clear at and above a root, a parent check before a write); no marker decides it, so it is not a project root";

/** Every marker a root rule names: the `marker-list` vocabulary. */
const ROOT_MARKER_NAMES: ReadonlySet<string> = new Set(
	Object.values(ROOT_RULES).flatMap((rule) => flatMarkers(rule)),
);

const CARGO_MEMBER =
	"an existence check for a Cargo.toml above the crate, asking only whether `cargo locate-project` must name the workspace root; the root itself is cargo's answer (#6761)";

const PROJECT_ROOT: Kernel = {
	id: "project-root",
	owner: "clients/tool-cwd.ts",
	primitives: ["root-climb", "marker-list"],
	match: (source) => [
		...scanRootClimbSites(source).map((site) => ({
			primitive: "root-climb",
			line: site.line + 1,
			form: site.form,
		})),
		...scanMarkerListSites(source, ROOT_MARKER_NAMES).map((site) => ({
			primitive: "marker-list",
			line: site.line + 1,
			form: site.form,
		})),
	],
	remedy:
		"Ask clients/tool-cwd.ts for the root (resolveProjectRoot or resolveToolCwd with the subject's ROOT_RULES row; a new rule is a new row there), or pin the row with the reason this climb or marker list is not a project-root decision (a config lookup the presence seam owns, a module resolution, kind detection, a registry). Refs #6086.",
	exceptions: {
		"clients/analysis-root.ts#marker-list": {
			sites: ["73445f3d"],
			reason: SESSION_CLASSIFICATION,
		},
		"clients/analysis-root.ts#root-climb": {
			sites: [
				"03f954f3",
				"configRootOnFileSpelling:f90a8bd9",
				"hasProjectMarker:9dc2e02d",
				"nearestProjectRoot:4686015b",
				"resolveAnalysisRootPath:0eb34fd9",
			],
			reason: SESSION_CLASSIFICATION,
		},
		"clients/cargo-manifest.ts#marker-list": {
			sites: ["resolveCargoPackageEdition:2130bb79"],
			reason: CONFIG_LOOKUP,
		},
		"clients/cargo-manifest.ts#root-climb": {
			sites: [
				"03f954f3",
				"b2029e6a",
				"resolveCargoPackageEdition:2130bb79",
				"resolveCargoPackageEdition:2dcbb169",
			],
			reason: CONFIG_LOOKUP,
		},
		"clients/config-locations.ts#root-climb": {
			sites: ["03f954f3", "configSearchDirs:029f0d55"],
			reason: CONFIG_LOOKUP,
		},
		"clients/dispatch/integration.ts#root-climb": {
			sites: ["03f954f3", "existingDirOf:18efe123"],
			reason: EXISTING_ANCESTOR,
		},
		"clients/dispatch/runners/helm-lint.ts#root-climb": {
			sites: ["939136d9", "helmLintRunner:aeec8334"],
			reason: HELM_CHART_ROOT,
		},
		"clients/dispatch/runners/helm-render.ts#root-climb": {
			sites: ["939136d9", "helmRenderRunner:aeec8334"],
			reason: HELM_CHART_ROOT,
		},
		"clients/dispatch/runners/rust-clippy.ts#marker-list": {
			sites: ["rustClippyRunner:a0260fbf"],
			reason: CARGO_MEMBER,
		},
		"clients/dispatch/runners/rust-clippy.ts#root-climb": {
			sites: ["6aa1e83e", "rustClippyRunner:a0260fbf"],
			reason: CARGO_MEMBER,
		},
		"clients/dispatch/runners/utils/read-only-check.ts#root-climb": {
			sites: ["f8dc371e", "packageDirsBeside:74e594fd"],
			reason:
				"locating a tool's own npm package root beside the resolved command (or in the managed tools tree) is module-install resolution, not a project-root decision (#5310)",
		},
		"clients/dispatch/suppress-writer.ts#marker-list": {
			sites: ["d2daba77"],
			reason: NAME_FILTER,
		},
		"clients/ephemeral-root.ts#root-climb": {
			sites: ["03f954f3", "classifyTmpDir:167fdea2"],
			reason: SESSION_CLASSIFICATION,
		},
		"clients/file-kinds.ts#marker-list": {
			sites: [
				"DOTNET_CSHARP_PROJECT_MARKERS:62cff059",
				"DOTNET_CSHARP_ROOT_MARKERS:e78717bd",
				"DOTNET_FSHARP_ROOT_MARKERS:843a5262",
				"GROOVY_FILENAMES:45538c84",
				"LEAN_ROOT_MARKERS:6be8f1f2",
				"isReadableSourceFile:e3c09d10",
			],
			reason: KIND_DETECTION,
		},
		"clients/file-kinds.ts#root-climb": {
			sites: ["1f756f52", "isHelmYamlTemplatePath:2fefeb37"],
			reason: HELM_CHART_ROOT,
		},
		"clients/file-utils.ts#marker-list": {
			sites: ["isPiLensInternalPath:3c9ad236"],
			reason: NAME_FILTER,
		},
		"clients/file-utils.ts#root-climb": {
			sites: ["03f954f3", "resolveGitIgnoreRoot:d2c0c6d3"],
			reason: GIT_BOUNDARY,
		},
		"clients/formatters.ts#marker-list": {
			sites: [
				"clangFormatFormatter:5403ba24",
				"formatterCacheGeneration:f201737d",
				"gleamFormatter:59e0de01",
				"ocamlformatFormatter:cbe61fd0",
				"phpCsFixerFormatter:e5c9e469",
				"styluaFormatter:18913b8d",
			],
			reason: CONFIG_LOOKUP,
		},
		"clients/formatters.ts#root-climb": {
			sites: [
				"03f954f3",
				"_findUpForTests:166e05e9",
				"canUseBundleExec:585e067d",
				"clangFormatFormatter:8822023c",
				"fileExists:5d8cc943",
				"findUp:fccf97e8",
				"formatterConfigSignature:9304b840",
				"gleamFormatter:59e0de01",
				"ocamlformatFormatter:8822023c",
				"phpCsFixerFormatter:e5c9e469",
				"styluaFormatter:18913b8d",
			],
			reason: CONFIG_LOOKUP,
		},
		"clients/generated-artifacts.ts#marker-list": {
			sites: ["GENERATED_HEADER_PATTERNS:d0b800f2"],
			reason: NAME_FILTER,
		},
		"clients/gitleaks-client.ts#root-climb": {
			sites: ["03f954f3", "isInsideNestedGitRepository:28999dbf"],
			reason: GIT_BOUNDARY,
		},
		"clients/gradle-ktfmt-style.ts#marker-list": {
			sites: ["b8820409"],
			reason: CONFIG_LOOKUP,
		},
		"clients/gradle-ktfmt-style.ts#root-climb": {
			sites: ["c1f8088a", "resolveKtfmtGradleStyle:8b4f396a"],
			reason: CONFIG_LOOKUP,
		},
		"clients/host-version.ts#root-climb": {
			sites: [
				"c1f8088a",
				"manifestDirsForEntry:191c640e",
				"hostPackageCandidates:cbdc6e17",
			],
			reason: HOST_PACKAGE_LOOKUP,
		}, // :15 import, :75, :92
		"clients/knip-client.ts#marker-list": {
			sites: ["readOverridePinnedPackageNames:ddc2c932"],
			reason: CONFIG_LOOKUP,
		},
		"clients/language-profile.ts#marker-list": {
			sites: [
				"PROJECT_MARKERS_BY_KIND:0b03699b",
				"PROJECT_MARKERS_BY_KIND:0b9b96bd",
				"PROJECT_MARKERS_BY_KIND:12d8a4a3",
				"PROJECT_MARKERS_BY_KIND:19f69969",
				"PROJECT_MARKERS_BY_KIND:22440620",
				"PROJECT_MARKERS_BY_KIND:27ccfb64",
				"PROJECT_MARKERS_BY_KIND:2bdb8e35",
				"PROJECT_MARKERS_BY_KIND:34037d27",
				"PROJECT_MARKERS_BY_KIND:36b1e98f",
				"PROJECT_MARKERS_BY_KIND:502a7053",
				"PROJECT_MARKERS_BY_KIND:5ca4956f",
				"PROJECT_MARKERS_BY_KIND:77c8b90f",
				"PROJECT_MARKERS_BY_KIND:96233044",
				"PROJECT_MARKERS_BY_KIND:98b185b3",
				"PROJECT_MARKERS_BY_KIND:9cfdb119",
				"PROJECT_MARKERS_BY_KIND:a5da4460",
				"PROJECT_MARKERS_BY_KIND:adf41b5a",
				"PROJECT_MARKERS_BY_KIND:c5c5739f",
				"PROJECT_MARKERS_BY_KIND:e3812c30",
				"PROJECT_MARKERS_BY_KIND:f4d6b169",
			],
			reason: KIND_DETECTION,
		},
		"clients/language-profile.ts#root-climb": {
			sites: ["fe7a8ebb", "resolveLanguageRootForFile:571bf51d"],
			reason: DISPATCH_LANGUAGE_ROOT,
		},
		"clients/language-registry.ts#marker-list": {
			sites: [
				"LANGUAGES:04753159",
				"LANGUAGES:0d2bee5d",
				"LANGUAGES:9a6c1b2e",
				"LANGUAGES:b60b5b7f",
			],
			reason: KIND_DETECTION,
		},
		"clients/lsp/edits.ts#root-climb": {
			sites: ["6c1e56da", "assertParentIsUsable:d965f2b3"],
			reason: EXISTING_ANCESTOR,
		},
		"clients/lsp/environment-gap.ts#root-climb": {
			sites: [
				"03f954f3",
				"declaredPackageNames:0e080ddb",
				"lookUpward:0e080ddb",
			],
			reason: BINARY_LOOKUP,
		},
		"clients/lsp/lombok.ts#marker-list": {
			sites: ["LOMBOK_ENV_KEYS:3b77b4ca"],
			reason: CONFIG_LOOKUP,
		},
		"clients/lsp/opengrep-private-root.ts#marker-list": {
			sites: ["STARTUP_SCAN_WAIT_MS:eb8a1d45"],
			reason:
				"the ignore files copied beside a private copy (#6506); they pick no project root",
		},
		"clients/lsp/server-config-files.ts#marker-list": {
			sites: [
				"CONFIG_FILE_SERVERS:2cefe7d2",
				"CONFIG_FILE_SERVERS:873c819f",
				"CONFIG_FILE_SERVERS:b181c7dd",
				"CONFIG_FILE_SERVERS:c0504374",
				"CONFIG_FILE_SERVERS:c9fefba3",
				"SERVER_CONFIG_FILE_NAMES:6c1a4a3c",
			],
			reason: CONFIG_LOOKUP,
		},
		"clients/lsp/server-roots.ts#marker-list": {
			sites: [
				"FALLBACK_PROJECT_MARKERS:3b6fc7c8",
				"FIXTURE_ROOT_SEGMENTS:3d6091c4",
				"LANGUAGE_BOUNDARY_MARKERS:bdc38298",
				"LANGUAGE_BOUNDARY_MARKERS:de0c1fba",
			],
			reason: LSP_CLIENT_COALESCING,
		},
		"clients/lsp/server-roots.ts#root-climb": {
			sites: [
				"03f954f3",
				"IgnoreHomeRoot:d02484ad",
				"NearestRoot:b4a0c20c",
				"NearestRoot:b4a0c20c",
				"NearestRoot:fccf97e8",
				"PriorityRoot:e648f721",
				"RootWithFallback:8891e9e0",
				"WorkspacePriorityRoot:260b7324",
				"findGitBoundary:ac12da87",
				"nearestNonExcludedFallbackRoot:42dcc78d",
				"rootMtimeBound:6b32e369",
				"serverRoot:1615e530",
				"serverRoot:2c34c152",
				"serverRoot:2e52105e",
				"serverRoot:41a3e7e7",
			],
			reason: LSP_SERVER_ROOT_RULE,
		},
		"clients/lsp/server.ts#root-climb": {
			sites: ["344bd8b7", "4ce77026", "84e5c607", "9a1d23c1"],
			reason: LSP_SERVER_ROOT_RULE,
		},
		"clients/lsp/servers/dotnet.ts#root-climb": {
			sites: [
				"03f954f3",
				"9a1d23c1",
				"CSharpWorkspaceRoot:1e9f121a",
				"csharpSolutionRoot:76ed00d0",
			],
			reason: LSP_SERVER_ROOT_RULE,
		},
		"clients/lsp/servers/jvm.ts#root-climb": {
			sites: [
				"0259a7b5",
				"9a1d23c1",
				"JavaWorkspaceRoot:4c1eccb0",
				"JavaWorkspaceRoot:76ed00d0",
			],
			reason: LSP_SERVER_ROOT_RULE,
		},
		"clients/lsp/servers/python.ts#root-climb": {
			sites: ["344bd8b7", "pythonCheckerRoot:565960ed"],
			reason: LSP_SERVER_ROOT_RULE,
		},
		"clients/lsp/servers/rust.ts#root-climb": {
			sites: [
				"03f954f3",
				"9a1d23c1",
				"RustWorkspaceRoot:76ed00d0",
				"RustWorkspaceRoot:e03e301b",
			],
			reason: LSP_SERVER_ROOT_RULE,
		},
		"clients/lsp/servers/simple.ts#marker-list": {
			sites: ["CMakeServer:471562d3"],
			reason: KIND_DETECTION,
		},
		"clients/lsp/servers/typescript.ts#root-climb": {
			sites: [
				"03f954f3",
				"8e3578a9",
				"9a1d23c1",
				"TypeScriptConfigRootEither:bae2693e",
				"TypeScriptConfigRootTsOnly:56a55807",
				"TypeScriptToolingRoot:395bc3e6",
				"findAncestorFile:7ae061a3",
				"findAncestorFile:b3a7e972",
				"findAncestorFileAmong:5763f316",
				"findExtensionBoundedRoot:38d990db",
				"findNativeTypeScriptLsp:a2fa913f",
				"findTsserverPath:d118ad13",
				"launchClassicTypeScript:3348881b",
				"launchClassicTypeScript:46042766",
				"launchClassicTypeScript:579cc55e",
			],
			reason: LSP_SERVER_ROOT_RULE,
		},
		"clients/lsp/workspace-diagnostics-cache.ts#root-climb": {
			sites: ["03f954f3", "clearWorkspaceDiagnosticsCacheAtAndAbove:1defd500"],
			reason: EXISTING_ANCESTOR,
		},
		"clients/metrics-history.ts#marker-list": {
			sites: ["isInsideGitRepo:df3197bc"],
			reason: GIT_BOUNDARY,
		},
		"clients/metrics-history.ts#root-climb": {
			sites: [
				"03f954f3",
				"bc578df8",
				"getCurrentCommit:7049c4a1",
				"isInsideGitRepo:df3197bc",
			],
			reason: GIT_BOUNDARY,
		},
		"clients/metrics/complexity-baseline.ts#root-climb": {
			sites: ["03f954f3", "existingDir:38763942"],
			reason: EXISTING_ANCESTOR,
		},
		"clients/out-of-band-changes.ts#marker-list": {
			sites: ["0e1cd9b6"],
			reason: NAME_FILTER,
		},
		"clients/package-manager.ts#root-climb": {
			sites: ["03f954f3", "localBinDirs:29cb8fbb"],
			reason: BINARY_LOOKUP,
		},
		"clients/package-root.ts#root-climb": {
			sites: ["c1f8088a", "getPackageRoot:c3806fb9"],
			reason: OWN_INSTALL,
		},
		"clients/path-utils.ts#root-climb": {
			sites: [
				"findLocalToolConfig:549600b1",
				"findNearestContaining:7049c4a1",
				"findNearestMarkerRoot:cd0fdd99",
				"findNearestMarkerRoot:deba1140",
				"findNearestMarkerRootDetailed:cd0fdd99",
				"isRealGitMarker:636aef88",
				"pathsEqual:8ac6e7d9",
				"walkUpDirs:12aa0176",
			],
			reason: WALK_ENGINE,
		},
		"clients/php-cs-fixer-config.ts#marker-list": {
			sites: ["83d9c4fc"],
			reason: CONFIG_LOOKUP,
		},
		"clients/project-conventions.ts#marker-list": {
			sites: ["detectVite:75ccced2"],
			reason: CONFIG_LOOKUP,
		},
		"clients/project-disk-stamp.ts#marker-list": {
			sites: [
				"BUILD_OUTPUT_DIR:478cbc8e",
				"STAMP_CONCURRENCY:2ca0e145",
				"stampRoot:f53de5a2",
			],
			// The first two name folders the walk leaves out; neither finds a root.
			reason: GIT_BOUNDARY,
		},
		"clients/project-disk-stamp.ts#root-climb": {
			sites: ["bc578df8", "stampRoot:f53de5a2"],
			reason: GIT_BOUNDARY,
		},
		"clients/project-lens-config.ts#root-climb": {
			sites: ["03f954f3", "findNestedProjectMutationValue:48e90702"],
			reason: CONFIG_LOOKUP,
		},
		"clients/project-root-markers.ts#marker-list": {
			sites: ["7522c848"],
			reason: SESSION_CLASSIFICATION,
		},
		"clients/python-environment.ts#marker-list": {
			sites: ["readRuffTier:02bbf65b"],
			reason: CONFIG_LOOKUP,
		},
		"clients/python-environment.ts#root-climb": {
			sites: [
				"03f954f3",
				"detectPythonTargetVersion:28f57681",
				"findUvWorkspace:029f0d55",
			],
			reason: CONFIG_LOOKUP,
		},
		"clients/review-graph/git-identity.ts#root-climb": {
			sites: ["03f954f3", "resolveGitDir:0519011a"],
			reason: GIT_BOUNDARY,
		},
		"clients/review-graph/import-resolvers.ts#root-climb": {
			sites: [
				"ebb217b5",
				"findGoModule:999fbd88",
				"findPackageImportsScope:493d4ab5",
				"javaSourceRoots:999fbd88",
				"pythonRoots:873c1627",
				"resolveDartPackage:9effd9d3",
			],
			reason: MODULE_RESOLUTION,
		},
		"clients/review-graph/resolver-project-files.ts#marker-list": {
			sites: ["hasWorkspaceManifest:6edc6887"],
			reason: MODULE_RESOLUTION,
		},
		"clients/review-graph/tsconfig-paths.ts#marker-list": {
			sites: ["judgeChain:3a5dbb82"],
			reason: CONFIG_LOOKUP,
		},
		"clients/review-graph/tsconfig-paths.ts#root-climb": {
			sites: ["7f06dd88", "packageNameAbove:3472f8ed", "judgeChain:650da487"],
			reason: CONFIG_LOOKUP,
		},
		"clients/review-graph/workspace-modules.ts#marker-list": {
			sites: ["readModuleGraph:f254a4fe"],
			reason: MODULE_RESOLUTION,
		},
		"clients/runtime-session.ts#root-climb": {
			sites: ["e29ecbdf", "resolveSnapshotRoot:6a1dcdb3"],
			reason: SESSION_CLASSIFICATION,
		},
		"clients/scratch-tree-policy.ts#marker-list": {
			sites: ["getScratchTreeFnmatchPatterns:4b7f5811"],
			reason: NAME_FILTER,
		},
		"clients/session-repository.ts#root-climb": {
			sites: [
				"03f954f3",
				"projectLocalBinDirs:f1212760",
				"sessionRepositoryJudge:6e025358",
			],
			reason: SESSION_CLASSIFICATION,
		},
		"clients/sg-runner.ts#marker-list": {
			sites: ["SgRunner:ae1dadde"],
			reason: GIT_BOUNDARY,
		},
		"clients/sg-runner.ts#root-climb": {
			sites: [
				"SgRunner:1ccaa288",
				"SgRunner:2f339e9e",
				"SgRunner:ae1dadde",
				"ed381b63",
				"ed381b63",
			],
			reason: BINARY_LOOKUP,
		},
		"clients/sgconfig.ts#marker-list": {
			sites: ["4f70584f"],
			reason: CONFIG_LOOKUP,
		},
		"clients/startup-scan.ts#root-climb": {
			sites: [
				"03f954f3",
				"computeStartupScanContext:bf8e075e",
				"findNearestProjectRoot:29cb8fbb",
				"isStartupScanVerdictFresh:aecbf63d",
				"resolveStartupScanContextAsync:bf8e075e",
			],
			reason: SESSION_CLASSIFICATION,
		},
		"clients/test-runner-client.ts#marker-list": {
			sites: [
				"RUNNERS:1e6c16b9",
				"RUNNERS:2a5242b4",
				"RUNNERS:420c2637",
				"RUNNERS:51def8b8",
				"RUNNERS:a48f722d",
				"RUNNERS:a68fd415",
				"RUNNERS:bbef07ee",
				"RUNNERS:dfe04054",
				"RUNNERS:fd167c74",
				"foreignGitRoot:3e8dc594",
				"foreignGitRoot:7b9138e1",
				// #6797: the module whose reports a finished gradle run wrote.
				"readGradleCounts:ac0422d0",
			],
			reason: TEST_RUNNER_DETECTION,
		},
		"clients/test-runner-client.ts#root-climb": {
			sites: [
				"9e7d36ba",
				"daa1f54e",
				"findHoistedNodeModulesPackage:47f3ab60",
				"foreignGitRoot:38f932cc",
				"foreignGitRoot:3e8dc594",
			],
			reason: GIT_BOUNDARY,
		},
		"clients/tool-agreement.ts#marker-list": {
			sites: [
				"NODE_PACKAGES:d03083dd",
				"TOOL_AGREEMENT_POLICIES:1985fe17",
				"TOOL_AGREEMENT_POLICIES:1f0080a4",
				"TOOL_AGREEMENT_POLICIES:1f0080a4",
				"TOOL_AGREEMENT_POLICIES:8040f700",
				"TOOL_AGREEMENT_POLICIES:9cedc7f8",
				"TOOL_AGREEMENT_POLICIES:c382370f",
				"TOOL_AGREEMENT_POLICIES:d859dcab",
				"TOOL_AGREEMENT_POLICIES:d859dcab",
				"TOOL_AGREEMENT_POLICIES:e13928b6",
				"TOOL_AGREEMENT_POLICIES:f562ec32",
				"establishToolAgreement:44b86d49",
				"establishToolAgreement:90a24f9b",
				"hasMarker:44b86d49",
				"nodeAgreement:44b86d49",
			],
			reason: TOOL_AGREEMENT_EVIDENCE,
		},
		"clients/tool-agreement.ts#root-climb": {
			sites: [
				"10b8fe6d",
				"establishToolAgreement:90a24f9b",
				"hasMarker:ff5411ea",
				"nodeAgreement:0e24641c",
			],
			reason: TOOL_AGREEMENT_EVIDENCE,
		},
		"clients/tool-config-presence.ts#marker-list": {
			sites: [
				"TOOL_CONFIG_SPECS:01ea8a1b",
				"TOOL_CONFIG_SPECS:054354a9",
				"TOOL_CONFIG_SPECS:0e98c2be",
				"TOOL_CONFIG_SPECS:32f8bdec",
				"TOOL_CONFIG_SPECS:345f6e90",
				"TOOL_CONFIG_SPECS:3d30f5ea",
				"TOOL_CONFIG_SPECS:478f1ab2",
				"TOOL_CONFIG_SPECS:55d82240",
				"TOOL_CONFIG_SPECS:5b3e2fad",
				"TOOL_CONFIG_SPECS:5d10f4e1",
				"TOOL_CONFIG_SPECS:6d1e438f",
				"TOOL_CONFIG_SPECS:6effaba2",
				"TOOL_CONFIG_SPECS:7b0733b9",
				"TOOL_CONFIG_SPECS:80f744a5",
				"TOOL_CONFIG_SPECS:80f89c64",
				"TOOL_CONFIG_SPECS:814500b8",
				"TOOL_CONFIG_SPECS:8596c783",
				"TOOL_CONFIG_SPECS:85e15136",
				"TOOL_CONFIG_SPECS:88072c36",
				"TOOL_CONFIG_SPECS:8e528d6c",
				"TOOL_CONFIG_SPECS:a727f36e",
				"TOOL_CONFIG_SPECS:a727f36e",
				"TOOL_CONFIG_SPECS:b69bedca",
				"TOOL_CONFIG_SPECS:bf75ad05",
				"TOOL_CONFIG_SPECS:d45a5e53",
				"TOOL_CONFIG_SPECS:d45a5e53",
				"TOOL_CONFIG_SPECS:dbbb0d22",
				"TOOL_CONFIG_SPECS:e04b0923",
				"TOOL_CONFIG_SPECS:e5fec71f",
				"TOOL_CONFIG_SPECS:e5fec71f",
				"TOOL_CONFIG_SPECS:e5fec71f",
				"TOOL_CONFIG_SPECS:e5fec71f",
				"TOOL_CONFIG_SPECS:e5fec71f",
				"TOOL_CONFIG_SPECS:e5fec71f",
				"TOOL_CONFIG_SPECS:f5c39ddf",
				"TOOL_CONFIG_SPECS:fb36c649",
				"TOOL_CONFIG_SPECS:fb39c499",
				"TOOL_CONFIG_SPECS:ff354686",
			],
			reason: CONFIG_LOOKUP,
		},
		"clients/tool-config-presence.ts#root-climb": {
			sites: [
				"03f954f3",
				"b2029e6a",
				"markdownlintConfigBase:f8585b5a",
				"toolConfigDirs:7049c4a1",
			],
			reason: CONFIG_LOOKUP,
		},
		"clients/tool-policy.ts#marker-list": {
			sites: ["biomeConfigArgs:8b718bdd", "hasGradleKtlintPlugin:88ea5db9"],
			reason: CONFIG_LOOKUP,
		},
		"clients/tool-policy.ts#root-climb": {
			sites: [
				"c65f8842",
				"findCompiledClassesDir:a6e7168c",
				"findNearestPackageJsonPath:a6e7168c",
			],
			reason: CONFIG_LOOKUP,
		},
		"clients/tree-sitter-client.ts#root-climb": {
			sites: ["3cb6ef30", "grammarWriteBlockedReason:7cb57d65"],
			reason: BINARY_LOOKUP,
		},
		"clients/trivy-client.ts#marker-list": {
			sites: ["SCAN_TIMEOUT_MS:83d11f40"],
			reason: NAME_FILTER,
		},
		"clients/typos-config.ts#marker-list": {
			sites: ["e8f9c163"],
			reason: CONFIG_LOOKUP,
		},
		"clients/workspace-topology.ts#root-climb": {
			sites: [
				"0319fc78",
				"findGoverningTsconfigDir:ddab3f59",
				"hasBasenameMarker:feabb219",
				"walkToNearestMatch:029f0d55",
				"walkToNearestMatch:32386a85",
			],
			reason: WALK_ENGINE,
		},
		"mcp/server.ts#root-climb": {
			sites: [
				"44dd03a0",
				"REPO_ROOT:4e31df21",
				"findRepoRoot:dd22bcaf",
				"isWarmBuildStale:8f8121cc",
			],
			reason: OWN_INSTALL,
		},
	},
};

export const KERNELS: readonly Kernel[] = [
	PATH_IDENTITY,
	PROJECT_JSON_READ,
	PROJECT_ROOT,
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
