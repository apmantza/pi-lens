/**
 * Single source of truth for "scratch/cache tree" exclusion, shared by every
 * runner that hands a DIRECTORY to an external binary and lets that binary do
 * its own tree walk.
 *
 * pi-lens's own in-process walkers (`source-filter.ts`/`source-walker.ts`,
 * `getProjectIgnoreMatcher`) already route every entry through
 * `isExcludedDirName`/`EXCLUDED_DIRS` (`file-utils.ts`) — that's how knip,
 * jscpd, and the tree-sitter project scan skip `.pi/`, `node_modules/`, etc.
 * But a runner that shells out with `cwd`/`--source <dir>` and lets the
 * EXTERNAL tool walk (gitleaks `detect --source`, `trivy fs`, `opengrep scan
 * <dir>`) bypasses that walker entirely — the tool sees the raw tree,
 * including pi-ecosystem scratch/data directories that were never meant to be
 * scan targets (#1562: `.pi/greedysearch-sources/` — a gitignored web-research
 * cache — served a `YOUR_API_KEY` doc-example placeholder to the agent as a
 * "leaked secret").
 *
 * This module derives each such runner's native exclude syntax from the SAME
 * `EXCLUDED_DIRS` list `file-utils.ts` already uses for the in-process walk,
 * rather than hand-maintaining a parallel per-tool list (the single-source-of-
 * truth rule that #883 encodes — a hand-copied list is a defect in itself:
 * `dead-code-client.ts`'s `VULTURE_EXCLUDES` had drifted from `EXCLUDED_DIRS`
 * before this fix, e.g. missing `.pi`/`.claude`/`.next`).
 *
 * Deliberately NOT `.gitignore`-based: a secrets scanner (gitleaks, trivy's
 * `secret` scanner) must still see an untracked `.env` with a real credential
 * — `.env` is commonly gitignored, so blanket "respect .gitignore" would hide
 * exactly the file classes these scanners exist to catch (#1562 design note).
 * `EXCLUDED_DIRS` is a narrower, deliberate list of scratch/cache/vendor
 * directory NAMES (`.pi`, `.claude`, `node_modules`, `dist`, …), not a
 * gitignore pattern set.
 *
 * TWO exclusion tiers, not one (#1562 review-round F1) — `EXCLUDED_DIRS`
 * itself conflates two different questions:
 *   - "don't bother INDEXING/LINTING/DEDUPING this" (the walker-parity
 *     exports below, `getScratchTreeGlobPatterns`/`getScratchTreeDirNames`/
 *     `getScratchTreeFnmatchPatterns`) — correctly broad: build output
 *     (`dist`, `build`, `out`, `target`, `coverage`), vendored source
 *     (`vendor`, `third_party`, `vendors`), and editor config (`.vscode`)
 *     are all noise for knip/jscpd/vulture.
 *   - "don't bother looking for SECRETS here" — a much narrower question.
 *     The first cut of this fix reused the walker-parity list for gitleaks's
 *     secrets-lane exclusion too, and a review probe caught it silently
 *     dropping real AWS-shaped secrets seeded in `dist/`, `vendor/`,
 *     `.vscode/`, `build/`, `out/`, `target/`, `third_party/`,
 *     `third-party/`, `coverage/` (0/9 kept, unlogged) — a bundler can bake
 *     a real key into `dist/`, `.vscode/launch.json` commonly carries a
 *     committed debug token, and a vendored tree can carry an upstream
 *     leak. `SECRETS_LANE_SCRATCH_DIR_NAMES`/`getSecretsLaneAllowlistPaths`/
 *     `isUnderSecretsLaneScratchTree` are the narrow tier gitleaks (or any
 *     future gitleaks-shaped secret scanner) must use instead — pi-ecosystem/
 *     agent data dirs, `node_modules`, `.git`, and generic build/package-
 *     manager CACHES only; every real-leak-surface directory above stays
 *     fully in scope.
 */

import * as path from "node:path";
import { EXCLUDED_DIRS, getExcludedDirGlobs } from "./file-utils.js";
import {
	realpathOrResolve,
	relativeInside,
	resolveUnfolded,
} from "./path-utils.js";
import { listNestedLinkedWorktreeRoots } from "./review-graph/git-identity.js";
import { escapeRegExp } from "./string-utils.js";

/**
 * The linked worktrees nested under `cwd`, whatever they are called (#4132),
 * as paths relative to `cwd`. The scanners above walk `cwd` themselves and see
 * a worktree as project files; a name list cannot know where one was put. The
 * discovery returns real paths, so the offset is taken from the real `cwd` and
 * the caller joins it back onto its own spelling of `cwd`.
 */
export function nestedWorktreeOffsets(cwd: string): string[] {
	const base = realpathOrResolve(cwd);
	return listNestedLinkedWorktreeRoots(cwd).map((root) =>
		path.relative(base, root),
	);
}

/** Directory-name entries only — drops glob entries (e.g. `*.dSYM`) that a
 * bare directory-name/regex exclude can't express. */
function literalExcludedDirNames(): string[] {
	return EXCLUDED_DIRS.filter(
		(name) => !name.includes("*") && !name.includes("?"),
	);
}

/**
 * `**\/name/**` glob patterns for tools that take doublestar globs
 * (trivy `--skip-dirs`, opengrep/semgrep `--exclude`). Reuses
 * `file-utils.ts`'s own glob derivation so both walkers and shell-out runners
 * stay byte-for-byte in sync.
 */
export function getScratchTreeGlobPatterns(): string[] {
	return getExcludedDirGlobs();
}

/** Bare directory names, for tools (opengrep/semgrep `--exclude`) that treat a
 * slash-free pattern as "this directory name, anywhere in the tree". */
export function getScratchTreeDirNames(): string[] {
	return literalExcludedDirNames();
}

/**
 * A path made literal for an fnmatch pattern: `*`, `?` and `[` are wrapped in a
 * bracket class. Vulture's `--exclude` list is comma-split, so a comma cannot be
 * escaped; callers that cannot drop the entry swap it for `?`.
 */
export function escapeFnmatchLiteral(text: string): string {
	return text.replace(/[*?[]/g, (ch) => `[${ch}]`);
}

/**
 * Fnmatch-style patterns for vulture's `--exclude` (`dead-code-client.ts`),
 * anchored at `root`. Vulture matches every pattern against the module's
 * RESOLVED absolute path, so a bare `*\/<name>/*` also matches a scratch-named
 * directory ABOVE the project and silently excludes every file (#5500: a
 * project under `.claude/worktrees/<lane>` got an empty, exit-0 report). The
 * prefix is the real root, glob characters literal and a comma (which cannot be
 * escaped in the comma-split list) matching any one character; each name is
 * given as a direct child and as a deeper descendant of the root.
 * `extraDirNames` are tool-specific names beyond the shared list.
 */
export function getScratchTreeFnmatchPatterns(
	root: string,
	extraDirNames: readonly string[] = [],
): string[] {
	const prefix = escapeFnmatchLiteral(realpathOrResolve(root))
		.replace(/,/g, "?")
		.replace(/[/\\]+$/, ""); // NOSONAR S8786: a project root path, at most PATH_MAX (4096 on Linux, 32767 on Windows); quadratic on a long slash run (#6253)
	return [...literalExcludedDirNames(), ...extraDirNames].flatMap((name) => [
		`${prefix}/${name}/*`,
		`${prefix}/*/${name}/*`,
	]);
}

// --- Secrets-lane tier (#1562 review-round F1) ---
//
// Deliberately curated, NOT `EXCLUDED_DIRS`-derived: every name here must be
// individually justified as "never intentionally holds a first-party
// credential", not merely "not worth linting". See the module doc above for
// the walker-parity-vs-secrets-lane distinction and the 9-path probe that
// caught the original (too-broad) version of this fix.
export const SECRETS_LANE_SCRATCH_DIR_NAMES: readonly string[] = [
	// pi-ecosystem / coding-agent data + cache directories.
	".pi",
	// The same agent's rebranded config dir (#3112) — pi's config-dir name is
	// `pkg.piConfig?.configDir || ".pi"`, so `.omp/agent/sessions` is the very
	// history `.pi/agent/sessions` holds. Without it the secrets lane READS a
	// project-local session history and can report a key a user pasted into a
	// transcript as a blocking first-party leak.
	".omp",
	".pi-lens",
	".claude",
	".codex",
	".agents",
	".worktrees",
	".rescue",
	".gstack",
	".superpowers",
	".guardrails",
	".playwright-cli",
	".playwright-mcp",
	// git's own internal object storage — binary/compressed, not readable
	// source; a byte-regex scan of it produces garbage, not real findings.
	".git",
	// Vendored/installed npm packages — third-party noise, not a first-party
	// leak surface (unlike `vendor`/`third_party`, which are vendored SOURCE
	// a project can carry an upstream leak in and stays in scope).
	"node_modules",
	// Generic build/package-manager CACHES — regenerated from source on every
	// build/install, never a place a human commits a credential on purpose.
	// Deliberately excludes build OUTPUT (`dist`/`build`/`out`/`target`/
	// `coverage`) — a bundler/compiler CAN bake a real secret into output.
	".turbo",
	".cache",
	".parcel-cache",
	".svelte-kit",
	".nuxt",
	".yarn",
	".pnpm-store",
	".gradle",
	".next",
	".ruff_cache",
	".tox",
	".pytest_cache",
	"venv",
	".venv",
	"__pycache__",
];

/** The secrets tier as `**\/name/**` globs, for trivy's `--skip-dirs`. */
export function getSecretsLaneSkipGlobs(): string[] {
	return SECRETS_LANE_SCRATCH_DIR_NAMES.map((name) => `**/${name}/**`);
}

/**
 * The regex source that matches `root` itself, either separator, no anchor and
 * no tail. gitleaks's `File` keeps the spelling of `--source` joined with the
 * OS-native separator, so an anchor on `root` is an anchor on the project and
 * on nothing above it.
 */
export function rootPathRegexSource(root: string): string {
	const segments = path.resolve(root).split(/[/\\]/);
	while (segments.length > 1 && segments[segments.length - 1] === "") {
		segments.pop();
	}
	return segments.map(escapeRegExp).join("[/\\\\]");
}

/**
 * Regex patterns for gitleaks's `[allowlist] paths` config array, scoped to
 * the narrow secrets-lane tier above (NOT the walker-parity list — see the
 * module doc). Matched against the finding's `File`, which gitleaks reports as
 * `--source` joined with the relative path, so each pattern is anchored at
 * `root` and only a scratch directory INSIDE the project matches (#5500: the
 * unanchored `(?:^|[/\\])name` form matched a `.claude/worktrees/<lane>`
 * ancestor and dropped every finding before the TS backstop saw one).
 *
 * #1562 review-round F4: gitleaks's `File` field preserves the OS-native
 * separator from Go's directory walk — on Windows that's `\`, not `/` — so
 * both separators are accepted in the anchor and in the tail.
 */
export function getSecretsLaneAllowlistPaths(root: string): string[] {
	const anchor = rootPathRegexSource(root);
	return SECRETS_LANE_SCRATCH_DIR_NAMES.map((name) => {
		const escaped = escapeRegExp(name);
		return `^${anchor}[/\\\\](?:.*[/\\\\])?${escaped}(?:[/\\\\].*)?$`;
	});
}

/**
 * True when any path segment of `file` BELOW `root` is a secrets-lane scratch
 * dir name. `file` is absolute or relative to `root`; a path outside `root` is
 * not under it, so a scratch-named directory above the project never counts
 * (#5500). Used for the TS-side post-filter that backstops the generated
 * gitleaks config — belt-and-suspenders because we can't exercise gitleaks's
 * own TOML-regex engine in unit tests, only assert the config we hand it.
 */
export function isUnderSecretsLaneScratchTree(
	file: string,
	root: string,
): boolean {
	const absolute = path.resolve(root, file);
	// The lexical answer first (a link inside the project stays inside it), the
	// real identities second: gitleaks reports the real spelling of a root that
	// the caller spelled through a symlink.
	const rel =
		relativeInside(root, absolute) ??
		relativeInside(
			realpathOrResolve(root),
			realpathOrResolve(resolveUnfolded(file, root)),
		);
	if (rel === undefined) return false;
	const names = new Set(
		SECRETS_LANE_SCRATCH_DIR_NAMES.map((n) => n.toLowerCase()),
	);
	return rel
		.split("/")
		.filter(Boolean)
		.some((segment) => names.has(segment.toLowerCase()));
}
