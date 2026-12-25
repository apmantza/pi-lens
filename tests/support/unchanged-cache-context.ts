/**
 * The diagnostics cache as a call sees it while nothing in the project changed:
 * one stamp for every context (#6547). The stamp's own cases are in
 * `project-disk-stamp-6547.test.ts`.
 */
import fs from "node:fs";
import { createWorkspaceDiagnosticsCacheContext } from "../../clients/lsp/workspace-diagnostics-cache.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import type { ProjectDiskStamp } from "../../clients/project-disk-stamp.js";

/** Vouches for every folder that is there now, whatever its name. */
export const unchangedStamp = (cwd: string): ProjectDiskStamp => {
	const root = normalizeMapKey(cwd);
	const folders = new Set([root]);
	for (const folder of folders)
		for (const entry of fs.readdirSync(folder, { withFileTypes: true }))
			if (entry.isDirectory()) folders.add(`${folder}/${entry.name}`);
	return { root, digest: "unchanged", folders };
};

export const unchangedCacheContext = (cwd: string) =>
	createWorkspaceDiagnosticsCacheContext(cwd, unchangedStamp(cwd));
