/**
 * Freshness kernel (#1739): ONE comparator and ONE verdict type for every
 * "was this file modified after my reference timestamp?" gate.
 *
 * The same staleness comparison was independently reimplemented in at least
 * six stores (advisory-provenance, blocker-freshness,
 * project-diagnostics/cache [#1711], widget-state ×3, lsp/workspace-
 * diagnostics-cache), and three of those copies carried the identical
 * mtime-tolerance defect fixed separately in #1710/#1711/#1664. This module
 * is the single implementation going forward; the registered-or-fail sweep
 * (`tests/clients/freshness-sweep.test.ts`) fails on new out-of-kernel
 * comparisons so the population cannot silently regrow.
 *
 * The kernel also owns the one stat that feeds it (`statFindingPath`): what a
 * path says on disk, before any store's reference timestamp or policy is
 * applied. #5932 moved it here from `advisory-provenance.ts` so a second store
 * (the inline-blocker record) reads the same three states instead of keeping
 * its own copy.
 *
 * Deliberately NOT here: age-based checks (`Date.now() - mtime > TTL` — that
 * is expiry, not freshness against a reference event) and max-selection
 * comparisons (`mtime > best.mtimeMs`) — neither compares against a scan or
 * record timestamp, which is what this kernel's verdict means.
 */

import * as fs from "node:fs";

/** Shared drift tolerance: raised from 0 to 50ms after measured Windows mtime skew produced 42 false demotions in 50 runs (#1710 evidence). */
export const MTIME_DRIFT_TOLERANCE_MS = 50;

export type FreshnessVerdict =
	| { verdict: "fresh" }
	| {
			verdict: "stale";
			reason: "modified-after-reference";
	  }
	| {
			verdict: "indeterminate";
			reason: "no-mtime-evidence";
	  };

/**
 * Compare an observed mtime against a reference timestamp (the scan, record,
 * or touch instant whose validity depends on the file not having moved).
 *
 * `mtimeMs === undefined` means the caller had no readable mtime (stat
 * failed, file gone). The kernel does NOT choose a policy for that case -
 * callers differ legitimately (a diagnostics cache drops, a drift detector
 * skips) - so it reports `indeterminate` and the caller maps it.
 */
export function freshnessFromMtime(input: {
	mtimeMs: number | undefined;
	referenceMs: number;
	toleranceMs?: number;
}): FreshnessVerdict {
	const tolerance = input.toleranceMs ?? MTIME_DRIFT_TOLERANCE_MS;
	if (input.mtimeMs === undefined) {
		return { verdict: "indeterminate", reason: "no-mtime-evidence" };
	}
	return input.mtimeMs > input.referenceMs + tolerance
		? { verdict: "stale", reason: "modified-after-reference" }
		: { verdict: "fresh" };
}

/**
 * What one `statSync` of a cited path says, with no store's scan timestamp
 * mixed in yet. THIS — not the verdict — is what the per-delivery memo holds.
 *
 * #1892: the verdict depends on which store is asking (its own `scannedAt`,
 * its own `onMissing`); the stat does not. Memoizing the verdict, as the
 * pre-#1892 single-store gate did, is safe only while one store asks per call:
 * share that memo across stores and the first store to ask decides for every
 * later one — a govulncheck `demote` verdict for a deleted path would be
 * re-served to gitleaks, which must `drop` it, and a gitleaks `stale` verdict
 * (its scan is older) would demote a trivy secret its own newer scan covers.
 */
export type FindingPathFacts =
	| { readonly state: "present"; readonly mtimeMs: number }
	| { readonly state: "missing" }
	| { readonly state: "unknown" };

/**
 * The one filesystem touch. Injectable via `probePath` in
 * `advisory-provenance.ts` so its rules stay testable.
 */
export function statFindingPath(resolvedPath: string): FindingPathFacts {
	try {
		return { state: "present", mtimeMs: fs.statSync(resolvedPath).mtimeMs };
	} catch (failure) {
		// none: the failure is the returned state; each caller records what an
		// unknown path means for its own store.
		const code = (failure as NodeJS.ErrnoException).code ?? "unknown";
		// ENOTDIR: an ancestor component is no longer a directory — the cited
		// path cannot exist either, same as ENOENT.
		return code === "ENOENT" || code === "ENOTDIR"
			? { state: "missing" }
			: { state: "unknown" };
	}
}
