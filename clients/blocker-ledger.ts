/**
 * #5999: the BlockerLedger's rules for one inline-blocker record. The state
 * (one record per file, its owner and its write order) lives on
 * `RuntimeCoordinator`, the ledger's owner; the rules every reader of a record
 * shares live here, so the commit gate, the session read, the turn end and the
 * footer cannot each re-derive them.
 *
 * A record has ONE freshness binding: `recordedAtMs`, `recordedSize` and
 * `recordedHash`, the read of the bytes its rows are about. Every judge reads
 * that binding, and a run that reads the file again and still finds it blocked
 * moves it ({@link rearmOnReobservation}). Before this there was a second
 * binding beside it (`reobserved`, #5932) that only one judge read, so the
 * turn-end self-drift sweep demoted a blocker the gate still held, and the
 * delivery cap retired it while it was still in the file (#5998).
 */
import * as fs from "node:fs";
import { hashFileBytes } from "./content-stamp.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import type { Diagnostic } from "./dispatch/types.js";
import { formatDiagnostics } from "./dispatch/utils/format-utils.js";
import { freshnessFromMtime, statFindingPath } from "./freshness.js";
import {
	inlineBlockerLines,
	inlineBlockerSources,
} from "./inline-blocker-fields.js";
import { normalizeMapKey } from "./path-utils.js";
import type { AnalysisAnchor } from "./line-alignment.js";
import type { InlineBlockerRecord } from "./runtime-coordinator.js";

/**
 * The records the commit gate counts, with the text it quotes: every live
 * record except one whose whole blocker set the turn-end disposition policy
 * suppressed (#3248). Read from the store at the moment the gate asks, so no
 * retire, re-arm or deletion has to re-derive a copy of it (#5999: nine call
 * sites did, and a site that forgot left the gate quoting a retired blocker).
 */
export function gateCountedRecords(
	records: readonly InlineBlockerRecord[],
): ReadonlyArray<{ readonly filePath: string; readonly summary: string }> {
	return records.flatMap((entry) =>
		entry.policySuppressed
			? []
			: [{ filePath: entry.filePath, summary: entry.summary.trim() }],
	);
}

/**
 * A record narrowed to the rows that survive a retirement. The derived fields
 * (`summary`, `sources`, `lines`) come from the surviving rows, never from the
 * old record, so a narrowed record cannot keep a source or a line count that
 * only a retired row held. The one rebuild every partial retire and every
 * re-arm uses.
 */
export function narrowedRecord(
	existing: InlineBlockerRecord,
	kept: Diagnostic[],
	/** The project root a row's relative path resolves against (#5714 r1). */
	root: string | undefined,
): InlineBlockerRecord {
	return {
		...existing,
		summary: formatDiagnostics(kept, "blocking", undefined, {
			editedFile: existing.filePath,
			root,
		}).trim(),
		diagnostics: kept,
		sources: inlineBlockerSources(kept),
		lines: inlineBlockerLines(kept, existing.filePath),
	};
}

/**
 * #5932: an inline-blocker record kept because pi-lens cannot tell whether its
 * file changed (a stat error other than a missing path, or no read stamp).
 * Both the snapshot's reconcile and the outside-change judge ask on every
 * read, so the record is once per file per session.
 */
export function recordBlockerFreshnessUnknown(filePath: string): void {
	recordDegradationOnce({
		kind: "inline-blocker-freshness-unknown",
		subject: normalizeMapKey(filePath),
		reason:
			"pi-lens could not read whether the file changed since its verdict, so its recorded blocker stays (#5932)",
	});
}

/**
 * #5932: whether a file whose mtime moved past a read still holds the bytes
 * that read saw: its size, then its hash. A read with no baseline has only the
 * mtime, which says changed. A stat or read that fails is unknown, never
 * changed, and leaves the once-per-file record.
 */
function bytesSince(
	filePath: string,
	read: { size?: number | undefined; sha256?: string | undefined },
): "same" | "changed" | "unknown" {
	if (read.sha256 === undefined || read.size === undefined) return "changed";
	try {
		if (fs.statSync(filePath).size !== read.size) return "changed";
		return hashFileBytes(filePath) === read.sha256 ? "same" : "changed";
	} catch {
		recordBlockerFreshnessUnknown(filePath);
		return "unknown";
	}
}

/**
 * Whether a record's own file changed on disk after the read its binding
 * names: the file's mtime is past `recordedAtMs` (the freshness kernel) and
 * its bytes are not the ones that read saw. `unknown` (a stat error other than
 * a missing path, or a record with no read stamp) is recorded once per file
 * and never reads as changed. A deleted file is the snapshot's reconcile.
 */
export function outsideChangeOf(
	entry: InlineBlockerRecord,
): "fresh" | "changed" | "unknown" {
	const facts = statFindingPath(entry.filePath);
	const freshness =
		entry.recordedAtMs === undefined
			? "indeterminate"
			: freshnessFromMtime({
					mtimeMs: facts.state === "present" ? facts.mtimeMs : undefined,
					referenceMs: entry.recordedAtMs,
				}).verdict;
	if (freshness === "fresh") return "fresh";
	if (freshness === "indeterminate") {
		recordBlockerFreshnessUnknown(entry.filePath);
		return "unknown";
	}
	const bytes = bytesSince(entry.filePath, {
		size: entry.recordedSize,
		sha256: entry.recordedHash,
	});
	return bytes === "changed"
		? "changed"
		: bytes === "same"
			? "fresh"
			: "unknown";
}

/**
 * #5998 (maintainer decision, 2026-12-09: re-observation wins): a run that
 * read the file again and still holds blockers on it re-arms the file's record
 * at what it observed. The rows become the run's (its observation, plus the
 * recorded rows it carried for a runner that gave no answer), and the one
 * binding moves to the bytes it read, so every judge (the commit gate, the
 * session read, the turn-end sweep) agrees the record is about the current
 * file. The owner and the write order stay the record's; the policy verdict
 * (about the old rows), a stale demotion, its delivery count and the
 * outside-change refusal end with the old binding, and the analysis anchor
 * becomes the run's (about the bytes it read), so a later write aligns the
 * rows from those bytes.
 *
 * Returns undefined when nothing moves: no rows, a read with no bounded
 * baseline, the bytes the record already holds, or a read no newer than its
 * binding (the verdict's read, or pi-lens's own write after it).
 */
export function rearmOnReobservation(
	existing: InlineBlockerRecord,
	seen: {
		rows: readonly Diagnostic[];
		readAtMs: number | undefined;
		size: number | undefined;
		sha256: string | undefined;
		anchor: AnalysisAnchor | undefined;
	},
	root: string | undefined,
): InlineBlockerRecord | undefined {
	if (
		seen.rows.length === 0 ||
		seen.readAtMs === undefined ||
		seen.size === undefined ||
		seen.sha256 === undefined ||
		seen.sha256 === existing.recordedHash ||
		// A look read before pi-lens's own write is about bytes the write
		// replaced: order it as `retireUnobservedRunnerBlockers` does (CR1).
		seen.readAtMs <= (existing.rewrittenAtMs ?? existing.recordedAtMs ?? 0)
	)
		return undefined;
	const {
		// The turn end's suppression verdict was about the old rows, as in
		// `recordDeferredInlineBlockers`; the next turn end re-derives it (F1).
		policySuppressed: _policySuppressed,
		staleReason: _staleReason,
		staleDeliveryCount: _staleDeliveryCount,
		rewrittenAtMs: _rewrittenAtMs,
		analysisAnchor: _analysisAnchor,
		outsideChangeRefused: _outsideChangeRefused,
		...kept
	} = existing;
	return {
		...narrowedRecord(kept, [...seen.rows], root),
		stale: false,
		recordedAtMs: seen.readAtMs,
		recordedSize: seen.size,
		recordedHash: seen.sha256,
		...(seen.anchor && { analysisAnchor: seen.anchor }),
	};
}
