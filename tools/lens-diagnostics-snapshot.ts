/**
 * The project-runner snapshot a `mode=full` report reads.
 */
import { PROJECT_DIAGNOSTICS_CACHE_VERSION } from "../clients/project-diagnostics/cache.js";
import type {
	ProjectDiagnostic,
	ProjectDiagnosticsSnapshot,
} from "../clients/project-diagnostics/types.js";

export function shouldUseCachedProjectDiagnostics(value: unknown): boolean {
	return value === "cached";
}

export function shouldRefreshProjectDiagnostics(value: unknown): boolean {
	return value === "cheap" || value === "all";
}

/** True when full mode should include project-runner state at all (any non-none refreshRunners). */
export function shouldIncludeProjectRunners(value: unknown): boolean {
	return shouldRefreshProjectDiagnostics(value) || value === "cached";
}

/**
 * Merge cache-derived diagnostics from the analyzer extractors (jscpd, madge,
 * gitleaks, knip …) into the scanned project snapshot: append to the existing
 * one (recording the runners), or synthesize a minimal snapshot when there was
 * no in-process scan. Returns the snapshot unchanged when there is nothing extra.
 */
export function foldExtraDiagnosticsIntoSnapshot(
	snapshot: ProjectDiagnosticsSnapshot | undefined,
	extra: ProjectDiagnostic[],
	runners: string[],
	cwd: string,
): ProjectDiagnosticsSnapshot | undefined {
	if (extra.length === 0) return snapshot;
	if (snapshot) {
		const merged = new Set([...snapshot.runners, ...runners]);
		return {
			...snapshot,
			diagnostics: [...snapshot.diagnostics, ...extra],
			runners: [...merged],
		};
	}
	return {
		version: PROJECT_DIAGNOSTICS_CACHE_VERSION,
		cwd,
		tier: "all",
		scannedAt: new Date().toISOString(),
		diagnostics: extra,
		filesScanned: 0,
		runners,
	};
}
