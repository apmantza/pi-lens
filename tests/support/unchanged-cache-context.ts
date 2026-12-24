/**
 * The diagnostics cache as a call sees it while nothing in the project changed:
 * one stamp for every context (#6547). The stamp's own cases are in
 * `project-disk-stamp-6547.test.ts`.
 */
import { createWorkspaceDiagnosticsCacheContext } from "../../clients/lsp/workspace-diagnostics-cache.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import type { ProjectDiskStamp } from "../../clients/project-disk-stamp.js";

export const unchangedStamp = (cwd: string): ProjectDiskStamp => ({
	root: normalizeMapKey(cwd),
	digest: "unchanged",
});

export const unchangedCacheContext = (cwd: string) =>
	createWorkspaceDiagnosticsCacheContext(cwd, unchangedStamp(cwd));
