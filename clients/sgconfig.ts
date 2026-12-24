import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { load as loadYaml } from "./deps/js-yaml.js";
import { resolvePackagePath } from "./package-root.js";
import { findLocalToolConfig, realpathOrResolve } from "./path-utils.js";
import {
	getUserRuleRoot,
	ruleCorpusFingerprintForCycle,
	_resetRuleCorpusCycleFingerprintsForTests,
} from "./custom-rule-locations.js";
import { scannerReportParentDir } from "./scanner-temp-root.js";

// ast-grep's root config marker. The `ast-grep lsp` server is workspace-gated:
// it only operates in a project that has an `sgconfig.y[a]ml` at (or above) the
// file. These are the names ast-grep itself looks for as root markers.
const SGCONFIG_NAMES = ["sgconfig.yml", "sgconfig.yaml"] as const;

export interface AstGrepRuleSource {
	dir: string;
	origin: "project" | "user" | "bundled";
	tier: "primary" | "secondary";
	/** Whether the candidate directory exists; health checks keep absent
	 * candidates so they can distinguish absent from unreadable. */
	exists: boolean;
}

interface RuleDocument {
	raw: string;
	id?: string;
}

interface RuleFileSnapshot {
	file: string;
	relativePath: string;
	documents: RuleDocument[];
}

interface RuleSourceSnapshot extends AstGrepRuleSource {
	files: RuleFileSnapshot[];
	digest: string;
}

interface CachedBaseline {
	fingerprint: string;
	path: string;
	mergedDir: string;
}

/**
 * Nearest `sgconfig.y[a]ml` walking up from `startDir`, or undefined if none.
 * Deliberately UNCEILINGED at $HOME (refs #2472 review round 3, F1): ast-grep
 * itself resolves `~/sgconfig.yml` as a legitimate global root config, not an
 * escaped-workspace accident.
 */
export function findLocalSgconfig(startDir: string): string | undefined {
	return findLocalToolConfig(startDir, SGCONFIG_NAMES);
}

/** The config pi-lens ships: it names the bundled rules and no library. */
export function getBundledSgconfig(): string {
	return resolvePackagePath(
		import.meta.url,
		"rules",
		"ast-grep-rules",
		".sgconfig.yml",
	);
}

function bundledRuleCandidates(): Omit<AstGrepRuleSource, "exists">[] {
	const packageRoot = resolvePackagePath(import.meta.url);
	return [
		{
			dir: path.join(packageRoot, "rules", "ast-grep-rules", "rules"),
			origin: "bundled",
			tier: "primary",
		},
		{
			dir: path.join(
				packageRoot,
				"rules",
				"ast-grep-rules",
				"coderabbit",
				"rules",
			),
			origin: "bundled",
			tier: "secondary",
		},
	];
}

function resolveRuleSourceCandidates(
	candidates: Omit<AstGrepRuleSource, "exists">[],
): AstGrepRuleSource[] {
	const seen = new Set<string>();
	const resolved: AstGrepRuleSource[] = [];
	for (const source of candidates) {
		const key = realpathOrResolve(source.dir);
		if (seen.has(key)) continue;
		seen.add(key);
		resolved.push({ ...source, exists: fs.existsSync(source.dir) });
	}
	return resolved;
}

/**
 * Rule sources in the precedence order shared by raw ast-grep/LSP and NAPI:
 * project primary, project secondary, user primary, user secondary, bundled
 * primary, bundled secondary. Cross-origin realpath deduplication keeps the
 * first record for load-time precedence.
 */
export function getAstGrepRuleSources(
	projectRoot = process.cwd(),
): AstGrepRuleSource[] {
	const root = path.resolve(projectRoot || process.cwd());
	const packageRoot = resolvePackagePath(import.meta.url);
	const candidates: Omit<AstGrepRuleSource, "exists">[] = [];

	if (realpathOrResolve(root) !== realpathOrResolve(packageRoot)) {
		candidates.push(
			{
				dir: path.join(root, "rules", "ast-grep-rules", "rules"),
				origin: "project",
				tier: "primary",
			},
			{
				dir: path.join(root, "rules", "ast-grep-rules", "coderabbit", "rules"),
				origin: "project",
				tier: "secondary",
			},
		);
	}
	const userRoot = getUserRuleRoot();
	if (realpathOrResolve(userRoot) !== realpathOrResolve(root)) {
		candidates.push(
			{
				dir: path.join(userRoot, "ast-grep-rules", "rules"),
				origin: "user",
				tier: "primary",
			},
			{
				dir: path.join(userRoot, "ast-grep-rules", "coderabbit", "rules"),
				origin: "user",
				tier: "secondary",
			},
		);
	}

	candidates.push(...bundledRuleCandidates());
	return resolveRuleSourceCandidates(candidates);
}

/**
 * Bundled rule sources in owner precedence, deduplicated only against each
 * other. Health reports the package's own rule directories even when a user
 * or project rule path aliases one of them and cross-origin dedup leaves only
 * the aliasing record (#6397 C6.1).
 */
export function getBundledAstGrepRuleSources(): AstGrepRuleSource[] {
	return resolveRuleSourceCandidates(bundledRuleCandidates());
}

function findYamlFiles(
	dir: string,
	onReadError?: (error: NodeJS.ErrnoException) => void,
): string[] {
	const files: string[] = [];
	let entries: fs.Dirent[];
	try {
		entries = fs
			.readdirSync(dir, { withFileTypes: true })
			.sort((a, b) => a.name.localeCompare(b.name));
	} catch (error) {
		// none: a receiver decides (snapshot keeps readable files; health and rule
		// descriptions get the throw and classify the directory unreadable).
		if (!onReadError) throw error;
		onReadError(error as NodeJS.ErrnoException);
		return files;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...findYamlFiles(full, onReadError));
		} else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
			files.push(full);
		}
	}
	return files;
}

/** The rule-source owner's recursive YAML walk, shared with rule descriptions
 * and their health check (#6385 F3). */
export { findYamlFiles as listAstGrepRuleFiles };

function parseRuleId(raw: string): string | undefined {
	const scalar = raw.match(/^id:\s*(.*?)\s*$/m)?.[1]; // NOSONAR S8786: one line of a rule YAML file, bounded only by the file size; quadratic on a long blank run (#6253)
	if (!scalar) return undefined;
	const withoutComment = scalar.replace(/\s+#.*$/, "").trim(); // NOSONAR S8786: one line of a rule YAML file, bounded only by the file size; quadratic on a long blank run (#6253)
	const unquoted =
		(withoutComment.startsWith('"') && withoutComment.endsWith('"')) ||
		(withoutComment.startsWith("'") && withoutComment.endsWith("'"))
			? withoutComment.slice(1, -1)
			: withoutComment;
	if (/^[A-Za-z0-9_.:-]+$/.test(unquoted)) return unquoted;

	try {
		const parsed = loadYaml(raw);
		if (!parsed || typeof parsed !== "object" || !("id" in parsed)) {
			return undefined;
		}
		const id = (parsed as { id?: unknown }).id;
		return typeof id === "string" ? id : undefined;
	} catch {
		return undefined;
	}
}

function parseRuleDocuments(content: string): RuleDocument[] {
	return content
		.split(/^---\s*$/m)
		.filter((document) => document.trim())
		.map((raw) => ({ raw, id: parseRuleId(raw) }));
}

const bundledSnapshots = new Map<string, RuleSourceSnapshot>();

function snapshotRuleSource(source: AstGrepRuleSource): RuleSourceSnapshot {
	const cacheKey = realpathOrResolve(source.dir);
	if (source.origin === "bundled") {
		const cached = bundledSnapshots.get(cacheKey);
		if (cached) return cached;
	}

	const hash = createHash("sha256");
	const files: RuleSourceSnapshot["files"] = [];
	for (const file of findYamlFiles(source.dir, () => {})) {
		const relativePath = path.relative(source.dir, file);
		hash.update(relativePath);
		hash.update("\0");
		// Guarded read (mirrors loadYamlRuleFiles in yaml-rule-parser.ts): a rule
		// file deleted/renamed between the directory walk and this read (editor
		// churn mid-session) must degrade to "skip this file", not throw —
		// resolveBaselineSgconfig sits on the ast-grep LSP spawn path. The
		// "missing" sentinel still perturbs the digest so the cache re-resolves
		// once the file is readable again.
		let content: string;
		try {
			content = fs.readFileSync(file, "utf8");
		} catch {
			hash.update("missing");
			hash.update("\0");
			continue;
		}
		hash.update(content);
		hash.update("\0");
		const documents = parseRuleDocuments(content);
		if (
			source.origin === "user" &&
			documents.some((document) => !document.id)
		) {
			recordDegradationOnce({
				kind: "ast-grep-rule-invalid",
				subject: file,
				reason: "user ast-grep rule has no valid rule id",
			});
		}
		files.push({ file, relativePath, documents });
	}
	const snapshot = { ...source, files, digest: hash.digest("hex") };
	if (source.origin === "bundled") bundledSnapshots.set(cacheKey, snapshot);
	return snapshot;
}

function sourceFingerprint(sources: RuleSourceSnapshot[]): string {
	const hash = createHash("sha256");
	for (const source of sources) {
		hash.update(source.origin);
		hash.update("\0");
		hash.update(source.tier);
		hash.update("\0");
		hash.update(realpathOrResolve(source.dir));
		hash.update("\0");
		hash.update(source.digest);
		hash.update("\0");
	}
	return hash.digest("hex");
}

/**
 * Fingerprint shared by ast-grep execution and description metadata.
 *
 * Computed at most once per dispatch cycle and reused by every later call in
 * it (#4212 round 4), through the same seam the tree-sitter loader memo uses so
 * both rule families agree on when a corpus is re-read. Without it, every
 * `AstGrepRuleManager.loadRuleDescriptions()` re-walked and re-content-hashed
 * the project and user rule trees — the per-call cost the round-2 verify
 * measured on the tree-sitter side of the same class.
 *
 * `force` recomputes and republishes into the current cycle. Only
 * `resolveBaselineSgconfig` passes it; see there for why that path opts out of
 * the cycle memo.
 */
export function getAstGrepRuleFingerprint(
	projectRoot = process.cwd(),
	options: { force?: boolean } = {},
): string {
	const root = path.resolve(projectRoot || process.cwd());
	return ruleCorpusFingerprintForCycle(
		"ast-grep",
		root,
		(fingerprintRoot) =>
			sourceFingerprint(
				getAstGrepRuleSources(fingerprintRoot)
					.filter((source) => source.exists)
					.map(snapshotRuleSource),
			),
		options.force,
	);
}

function materializeMergedRuleDir(
	sources: RuleSourceSnapshot[],
	mergedDir: string,
): void {
	fs.rmSync(mergedDir, { recursive: true, force: true });
	fs.mkdirSync(mergedDir, { recursive: true });
	const claimedByEarlierSource = new Set<string>();

	for (const [sourceIndex, source] of sources.entries()) {
		const claimedThisSource = new Set<string>();
		for (const [fileIndex, file] of source.files.entries()) {
			const survivingDocuments = file.documents.filter((document) => {
				if (!document.id) return true;
				if (claimedByEarlierSource.has(document.id)) return false;
				claimedThisSource.add(document.id);
				return true;
			});
			if (survivingDocuments.length === 0) continue;

			// Keep files flat for ast-grep's ruleDirs loader while retaining stable,
			// collision-free names for nested catalogs and duplicate basenames.
			const destination = path.join(
				mergedDir,
				`source${sourceIndex}-${String(fileIndex).padStart(5, "0")}.yml`,
			);
			if (survivingDocuments.length === file.documents.length) {
				fs.copyFileSync(file.file, destination);
			} else {
				fs.writeFileSync(
					destination,
					`${survivingDocuments
						.map((document) => document.raw.trim())
						.join("\n---\n")}\n`,
				);
			}
		}
		for (const id of claimedThisSource) claimedByEarlierSource.add(id);
	}
}

const cachedBaselines = new Map<string, CachedBaseline>();

function rootArtifactKey(root: string): string {
	return createHash("sha256").update(root).digest("hex").slice(0, 12);
}

/**
 * Synthesize a per-workspace config whose merged rule directory applies the
 * same project-first, source-layer precedence as the NAPI fallback.
 */
export function resolveBaselineSgconfig(
	projectRoot = process.cwd(),
): string | undefined {
	const root = realpathOrResolve(path.resolve(projectRoot || process.cwd()));
	// FORCED, so this path opts out of the cycle memo. It runs once per
	// ast-grep LSP spawn (`clients/lsp/server.ts`, `spawn(root, options)`),
	// never on a per-file or per-call path, and #497's point-7 contract —
	// pinned by `tests/clients/sgconfig.test.ts` — is that a project rule added
	// mid-session wins on the very next resolve, inside the same cycle. Serving
	// a cycle-memoized fingerprint here would hand the spawned server a merged
	// rule directory built before that rule existed. Forcing also republishes
	// the fresh value into the cycle, so a later description read agrees with
	// the config this just materialized. The snapshot below stays on the miss
	// path: a hit returns before any rule file is read.
	const fingerprint = getAstGrepRuleFingerprint(root, { force: true });
	const cached = cachedBaselines.get(root);
	if (
		cached?.fingerprint === fingerprint &&
		fs.existsSync(cached.path) &&
		fs.existsSync(cached.mergedDir)
	) {
		return cached.path;
	}

	const sources = getAstGrepRuleSources(root)
		.filter((source) => source.exists)
		.map(snapshotRuleSource);
	if (sources.length === 0) return undefined;

	const dir = path.join(scannerReportParentDir(), "pi-lens-ast-grep");
	fs.mkdirSync(dir, { recursive: true });
	const artifactKey = rootArtifactKey(root);
	const file = path.join(
		dir,
		`baseline-${process.pid}-${artifactKey}.sgconfig.yml`,
	);
	const mergedDir = path.join(
		dir,
		`baseline-${process.pid}-${artifactKey}.rules`,
	);
	const protectedArtifacts = new Set<string>([file, mergedDir]);
	for (const baseline of cachedBaselines.values()) {
		protectedArtifacts.add(baseline.path);
		protectedArtifacts.add(baseline.mergedDir);
	}
	cleanupStaleBaselines(dir, protectedArtifacts);
	materializeMergedRuleDir(sources, mergedDir);

	const ruleDirForYaml = mergedDir.split(path.sep).join("/");
	fs.writeFileSync(file, `ruleDirs:\n  - ${JSON.stringify(ruleDirForYaml)}\n`);
	cachedBaselines.set(root, { fingerprint, path: file, mergedDir });
	// Only the current pair is protected: every other baseline this process
	// resolved is an eviction candidate too, or the keep-set would grow with
	// the root count and the cap could never fire. An evicted sibling
	// re-materializes on its next resolve through the existsSync check above.
	enforceBaselineEntryCap(dir, new Set([file, mergedDir]));
	return file;
}

/**
 * Hard bound on the shared scratch dir (#2912: it held ~703,000 entries after
 * one merge train). An entry cap, not a per-session subdirectory: no
 * session-end seam owns this module, and a cap is race-safe across concurrent
 * processes — a sibling whose baseline is evicted re-materializes on its next
 * resolve (the existsSync check above self-heals). Each root baseline is two
 * entries (config + merged rules dir); 24 entries ≈ 12 live roots, ample for
 * concurrent agents times worktrees. Eviction is oldest-mtime-first and emits
 * one bounded record per session.
 */
const SG_BASELINE_RETAINED_ENTRIES = 24;

function enforceBaselineEntryCap(dir: string, keep: Set<string>): void {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	const candidates: { full: string; mtimeMs: number; recursive: boolean }[] =
		[];
	for (const name of names) {
		const isConfig = /^baseline(?:-\d+(?:-[a-f0-9]+)?)?\.sgconfig\.yml$/.test(
			name,
		);
		const isMergedDir = /^baseline-\d+(?:-[a-f0-9]+)?\.rules$/.test(name);
		if (!isConfig && !isMergedDir) continue;
		const full = path.join(dir, name);
		if (keep.has(full)) continue;
		try {
			candidates.push({
				full,
				mtimeMs: fs.statSync(full).mtimeMs,
				recursive: isMergedDir,
			});
		} catch {
			// Racing another session; leave its artifact alone.
		}
	}
	const over = candidates.length + keep.size - SG_BASELINE_RETAINED_ENTRIES;
	if (over <= 0) return;
	candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
	let evicted = 0;
	for (const candidate of candidates.slice(0, over)) {
		try {
			fs.rmSync(candidate.full, {
				recursive: candidate.recursive,
				force: true,
			});
			evicted += 1;
			for (const [root, baseline] of cachedBaselines) {
				if (
					baseline.path === candidate.full ||
					baseline.mergedDir === candidate.full
				) {
					cachedBaselines.delete(root);
				}
			}
		} catch {
			// Racing another session; leave its artifact alone.
		}
	}
	if (evicted > 0) {
		recordDegradationOnce({
			kind: "sgconfig-baseline-cap-evict",
			subject: dir,
			reason: `evicted ${evicted} oldest baseline entries over the ${SG_BASELINE_RETAINED_ENTRIES}-entry cap`,
		});
	}
}

function cleanupStaleBaselines(dir: string, keep: Set<string>): void {
	try {
		const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
		for (const name of fs.readdirSync(dir)) {
			const isConfig = /^baseline(?:-\d+(?:-[a-f0-9]+)?)?\.sgconfig\.yml$/.test(
				name,
			);
			const isMergedDir = /^baseline-\d+(?:-[a-f0-9]+)?\.rules$/.test(name);
			if (!isConfig && !isMergedDir) continue;
			const full = path.join(dir, name);
			if (keep.has(full)) continue;
			try {
				const stat = fs.statSync(full);
				if (stat.mtimeMs < cutoff) {
					fs.rmSync(full, { recursive: stat.isDirectory(), force: true });
				}
			} catch {
				// Racing another session; leave its artifact alone.
			}
		}
	} catch {
		// Missing/unreadable temp directory; nothing to clean.
	}
}

/** Test-only: reset memoized generated configs and mutable snapshots. */
export function _resetBaselineSgconfigForTests(): void {
	cachedBaselines.clear();
	bundledSnapshots.clear();
	// The baseline cache is keyed on a fingerprint this module no longer
	// recomputes per call, so a test that clears one must clear the other or
	// the next resolve in the same cycle reuses a stale corpus identity.
	_resetRuleCorpusCycleFingerprintsForTests();
}
