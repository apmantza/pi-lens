/** Rust server definition and Cargo workspace root (#277 step 1). */

import { readBoundedFileAsync } from "../../bounded-file-read.js";
import {
	hasCargoWorkspaceTable,
	readCargoWorkspaceExclude,
	readCargoWorkspaceMembers,
} from "../../cargo-manifest.js";
import { recordDegradationOnce } from "../../degradation-ledger.js";
import { KIND_EXTENSIONS } from "../../file-kinds.js";
import {
	CARGO_WORKSPACE_MEMBER_DIALECT,
	isAbsoluteFilePath,
	matchesWorkspaceMemberPattern,
	toProjectRelativePath,
	walkUpDirs,
} from "../../path-utils.js";
import { cargoBinCandidates, launchedServer } from "../server-launch.js";
import {
	createRootDetector,
	enforceLspRootCeiling,
	serverRoot,
	sessionHoistCeiling,
	withRootMarkers,
	type RootFunction,
} from "../server-roots.js";
import type { RootMarkerGroups } from "../../tool-cwd.js";
import type { LSPServerInfo } from "../server.js";
import path from "node:path";

/**
 * Given an ancestor Cargo.toml's raw contents that already contains a
 * `[workspace]` table, decide whether it actually claims `childDir` as a
 * member. Cargo's own default is that a bare `[workspace]` with no `members`
 * key claims only the manifest's own package — a nested crate is NOT
 * implicitly swept in just because it sits underneath the workspace root on
 * disk. Without this check any Cargo.toml with a `[workspace]` table would
 * hoist every crate below it, including ones the workspace never declared
 * (#1671) — the same defect shape as an undeclared Maven sibling module.
 *
 * KNOWN LIMITATION (#1671 F7, documented rather than implemented): cargo also
 * treats a crate as an implicit workspace member when the workspace root's
 * OWN `[package]` has a `path = "..."` dependency on it and no explicit
 * `members` key is present at all. That dependency-graph inference is not
 * evaluated here — a workspace relying on it alone (no `members` key) reads
 * as claiming nothing, so its crates stay independently rooted rather than
 * being (correctly, per cargo) swept in. An explicit `members` list — the
 * common case and the one #1671's fixtures exercise — is unaffected.
 */
function cargoWorkspaceDeclaresMember(
	workspaceContent: string,
	parentDir: string,
	childDir: string,
): boolean {
	// Relative (slash-joined) only when the child is strictly below the parent;
	// the parent itself and an outside path come back absolute.
	const relativePath = toProjectRelativePath(childDir, parentDir);
	if (isAbsoluteFilePath(relativePath)) return false;
	// Reuse the shared, `[workspace]`-scoped readers (review round 2, F4)
	// instead of hand-composing `extractTomlTableSection` +
	// `parseTomlStringArray` here — that hand-composition duplicated exactly
	// what `readCargoWorkspaceMembers`/`readCargoWorkspaceExclude` do, the
	// single-source-of-truth violation #2473 was filed to close for the OTHER
	// two Cargo.toml readers. Pattern matching goes through the ONE
	// workspace-member matcher for the same reason (#2591); cargo's dialect —
	// `**` never matches (#1671 F6), wildcards confined to one component, so
	// pattern and path must have the same component count — is
	// `CARGO_WORKSPACE_MEMBER_DIALECT`, not a private compiler here.
	const matches = (pattern: string): boolean =>
		matchesWorkspaceMemberPattern(
			pattern,
			relativePath,
			CARGO_WORKSPACE_MEMBER_DIALECT,
			() =>
				recordDegradationOnce({
					kind: "workspace-glob-cap",
					subject: String(pattern.length),
					reason: "workspace glob matcher exceeded its memo-table cell cap",
				}),
		);
	const excluded = readCargoWorkspaceExclude(workspaceContent);
	if (excluded.some(matches)) return false;
	return readCargoWorkspaceMembers(workspaceContent).some(matches);
}

/** The `cargo-workspace` hoist of the `lsp:rust` row (clients/tool-cwd.ts). */
function RustWorkspaceRoot(markers: RootMarkerGroups): RootFunction {
	const crateRoot = createRootDetector(markers.flat());
	return withRootMarkers(async (file: string): Promise<string | undefined> => {
		const root = await crateRoot(file);
		if (!root) return undefined;

		const sessionCwd = process.cwd();
		// The walk-up for an ancestor Cargo.toml with a [workspace] table stays
		// bounded by the same session ceiling the crate-root lookup above already
		// enforces (enforceLspRootCeiling) — a monorepo hoist must never cross the
		// session boundary just because a workspace manifest happens to sit above
		// it (#1671).
		const stop = sessionHoistCeiling(sessionCwd, file);

		const fsRoot = path.parse(root).root;
		// `root` is the identity the crate-root walk returned, so the climb takes
		// it as is.
		for (const current of walkUpDirs(root, { spelling: true })) {
			if (stop !== undefined && current === stop) break;
			const parent = path.dirname(current);
			if (parent === current || parent === fsRoot) break;
			const parentCargoPath = path.join(parent, "Cargo.toml");
			const parentCargoContent = (await readBoundedFileAsync(parentCargoPath))
				.text;
			if (
				parentCargoContent !== undefined &&
				hasCargoWorkspaceTable(parentCargoContent)
			) {
				// Test membership against the ORIGINAL crate dir (`root`), never the
				// walk cursor (`current`, which may already have climbed through
				// gap directories that have no Cargo.toml of their own) — a
				// `members = ["crates/foo"]` or `["crates/*"]` entry is relative to
				// the workspace root, spanning the whole gap in one hop (#1671 F1).
				if (cargoWorkspaceDeclaresMember(parentCargoContent, parent, root)) {
					return enforceLspRootCeiling(parent, sessionCwd, file);
				}
				// A workspace root exists here but its `members`/`exclude` tables do
				// not claim this crate — stop climbing; the crate stays independently
				// rooted rather than being swept into a workspace it opted out of.
				break;
			}
		}
		return root;
	}, crateRoot.rootMarkers ?? []);
}

export const RustServer: LSPServerInfo = launchedServer({
	orphanProcess: { names: ["rust-analyzer"], images: ["rust-analyzer.exe"] },
	id: "rust",
	idleEviction: "resident",
	role: "language",
	// Measured (#3750): rust-analyzer answers an empty result for a detached file.
	requiresProjectRoot: true,
	name: "rust-analyzer",
	settingsSection: "rust-analyzer",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["rust"],
	// No FileDirRoot fallback (#201): rust-analyzer is a heavy workspace server
	// that is useless without a Cargo manifest. With the fallback, every .rs file
	// written before a Cargo.toml exists resolved to its OWN directory as the
	// root, and since clients dedup by `${serverId}:${root}`, each directory
	// spawned a separate rust-analyzer (one per file/dir during scaffolding).
	// Returning undefined here skips the spawn until a Cargo.toml gives a stable,
	// shared crate root — then all files share one server.
	root: serverRoot("rust", RustWorkspaceRoot),
	// Prefer rustup-installed rust-analyzer; fall back to GitHub-downloaded
	// managed copy. Canonical-bin discovery (#241): include ~/.cargo/bin so a
	// cargo/rustup-managed rust-analyzer resolves before paying for a download
	// even when ~/.cargo/bin isn't on PATH.
	launch: {
		candidates: (_root, refusals) =>
			cargoBinCandidates("rust-analyzer", refusals),
		args: [],
		managedToolId: "rust-analyzer",
		initialization: () => ({
			cargo: { buildScripts: { enable: true } },
			procMacro: { enable: true },
			diagnostics: { enable: true },
		}),
	},
});
