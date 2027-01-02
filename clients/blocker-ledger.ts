/**
 * #5999: the BlockerLedger, the in-session blocker store. The records (one
 * per file, its owner and its write order) live in the {@link BlockerLedger}
 * class, which `RuntimeCoordinator` owns as `runtime.blockers`; the rules every
 * reader of a record shares are the functions above it, so the commit gate,
 * the session read, the turn end and the footer cannot each re-derive them.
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
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getFileStateHash, hashFileBytes } from "./content-stamp.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import type { BlockerHolder, Diagnostic } from "./dispatch/types.js";
import {
	findingClassKey,
	mayRestate,
	reportsSameProblem,
} from "./dispatch/rule-id-normalize.js";
import {
	ANY_POSITION,
	foldedFindingIdentity,
	retainRecordedFindings,
} from "./finding-identity.js";
import { ageNow } from "./dispatch/pre-edit-seed.js";
import { heldByOwnRulesOnly, tooLargeForOwnRules } from "./own-rules-limit.js";
import { sessionFacts } from "./dispatch/session-facts.js";
import { formatDiagnostics } from "./dispatch/utils/format-utils.js";
import { freshnessFromMtime, statFindingPath } from "./freshness.js";
import {
	inlineBlockerLines,
	inlineBlockerSourceOf,
	inlineBlockerSources,
	isCrossFileBlocker,
	restatementClause,
} from "./inline-blocker-fields.js";
import { PathKeyedMap } from "./path-keyed-map.js";
import { normalizeMapKey, pathsEqual } from "./path-utils.js";
import { type AnalysisAnchor, owedByContentOnly } from "./line-alignment.js";
import { WriteOrderingGuard, writeOrderToken } from "./write-ordering-guard.js";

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
	return records.flatMap((entry) => {
		if (entry.policySuppressed) return [];
		// #6603: the tool that holds a blocker goes under the heading, so the
		// gate's cut keeps it. #4483: why nobody knows its age is below the rows.
		const [heading = "", ...rows] = entry.summary.trim().split("\n");
		const holders = new Set(
			entry.diagnostics?.flatMap((d) => {
				const clause = restatementClause(d);
				return clause === undefined ? [] : [`  ${clause}`];
			}),
		);
		return [
			{
				filePath: entry.filePath,
				summary: [heading, ...holders, ...rows].join("\n"),
			},
		];
	});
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

/** Who speaks: a collect-later runner's run, or one language server's answer. */
export type RowSource =
	| { runnerId: string; serverId?: undefined }
	| { serverId: string; runnerId?: undefined };

/**
 * #6417: whether a row is this source's to retire. A server's row names it in
 * `serverId`, under `runnerId: "lsp"` from an edit and under its own id from a
 * late answer. A server may be named after a runner (`eslint`), so a run never
 * owns the row of a server with its name, nor an answer the runner's.
 */
export function ownsRow(source: RowSource, row: BlockerHolder): boolean {
	return source.serverId !== undefined
		? row.serverId === source.serverId &&
				(row.runnerId === "lsp" || row.runnerId === source.serverId)
		: row.runnerId === source.runnerId && row.serverId !== source.runnerId;
}

/** Is `by`, the tool of `d` or a holder of it, this source? `lsp` with no
 *  server is a wait for every server that could state the problem. */
export function speaksFor(
	source: RowSource,
	by: BlockerHolder,
	d: Diagnostic,
): boolean {
	return (
		ownsRow(source, by) ||
		(source.serverId !== undefined &&
			by.serverId === undefined &&
			by.runnerId === "lsp" &&
			mayRestate(d, source.serverId))
	);
}

/** `d` without the "not checked" mark. */
function checked(d: Diagnostic): Diagnostic {
	const { unconfirmedBy: _by, recheckRunning: _run, ...row } = d;
	return row;
}

/** The one id a source goes by: its server, else its runner. */
const sourceIdOf = (by: BlockerHolder) => by.serverId ?? by.runnerId;

/** Is it `d`'s own tool that `unconfirmedBy` names? */
const ownUnconfirmed = (d: Diagnostic) =>
	d.unconfirmedBy !== undefined && d.unconfirmedBy === sourceIdOf(d);

/** One answer about the recorded bytes, as a held blocker reads it. */
export interface HeldAnswer {
	/** Every row of it, blocking or not, withheld ones included. */
	reported: readonly Diagnostic[];
	/** Did this holder give a verdict in it, or stop owing one? */
	answered: (holder: BlockerHolder, d: Diagnostic) => boolean;
}

/**
 * #6603: what one answer makes of a blocker other tools hold, its own tool
 * being silent: the row, the row with other holders, or `undefined`, released.
 * The one place that decides it. A holder's newest answer counts: a copy of the
 * problem holds, silence lets go. The row also leaves when a row that stands in
 * the record after this answer (`standing`) is that copy.
 */
export function decideHeld(
	d: Diagnostic,
	{ reported, answered }: HeldAnswer,
	standing: readonly Diagnostic[],
	root: string | undefined,
): Diagnostic | undefined {
	if (d.heldBy === undefined) return d;
	const file = root === undefined ? d.filePath : path.resolve(root, d.filePath);
	const states = (other: Diagnostic) =>
		reportsSameProblem(d, { ...other, filePath: d.filePath }) &&
		!isCrossFileBlocker(other, file, root);
	const copies = reported.filter(states);
	if (copies.length > 0 && standing.some(states)) return undefined;
	const due = d.heldBy.filter((h) => !answered(h, d));
	const repeats = copies.map(({ runnerId, serverId }) =>
		serverId === undefined ? { runnerId } : { runnerId: "lsp", serverId },
	);
	// One entry per source; a copy outranks what the source still owes.
	const bySource = new Map(
		[...due, ...repeats].map((h) => [sourceIdOf(h), h] as const),
	);
	const heldBy: BlockerHolder[] = [...bySource.values()];
	const { heldBy: _held, ...own } = d;
	if (heldBy.length === 0) return ownUnconfirmed(d) ? own : undefined;
	const markStands =
		ownUnconfirmed(d) || due.some((h) => sourceIdOf(h) === d.unconfirmedBy);
	const next = {
		...(markStands ? own : checked(own)),
		heldBy,
	};
	return isDeepStrictEqual(next, d) ? d : next;
}

/**
 * #6560: who can say whether a recorded row still stands after an import
 * changed: a language server, for the row it raised, or the runner to run
 * again. The record does not hold which rule reads imports, so every runner's
 * row counts. An auxiliary server's row (opengrep, ast-grep; its tool is not
 * `lsp`) reads its own file only, and a row with no runner has nobody to ask.
 */
export function importReaderOf(
	row: Diagnostic,
):
	| { serverId: string; runnerId?: undefined }
	| { runnerId: string; serverId?: undefined }
	| undefined {
	if (inlineBlockerSourceOf(row) === "lsp")
		return { serverId: row.serverId ?? "lsp" };
	return row.runnerId === undefined ||
		row.runnerId === "lsp" ||
		!ownsRow({ runnerId: row.runnerId }, row)
		? undefined
		: { runnerId: row.runnerId };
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
	if (read.sha256 === undefined) return "changed";
	try {
		// A record taken from the stored one has the hash alone (#6746).
		if (read.size !== undefined && fs.statSync(filePath).size !== read.size)
			return "changed";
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
	// A record taken from the stored one has no read stamp: its hash decides.
	const freshness =
		entry.recordedAtMs === undefined
			? entry.recordedHash === undefined || facts.state !== "present"
				? "indeterminate"
				: "stale"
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
		goneImport: _goneImport,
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

/**
 * A cached blocking finding re-served at turn end until it is resolved (#1561).
 *
 * #1631 adds a freshness baseline (`recordedAtMs`) and a `stale` flag. A blocker is
 * a verdict about the file AND everything it imports; when a dependency drifts on
 * disk after the verdict, the turn-boundary freshness sweep
 * (`clients/blocker-freshness.ts`) sets `stale` so the entry is demoted to a
 * `[stale — re-run to confirm]` advisory instead of being re-asserted at full
 * authority (#1419 demote-not-drop precedent).
 */
export interface InlineBlockerRecord {
	filePath: string;
	summary: string;
	/**
	 * #1561: the `nextWriteIndex()` token of the dispatch that produced this
	 * verdict. Without it the record carries no evidence of WHICH state it
	 * was a verdict about, so a later confirmed-clean result cannot be
	 * ordered against it and #1198's invariants 1-2 (a slow old clean must
	 * not erase a newer blocker) are unenforceable.
	 */
	writeIndex?: number;
	/**
	 * #3540: `writeIndex` with the turn it was drawn in (`writeOrderToken`).
	 * `writeIndex` restarts at every `beginTurn`, so a retire orders on this.
	 */
	writeOrder?: number;
	/**
	 * #1561 F1: the `tool` ids of the blocking diagnostics behind this
	 * summary. Inline blockers are NOT an LSP-only concept — `dispatcher.ts`
	 * builds them from `semantic === "blocking"` across EVERY runner, so an
	 * eslint, biome-check, actionlint, or ast-grep security-rule finding
	 * (`cors-wildcard`, `no-commented-credentials`) lands here too. A retire
	 * driven by a language-server verdict must therefore prove it covers the
	 * sources that actually raised the blocker; without this field the record
	 * carries no way to tell an `lsp`-origin blocker from a security-rule one,
	 * and an LSP-only clean silently retires both.
	 */
	sources?: readonly string[];
	/**
	 * #1631: wall-clock ms baseline for the turn-boundary freshness sweep, which
	 * compares the file's and its forward imports' on-disk mtime against it.
	 * #3503: the moment the analysed bytes were read, not the moment the verdict
	 * was recorded; a write during the dispatch is newer than the verdict.
	 * Unstamped (legacy) records are left untouched by the sweep.
	 */
	recordedAtMs?: number;
	/**
	 * #1631: set by the freshness sweep when the file or a forward import
	 * drifted after the verdict. A stale entry is demoted out of the
	 * authoritative blocker channel at turn end.
	 */
	stale?: boolean;
	/**
	 * #1641: which gate demoted this entry, so a sibling gate re-deriving its
	 * OWN verdict never heals a demotion it didn't make — the same discipline
	 * `WidgetDiagnostic.staleReason` already uses on the widget/lens surfaces.
	 * `"dependency-drift"` (#1631/`blocker-freshness.ts`) is a one-way latch
	 * for this session (cleared only by a fresh dispatch or confirmed-clean
	 * retire); `"past-eof"` (#1641/`blocker-past-eof.ts`) RE-ARMS every turn
	 * end, since a transient shrink-then-restore of the file must un-demote it.
	 * `"self-drift"` (#2982) also RE-ARMS, for the same reason in a different
	 * axis: the record's own bytes changed after the verdict, and bytes that
	 * change back must un-demote it. Re-arming does not cover an agent rewrite
	 * that never returns to the recorded bytes, so since #4990 this axis has
	 * its own delivery cap, `SELF_DRIFT_MAX_DELIVERIES` (`runtime-turn.ts`),
	 * separate from the #1950 dependency-drift cap. It retires the record
	 * with a ledger reason that says a re-run can still confirm it, and a
	 * heal resets the count (`staleDeliveryCount`).
	 */
	staleReason?: "dependency-drift" | "past-eof" | "self-drift";
	/**
	 * #3248: the last turn-end disposition-policy verdict for this record —
	 * `true` when EVERY blocker it carries was suppressed. Set only by
	 * `applyInlineBlockerPolicyVerdicts`, and by `recordInlineBlockers` for a
	 * record whose every row is a carried warning that policy suppressed (G2,
	 * PR #5909 verify); read only by the two commit-gate
	 * derivations (`updateGitGuardStatus`'s latch and `syncGitGuardRecord`'s
	 * persisted record), so the gate agrees with the banner the agent was
	 * shown instead of blocking a commit on findings pi-lens no longer prints.
	 * Never persisted: `TurnEndFindingsCache` is unchanged, and a session that
	 * never ran the policy sees `undefined`, which counts as blocking.
	 */
	policySuppressed?: boolean;
	/**
	 * #2982: the file's size in bytes when the verdict was recorded, the cheap
	 * first tier of the content confirmation the self-drift axis applies
	 * before demoting. mtime moving is not evidence that content changed — a
	 * `touch`, a `git checkout` restoring identical bytes, or a no-op
	 * formatter pass all move it — and #2449 round 2 F7 already settled that
	 * question for `observed-mutation.ts`: "mtime-only drift has to be
	 * confirmed against content before anything is replayed". Absent (an
	 * unreadable file at record time) means the tier cannot decide, and the
	 * sweep then leaves the record authoritative.
	 */
	recordedSize?: number;
	/**
	 * #2982 review round 2: the sha256 of the file's bytes when the verdict was
	 * recorded, the tier that decides what `recordedSize` cannot. A same-length
	 * edit (a renamed identifier of equal length, a flipped comparison, a changed
	 * digit) is the common shape, not an exotic one, so a size-only tier leaves a
	 * genuinely changed record authoritative. Captured off the synchronous
	 * dispatch path by the pipeline result; absent when that result could not
	 * provide a bounded baseline, which the sweep reads as `unverifiable`.
	 */
	recordedHash?: string;
	/**
	 * #5999 D1: what the commit gate last refused for once: the hash of the
	 * bytes an outside change left, or the gone path (the file's own, or its
	 * import's). Nothing has read the file since
	 * (`retireInlineBlockersChangedOnDisk`). The next gate that finds the same
	 * retires the record, and another change is refused for again (#5968). A
	 * re-arm, a new verdict or the recorded bytes coming back drops it.
	 */
	outsideChangeRefused?: string | undefined;
	/**
	 * #5968: another session's, taken from the stored record for one judgement
	 * of the commit gate ({@link BlockerLedger.setStoredAside}).
	 */
	stored?: true | undefined;
	/**
	 * #6541: the absolute path of the deleted file this record's file imports
	 * ({@link BlockerLedger.markImportGone}). While that path is missing, the
	 * commit gate names it once and asks for a re-check, then no longer counts
	 * the record. A re-arm or a new verdict drops it.
	 */
	goneImport?: string | undefined;
	/**
	 * #6541: the file was renamed after its verdict
	 * ({@link BlockerLedger.carryMovedBlockers}), and nothing has settled it at
	 * its new path since. A run over the same bytes clears it only when the
	 * runners that raised it answered: a language server that said nothing
	 * about a moved file has not found it clean.
	 */
	moved?: true;
	/**
	 * #6746: this record's own file is missing, and what is known of that. A
	 * missing file never ends the record; this only decides what the commit gate
	 * says. Absent on a missing file: nobody asked yet. The first read that finds
	 * the file back clears it, with the refusal spent on the absence.
	 */
	fileGone?: FileGone | undefined;
	/**
	 * #5998: when pi-lens's own write last moved `recordedHash`
	 * (`followOwnWrite`). A run marked before it read the bytes that write
	 * replaced, so it retires none of this record's rows. `recordedAtMs` stays
	 * the verdict's: the import axis orders the dependencies against it.
	 */
	rewrittenAtMs?: number;
	/**
	 * #6560: when an import change last sent this record's runners to check the
	 * unchanged file again (`markImportsChanged`). The next import change is
	 * measured from here, so one change costs one run, and a run marked before
	 * it read the older import, so it retires none of the rows.
	 */
	importsCheckedAtMs?: number;
	/**
	 * #1641: the 1-based cited lines of the diagnostics behind `summary`,
	 * captured at write time (`dispatchResult.blockers[].line` in
	 * `pipeline.ts`) rather than re-parsed from the rendered text — see
	 * `PipelineResult.inlineBlockerLines`'s doc comment for why. Empty/absent
	 * when no blocker in this record cited a line.
	 */
	lines?: readonly number[];
	/**
	 * #3246: the blocking diagnostics `summary` was rendered from, captured at
	 * write time from the same `dispatchResult.blockers` array
	 * (`PipelineResult.inlineBlockerDiagnostics`). The turn-end replay needs a
	 * diagnostic IDENTITY — tool, rule, message, line — to derive a disposition
	 * anchor from; with only the rendered string, a `lens_diagnostic_mark` made
	 * after this record was written could never reach it, and the marked
	 * blocker re-surfaced every turn while every other findings surface had
	 * already dropped it. Read by `clients/inline-blocker-dispositions.ts`;
	 * absent on a legacy/hand-authored record, which is re-served verbatim
	 * (fail-open) with one bounded degradation row.
	 */
	diagnostics?: readonly Diagnostic[];
	/**
	 * #1950: how many turn ends have re-served this record while `stale`.
	 * Only incremented for the `"dependency-drift"` and `"self-drift"` reasons
	 * — `"past-eof"` retires after its own single delivery (#1944) and never
	 * needs a count. Caps a recoverable-but-unconfirmed demotion at its axis's
	 * cap, `DEPENDENCY_DRIFT_MAX_DELIVERIES` or `SELF_DRIFT_MAX_DELIVERIES`
	 * (`clients/blocker-freshness.ts`), instead of re-serving it for the rest
	 * of the session. The count belongs to one demotion episode: healing a
	 * self-drift demotion drops it (#4990).
	 */
	staleDeliveryCount?: number;
	/**
	 * #6623: the files the turn that last counted had written. A turn end that
	 * stays silent, as the transcript shows the note, counts only for others.
	 */
	staleCountedFiles?: string;
	/**
	 * #4484 round 4: what the verdict behind this record analysed (line
	 * hashes, owed lines), set by `setAnalysisAnchor` right after the record
	 * verb. It lives exactly as long as the record. At most 4 bytes per line
	 * up to `MAX_ALIGNMENT_LINES` (400 KB), plus `MAX_OWED_RANGES` ranges per
	 * owing runner. Absent on a record a collect-later settle started: the
	 * next write then has no alignment and matches on identity alone.
	 */
	analysisAnchor?: AnalysisAnchor;
	/**
	 * #4921: the turn session whose write recorded this verdict, named only
	 * when it is not this coordinator's session (a concurrent in-process
	 * secondary, #473); an unnamed record is the coordinator's
	 * (`turnSession`'s own default). Turn-end readers admit only their own
	 * session's records (`getInlineBlockersSnapshot({ sessionId })`); the
	 * commit gate reads every record. The latest verdict on a file replaces
	 * the record and its owner.
	 */
	session?: string;
}

/**
 * #6746: a blocked file left the disk and no file is known to hold its bytes.
 * `unasked`: the gate refused before anyone answered. `deleted`: nothing it
 * could have become is left, so it holds no commit. `unknown`: git could not
 * answer. Else the new files nothing has checked, one of which may be the file
 * moved and edited.
 */
export type FileGone =
	| "unasked"
	| "deleted"
	| "unknown"
	| { unchecked: readonly string[] };

/** A record an outside change let go, and the bytes its verdict was about. */
interface RetiredBlocker {
	filePath: string;
	owner: string | undefined;
	recordedHash: string | undefined;
}

/** One record the commit gate refuses for once, and why. */
export interface RefusedBlocker {
	filePath: string;
	/** The deleted file it imports, when that is why. */
	goneImport?: string | undefined;
	/** Its own file is missing, when that is why. */
	fileGone?: FileGone | undefined;
	/** #5968: a session other than the committing one recorded it. */
	otherSession: boolean;
}

/**
 * #3218 criterion 2: the render cap for the turn-end "Resolved this turn"
 * lines. One line per retired FILE (never per finding); a session that
 * retires more than this in one turn says "… and N more".
 */
const MAX_RESOLVED_BLOCKER_FILES = 10;

/**
 * #4484 round 5: files with no blocker record whose whole analysis anchor is
 * kept (`_owedAnchors`), at most 400 KB each. Past it the oldest file's owed
 * lines are matched by content, a superset that fails closed.
 */
export const MAX_OWED_ANCHORS = 16;

/**
 * #3218 criterion 2: one file whose inline blocker a fresh clean verdict
 * retired during the turn, as recorded by the retire seam itself. The seam
 * knows the retired record (for `blockerCount`) and the retiring write (for
 * `writeIndex`); the turn-end composer only formats these rows, it never
 * re-derives which files were resolved from counts.
 */
export interface ResolvedBlockerFile {
	/** The path as the blocker was recorded, for the composer to display. */
	filePath: string;
	/** How many blocking diagnostics the retired record carried. */
	blockerCount: number;
	/**
	 * The retiring write's index, from `clearInlineBlockers`'s own order.
	 * `undefined` when no write retired it: a confirmed-clean check takes a
	 * write slot but performs no write, and a legacy caller may supply no order.
	 * Never the RECORDING write's index, which would name the write that created
	 * the blocker as the one that cleared it.
	 */
	writeIndex: number | undefined;
	/** Retired by `retireInlineBlockerOnConfirmedClean`, not by a clean write. */
	confirmedClean: boolean;
	/** #4921: the retired record's `session`: the turn end that may say it. */
	session?: string;
	/**
	 * `turnIndex` when the retire happened. The composer says "this turn" only
	 * for an entry from its own turn; a carried entry (a turn_end that delivered
	 * nothing, or a retire that landed mid-handler) says "since the last report".
	 */
	turnIndex: number;
}

/**
 * What the ledger takes from its owner, {@link RuntimeCoordinator}: the one
 * session rule (a turn with no session id of its own is the coordinator's,
 * #4921), the project root rows render against, and the turn the write order
 * and the Resolved notes are drawn in.
 */
export interface BlockerLedgerOwner {
	/** The partition `sessionId`'s turn lives in; `undefined` is the coordinator's. */
	turnSession(sessionId: string | undefined): string;
	/** The `session` a record written by `sessionId`'s turn carries. */
	recordSession(sessionId: string | undefined): { session?: string };
	projectRoot(): string | undefined;
	turnIndex(): number;
	orderTurn(): number;
	/**
	 * The widget store's twin of a cited row the ledger retires
	 * (`retireWidgetCitedRows`), passed in because `widget-state.ts` reads this
	 * module's freshness record, so importing it here would close a cycle.
	 */
	retireWidgetCitedRows(filePath: string, rows: readonly Diagnostic[]): void;
	/** #6603: likewise, for the rows another tool holds (`syncWidgetHeldRows`). */
	syncWidgetHeldRows(filePath: string, rows: readonly Diagnostic[]): void;
	/** #4483: likewise, for the rows whose age a late answer told. */
	syncWidgetAges(
		filePath: string,
		held: readonly Diagnostic[],
		old: readonly Diagnostic[],
	): void;
}

/**
 * Whether a run spoke for every runner that raised a finding of `blocked`. A
 * record that holds text only names no runner, so only a run that checked the
 * whole file speaks for it.
 */
function raisersAnswered(
	blocked: InlineBlockerRecord,
	run: { answered?: readonly string[] | undefined; wholeFile?: boolean },
): boolean {
	const rows = blocked.diagnostics ?? [];
	return rows.length === 0
		? run.wholeFile === true
		: rows.every(
				(row) => run.answered?.includes(row.runnerId ?? row.tool) === true,
			);
}

/** The one finding a record holds, whichever tool's copy it is. */
export function recordedFindingKey(d: Diagnostic): string {
	return (
		findingClassKey(d) ??
		JSON.stringify([foldedFindingIdentity(d), d.line, d.column])
	);
}

/**
 * #5999: the in-session blocker store. One record per file, and the one place
 * that births, retires and answers for it: every verb that changes a record
 * and every read of one is a method here. `RuntimeCoordinator` owns one
 * (`runtime.blockers`) and clears it at `session_start`.
 */
export class BlockerLedger {
	constructor(private readonly ctx: BlockerLedgerOwner) {}

	private readonly _pendingInlineBlockers =
		new PathKeyedMap<InlineBlockerRecord>(normalizeMapKey);
	/**
	 * #5998: how many own writes of each file are running ({@link holdOwnWrite}).
	 * Until one settles, nobody can tell its bytes from an outside change.
	 */
	private readonly _ownWritesRunning = new PathKeyedMap<number>(
		normalizeMapKey,
	);
	/**
	 * #4484 round 4: per file, what its last applied inline verdict left owed
	 * (`setAnalysisAnchor`), for a file whose record is gone or has no anchor.
	 * The positions live on the blocker record
	 * (`InlineBlockerRecord.analysisAnchor`). Round 5: this keeps each owing
	 * runner's owed line texts (`owedByContentOnly`, at most
	 * `MAX_OWED_LINE_TEXTS` hashes per runner, 16 KB), not only its id, so
	 * the next write owes it only the lines with those texts, never the whole
	 * file for a skip. Replaced by every applied verdict of the file and
	 * cleared per session.
	 */
	private readonly _owedRunners = new PathKeyedMap<AnalysisAnchor>(
		normalizeMapKey,
	);
	/**
	 * #4484 round 5: for a file with no blocker record, its last verdict's
	 * whole anchor (line hashes too), so the next write still remaps owed
	 * positions exactly (verify probe P23). At most `MAX_OWED_ANCHORS` files,
	 * 400 KB each; an evicted file falls back to `_owedRunners`' owed line
	 * texts, a superset. Cleared per session.
	 */
	private readonly _owedAnchors = new PathKeyedMap<AnalysisAnchor>(
		normalizeMapKey,
		MAX_OWED_ANCHORS,
	);
	/**
	 * #3507: one per-path order for BOTH verbs on `_pendingInlineBlockers`,
	 * the widget store's guard shape (`widget-state.ts` diagnosticsWriteGuard).
	 * Pipelines of two same-file edits overlap under pi's parallel tools, so
	 * an older run that settles last must neither erase nor replace the newer
	 * run's verdict (#1198 invariants 1-2). The last applied token lives here,
	 * not on the record, so it survives a clear.
	 */
	private readonly _inlineBlockerWriteOrder = new WriteOrderingGuard<
		string,
		number
	>();
	/**
	 * #3218 criterion 2: inline blockers a fresh clean verdict retired this
	 * turn, keyed by resolved path so a file is named once. Bounded at
	 * `MAX_RESOLVED_BLOCKER_FILES`; the overflow is counted so the delivery can
	 * still say "… and N more" (counting retire events past the cap). The
	 * turn-end composer consumes it, so a retire is delivered exactly once; an
	 * entry no turn_end delivered stays until one does, and session reset clears
	 * it.
	 */
	private readonly _resolvedBlockerFilesThisTurn =
		new PathKeyedMap<ResolvedBlockerFile>(normalizeMapKey);
	private _resolvedBlockerFilesDropped = 0;

	/**
	 * #5968: blockers the commit gate or the session read let go because their
	 * file changed outside pi-lens, and no check has read since. The recorded
	 * bytes coming back put the blocker back, and the commit that passes names
	 * the file once (`takeUntoldReleases`). One per path that held a blocker, until
	 * `session_start`.
	 */
	private readonly _released = new PathKeyedMap<{
		blocker: InlineBlockerRecord;
		told: boolean;
	}>(normalizeMapKey);

	/**
	 * #5968: what the gate last refused for on a blocker it took from the stored
	 * record (`setStoredAside`), and the recorded bytes that was about.
	 */
	private readonly _storedRefusals = new PathKeyedMap<
		Pick<InlineBlockerRecord, "recordedHash" | "outsideChangeRefused">
	>(normalizeMapKey);

	/**
	 * #5968: the bytes a check here last read without a whole-file clean verdict,
	 * for a file whose only blocker is in the stored record. Those bytes are no
	 * outside change; a whole-file clean check drops the pin.
	 */
	private readonly _checkedBytes = new PathKeyedMap<string>(normalizeMapKey);

	/** Every record and its side state: `session_start` (`resetForSession`). */
	clear(): void {
		this._released.clear();
		this._storedRefusals.clear();
		this._checkedBytes.clear();
		this._pendingInlineBlockers.clear();
		this._owedRunners.clear();
		this._owedAnchors.clear();
		this._inlineBlockerWriteOrder.clear();
		this._resolvedBlockerFilesThisTurn.clear();
		this._resolvedBlockerFilesDropped = 0;
	}

	/**
	 * Record the turn-end policy verdict on every live inline-blocker record
	 * (#3248): `true` for a file whose every blocker the policy suppressed,
	 * `false` for every other record in the map.
	 *
	 * ONE writer, rewriting the WHOLE axis each turn end, so the verdict can
	 * never outlive the pass that made it: a record demoted since, or one whose
	 * survivors came back because the file's bytes moved under a content-bound
	 * anchor, is cleared by the same call that sets its sibling. A fresh
	 * dispatch replaces the record wholesale (`recordInlineBlockers`), so a NEW
	 * blocker is never born pre-suppressed (#1198 ordering): a record born
	 * suppressed holds only carried rows the same policy suppressed (G2, PR
	 * #5909 verify).
	 *
	 * #4921: `of` names the turn session whose pass this is; it rewrites only
	 * that session's records, the ones its pass judged. Omitted: every record.
	 *
	 * @returns how many records this call CHANGED — 0 means the gate's view of
	 * the map is already what the policy just decided.
	 */
	applyInlineBlockerPolicyVerdicts(
		suppressedFilePaths: readonly string[],
		of?: { sessionId: string | undefined },
	): number {
		const suppressed = new Set(
			suppressedFilePaths.map((filePath) => path.resolve(filePath)),
		);
		let changed = 0;
		for (const [key, entry] of this._pendingInlineBlockers.entries()) {
			if (of && !this.ownedBy(entry, of.sessionId)) continue;
			// The pass judged what the snapshot showed it, never a missing file's.
			if (statFindingPath(entry.filePath).state === "missing") continue;
			const policySuppressed = suppressed.has(path.resolve(entry.filePath));
			if ((entry.policySuppressed ?? false) === policySuppressed) continue;
			this._pendingInlineBlockers.set(key, { ...entry, policySuppressed });
			changed += 1;
		}
		return changed;
	}

	/** Whether this session holds an inline-blocker entry for the file. */
	hasInlineBlocker(filePath: string): boolean {
		return this._pendingInlineBlockers.has(filePath);
	}

	/**
	 * #4921: the turn session that owns the file's inline-blocker record, or
	 * undefined when the file has none.
	 */
	inlineBlockerOwner(filePath: string): string | undefined {
		const entry = this._pendingInlineBlockers.get(filePath);
		return entry
			? (entry.session ?? this.ctx.turnSession(undefined))
			: undefined;
	}

	/** The file's live record, a suppressed one too. */
	inlineBlockerAt(filePath: string): InlineBlockerRecord | undefined {
		return this._pendingInlineBlockers.get(filePath);
	}

	/** #4921: whether a record (or its Resolved note) is `sessionId`'s turn's. */
	private ownedBy(
		entry: { session?: string },
		sessionId: string | undefined,
	): boolean {
		return (
			(entry.session ?? this.ctx.turnSession(undefined)) ===
			this.ctx.turnSession(sessionId)
		);
	}

	/**
	 * Record a file's blocking verdict. Returns its freshness baseline, or
	 * undefined when a newer dispatch of the same file already recorded or
	 * cleared it (#3507). `recordedAtMs` is the pipeline's analysis read time
	 * (#3503); a caller without one stamps now.
	 */
	recordInlineBlockers(
		filePath: string,
		summary: string,
		writeIndex?: number,
		sources?: readonly string[],
		lines?: readonly number[],
		contentBaseline?: { size: number; sha256: string },
		diagnostics?: readonly Diagnostic[],
		orderTurn = this.ctx.orderTurn(),
		recordedAtMs = Date.now(),
		/** #4921: the turn session of the write (`ToolResultDeps.sessionId`). */
		sessionId?: string,
		/**
		 * G2 (PR #5909 verify): the pipeline found every row a carried warning
		 * the turn-end disposition policy suppresses, so the record is born with
		 * that verdict (`policySuppressed`). No new blocker is among such rows.
		 */
		policySuppressed?: true,
	): number | undefined {
		const writeOrder = writeOrderToken(orderTurn, writeIndex);
		if (
			!this._inlineBlockerWriteOrder.shouldWrite(
				normalizeMapKey(filePath),
				writeOrder,
			)
		)
			return undefined;
		// #3218 criterion 2: a newer blocking verdict supersedes an earlier
		// retirement of the same file — the agent is blocked on it again, so a
		// carried "Resolved" entry would be a false claim.
		this._resolvedBlockerFilesThisTurn.delete(filePath);
		this._released.delete(filePath);
		this._pendingInlineBlockers.set(filePath, {
			filePath,
			summary,
			writeIndex,
			writeOrder,
			sources,
			lines,
			diagnostics,
			recordedAtMs,
			stale: false,
			...(policySuppressed === true && { policySuppressed: true }),
			...(contentBaseline
				? {
						recordedSize: contentBaseline.size,
						recordedHash: contentBaseline.sha256,
					}
				: {}),
			...this.ctx.recordSession(sessionId),
		});
		return recordedAtMs;
	}

	/**
	 * #3814: add a settled collect-later runner's blocking findings to the file's
	 * inline-blocker record, the one channel the commit gate's latch
	 * (`updateGitGuardStatus`) and the turn-end replay both read. A deferred
	 * runner answers after `recordInlineBlockers` has run for its edit, so it
	 * MERGES into the record instead of replacing it: the fast runners' blockers
	 * for the same bytes stay.
	 *
	 * Idempotent by finding identity, because two callers hand the same answer
	 * here: the commit gate (before turn end) and the turn-end drain (after).
	 * Ordering needs no token of its own: the caller admits only answers the
	 * path-freshness gate called current, and a later write to the file replaces
	 * or clears the whole record (`recordInlineBlockers` / `clearInlineBlockers`).
	 * A new record carries the analysed bytes' baseline, so a disposition verdict
	 * on it is confirmable by the gate (`firstExpiredSuppressionVerdict`); a
	 * merge keeps the existing baseline and its stale demotion. An existing
	 * record with no structured diagnostics is left alone: the file already
	 * blocks, and merging into text alone would drop it from the replay.
	 *
	 * @returns how many findings were new to the record (0 = a replay).
	 */
	recordDeferredInlineBlockers(
		filePath: string,
		blocking: readonly Diagnostic[],
		analysed: {
			recordedAtMs: number;
			contentBaseline?: { size: number; sha256: string };
		},
		/**
		 * #4943: the turn session of the write the settled runner answered
		 * (`PendingRunnerFindings.sessionId`). A new record is that session's;
		 * a merge keeps the existing record's owner.
		 */
		sessionId?: string,
	): number {
		const key = filePath;
		const existing = this._pendingInlineBlockers.get(key);
		if (existing && !existing.diagnostics) return 0;
		// #4484 round 5 (K3): not the id. A carry that moves a blocker's line
		// keeps its line-bound id (`lsp:<code>:<line>`), so the settled copy at
		// the same line has another one.
		// #5416: a class member (`findingClassKey`) is the one finding whichever
		// tool's copy the record holds, as the dispatcher's dedupe reads it.
		const known = new Set(
			(existing?.diagnostics ?? []).map(recordedFindingKey),
		);
		const added = blocking.flatMap((d) =>
			known.has(recordedFindingKey(d)) ? [] : [d],
		);
		if (added.length === 0) return 0;
		const diagnostics = [...(existing?.diagnostics ?? []), ...added];
		this._pendingInlineBlockers.set(key, {
			...(existing ?? {
				filePath,
				recordedAtMs: analysed.recordedAtMs,
				stale: false,
				...(analysed.contentBaseline
					? {
							recordedSize: analysed.contentBaseline.size,
							recordedHash: analysed.contentBaseline.sha256,
						}
					: {}),
				...this.ctx.recordSession(sessionId),
			}),
			summary: formatDiagnostics(diagnostics, "blocking", undefined, {
				editedFile: filePath,
				root: this.ctx.projectRoot(),
			}).trim(),
			diagnostics,
			// The same two derivations the pipeline's writer uses: `lines` keeps only
			// this file's own rows, `sources` pins an untagged finding as "unknown".
			sources: [
				...new Set([
					...(existing?.sources ?? []),
					...inlineBlockerSources(added),
				]),
			],
			lines: [
				...(existing?.lines ?? []),
				...inlineBlockerLines(added, filePath),
			],
			// #6541: the added findings are no result of the deleted import, so the
			// gate no longer releases the file for it.
			goneImport: undefined,
			// The turn-end policy verdict was about the OLD set; the added findings
			// passed the policy already and the next turn end re-derives the rest.
			policySuppressed: false,
		});
		return added.length;
	}

	/**
	 * #4484 round 2: the file's recorded blocking diagnostics, which the next
	 * write's pipeline carries forward unless a conclusive observation from
	 * their own source shows them gone. Undefined when nothing is recorded or
	 * the record holds text only.
	 */
	getInlineBlockerDiagnostics(
		filePath: string,
	): readonly Diagnostic[] | undefined {
		const recorded = this._pendingInlineBlockers.get(filePath);
		return recorded && this.aged(recorded).held?.diagnostics;
	}

	/**
	 * #4483: `stored` as it holds now. The pre-edit seed owns the age of each
	 * row and may have learned it since, so every read of what holds asks here
	 * and the stored rows keep what was known when they were recorded.
	 */
	private aged(stored: InlineBlockerRecord): {
		held: InlineBlockerRecord | undefined;
		old: Diagnostic[];
	} {
		const { filePath, diagnostics = [] } = stored;
		const now = ageNow(sessionFacts, normalizeMapKey(filePath), diagnostics);
		if (!now) return { held: stored, old: [] };
		this.ctx.syncWidgetAges(filePath, now.held, now.old);
		return {
			held:
				now.held.length > 0
					? narrowedRecord(stored, now.held, this.ctx.projectRoot())
					: undefined,
			old: now.old,
		};
	}

	/**
	 * #4483: the errors that stopped holding because a late answer found them in
	 * the text before the first edit, by file, until `told` drops them.
	 */
	errorsOlderThanSession(sessionId: string | undefined): {
		filePath: string;
		owner: string;
		/** The record of those errors alone. */
		older: InlineBlockerRecord;
		told(): void;
	}[] {
		return [...this._pendingInlineBlockers.values()]
			.filter((stored) => this.ownedBy(stored, sessionId))
			.flatMap((stored) => {
				const rows = this.aged(stored).old.map(
					({ originUnknown: _was, ...row }) => row,
				);
				if (rows.length === 0) return [];
				const { filePath, session } = stored;
				const told = () =>
					this.rebuildInlineBlockers((_path, now) =>
						pathsEqual(now.filePath, filePath) ? this.aged(now).held : now,
					);
				return [
					{
						filePath,
						owner: session ?? this.ctx.turnSession(undefined),
						older: narrowedRecord(stored, rows, this.ctx.projectRoot()),
						told,
					},
				];
			});
	}

	/**
	 * #4484 round 3: the anchor the next write's pipeline aligns to: the line
	 * hashes of the bytes the file's blocker record is about, and the lines
	 * still owed. Round 4: it is the record's own anchor. A file without one
	 * (no record, or a record a collect-later settle started) gets no hashes,
	 * so the pipeline cannot align. Round 5: it gets the owed line texts.
	 */
	getAnalysisAnchor(filePath: string): AnalysisAnchor | undefined {
		return (
			this._pendingInlineBlockers.get(filePath)?.analysisAnchor ??
			this._owedAnchors.get(filePath) ??
			this._owedRunners.get(filePath)
		);
	}

	/**
	 * #4484 round 3: store the anchor of an inline verdict that just applied
	 * (`recordInlineBlockers` or `clearInlineBlockers` returned applied), so it
	 * always describes the bytes the record is about. Round 4: it goes on the
	 * record, and lives as long as the record; what is owed goes apart
	 * (`_owedRunners`, by content since round 5), so it outlives a record that
	 * a later retire drops. Round 5: a file with no record keeps its whole
	 * anchor too (`_owedAnchors`, bounded).
	 */
	setAnalysisAnchor(
		filePath: string,
		anchor: AnalysisAnchor | undefined,
	): void {
		const existing = this._pendingInlineBlockers.get(filePath);
		if (existing) {
			// The display key every record writer uses.
			const key = filePath;
			const { analysisAnchor: _dropped, ...rest } = existing;
			this._pendingInlineBlockers.set(
				key,
				anchor ? { ...rest, analysisAnchor: anchor } : rest,
			);
		}
		const owed = owedByContentOnly(anchor);
		if (owed) this._owedRunners.set(filePath, owed);
		else this._owedRunners.delete(filePath);
		if (owed && anchor?.lineHashes && !existing)
			this._owedAnchors.set(filePath, anchor);
		else this._owedAnchors.delete(filePath);
	}

	/**
	 * #4484 round 2: a settled collect-later run is the observation that can
	 * retire the blockers its runner left pending while it was in flight. Its
	 * runner's recorded blockers (`ownsRow`, which also takes a late
	 * answer's server) that the run no longer observes leave the
	 * record; blockers from other sources, and from a server the run left
	 * unconfirmed, stay. A blocker is still observed only at its own line, in
	 * range or withheld by the run's edit-range gate (#4484 round 3). The run
	 * must be about the recorded bytes: marked after
	 * they were read (`recordedAtMs`, or `rewrittenAtMs` once pi-lens's own
	 * write moved the record, #5998), with the file still holding them
	 * (`recordedHash`). An emptied record is deleted and its file is noted
	 * Resolved for turn end, as a clean write's clear does.
	 *
	 * @returns how many recorded blockers the run retired.
	 */
	retireUnobservedRunnerBlockers(
		filePath: string,
		run: RowSource & {
			observed: readonly Diagnostic[];
			markedAtMs: number;
			sha256: string | undefined;
			unconfirmedServerIds?: readonly string[];
			/** A run with no primary verdict speaks only for these servers. */
			answeredServerIds?: readonly string[];
			/** #6603: every row of the answer; without them it settles no held row. */
			reported?: readonly Diagnostic[];
		},
	): number {
		const key = filePath;
		const recorded = this._pendingInlineBlockers.get(key);
		if (
			!recorded?.diagnostics ||
			run.sha256 === undefined ||
			recorded.recordedHash !== run.sha256 ||
			recorded.recordedAtMs === undefined ||
			run.markedAtMs < (recorded.rewrittenAtMs ?? recorded.recordedAtMs) ||
			run.markedAtMs < (recorded.importsCheckedAtMs ?? 0)
		)
			return 0;
		const rows = recorded.diagnostics;
		const { reported } = run;
		const answered = (by: BlockerHolder, d: Diagnostic) => {
			const among = (ids: readonly string[]) =>
				ids.some((id) =>
					by.serverId === undefined ? mayRestate(d, id) : id === by.serverId,
				);
			return (
				speaksFor(run, by, d) &&
				!among(run.unconfirmedServerIds ?? []) &&
				(run.answeredServerIds === undefined || among(run.answeredServerIds))
			);
		};
		// #4484 round 3: the run is about the recorded bytes, so a recorded
		// blocker's position is its own line. #4509 (N3): except a stale one,
		// whose line is from older bytes; it matches its identity anywhere.
		// #6603: a held row's own silence is no news; its holders decide below.
		const { kept, retired } = retainRecordedFindings(rows, run.observed, {
			positionOf: (d) => (d.positionStale ? ANY_POSITION : d.line),
			keepUnobserved: (d) => d.heldBy !== undefined || !answered(d, d),
		});
		const silent = new Set(kept);
		// #6560: with nothing retired the recorded rows stay: a late server's copy
		// names another tool, and would no longer read as the server's own. One the
		// run answered for is checked now, and one its tool repeats is not held.
		const after = (retired.length > 0 ? kept : rows).map((d) => {
			const { heldBy, ...row } = d;
			const now = heldBy !== undefined && !silent.has(d) ? row : d;
			const mine = heldBy === undefined ? d.unconfirmedBy : ownUnconfirmed(d);
			return mine && answered(d, d) ? checked(now) : now;
		});
		return this.settleHeld(
			recorded,
			after,
			reported && { reported, answered },
			false,
		);
	}

	/**
	 * #6603: the one write of a settled record: `rows` stand, and `answer` then
	 * decides the held ones against those of them that stand by themselves
	 * ({@link decideHeld}). Without an answer they stay. An emptied record is
	 * resolved. The panel's copy of a held row is written here too.
	 *
	 * @returns how many rows left the record.
	 */
	private settleHeld(
		existing: InlineBlockerRecord,
		rows: readonly Diagnostic[],
		answer: HeldAnswer | undefined,
		confirmedClean: boolean,
	): number {
		const before = existing.diagnostics ?? [];
		const root = this.ctx.projectRoot();
		const standing = rows.filter((d) => d.heldBy === undefined);
		const kept = rows.flatMap(
			(d) => (answer ? decideHeld(d, answer, standing, root) : d) ?? [],
		);
		if (kept.length === before.length && kept.every((d, i) => d === before[i]))
			return 0;
		if (kept.length === 0) {
			this.noteResolvedBlockerFile(existing, undefined, confirmedClean);
			this._pendingInlineBlockers.delete(existing.filePath);
		} else
			this._pendingInlineBlockers.set(
				existing.filePath,
				narrowedRecord(existing, kept, root),
			);
		if (before.some((d) => d.heldBy !== undefined))
			this.ctx.syncWidgetHeldRows(existing.filePath, kept);
		return before.length - kept.length;
	}

	/**
	 * #6603: end every wait that is no longer owed an answer, so a server that
	 * never answers cannot hold a commit. Returns the files it released.
	 */
	releaseUnowed(
		owes: (filePath: string, d: Diagnostic, holder: BlockerHolder) => boolean,
	): { filePath: string; retired: number }[] {
		return this.peekInlineBlockers().map((entry) => ({
			filePath: entry.filePath,
			retired: this.settleHeld(
				entry,
				entry.diagnostics ?? [],
				{
					reported: [],
					answered: (h, d) => h.owes === true && !owes(entry.filePath, d, h),
				},
				false,
			),
		}));
	}

	/**
	 * #6560: an import of the file changed after these verdicts and the file did
	 * not. Each row whose verdict may read the import is marked "not checked"
	 * (`Diagnostic.unconfirmedBy`), with its runner's new check named as running;
	 * it stays a blocker until an answer retires it. A language server's row is
	 * marked in a mixed record too, as a record of nothing else is demoted
	 * (`sweepInlineBlockerFreshness`). A row of an auxiliary server, or one with
	 * no known runner, reads its own file and keeps its verdict.
	 *
	 * `checkedAtMs` is absent when no check was started, so the next turn end
	 * asks again.
	 */
	markImportsChanged(
		filePath: string,
		check: { running: ReadonlySet<string>; checkedAtMs?: number },
	): void {
		const existing = this._pendingInlineBlockers.get(filePath);
		if (!existing?.diagnostics) return;
		this._pendingInlineBlockers.set(filePath, {
			...existing,
			...(check.checkedAtMs !== undefined && {
				importsCheckedAtMs: check.checkedAtMs,
			}),
			diagnostics: existing.diagnostics.map((d) => {
				const source = importReaderOf(d);
				if (source === undefined) return d;
				const { recheckRunning: _earlier, ...row } = d;
				return {
					...row,
					unconfirmedBy: source.serverId ?? source.runnerId,
					...(source.serverId === undefined &&
						check.running.has(source.runnerId) && {
							recheckRunning: true as const,
						}),
				};
			}),
		});
	}

	/**
	 * #6560: `runnerId`'s check of the file ended with no verdict. Its rows stay
	 * blockers and stay "not checked"; the check is no longer running.
	 */
	endRecheckWithoutVerdict(filePath: string, runnerId: string): void {
		const existing = this._pendingInlineBlockers.get(filePath);
		if (
			!existing?.diagnostics?.some(
				(d) => d.recheckRunning && ownsRow({ runnerId }, d),
			)
		)
			return;
		this._pendingInlineBlockers.set(filePath, {
			...existing,
			diagnostics: existing.diagnostics.map((d) => {
				if (!ownsRow({ runnerId }, d)) return d;
				const { recheckRunning: _ended, ...row } = d;
				return row;
			}),
		});
	}

	/**
	 * #3218 criterion 2: remember one file whose blocker a clean verdict just
	 * retired, for the turn-end "Resolved" line. Called from the two retire
	 * seams (`clearInlineBlockers` and `retireInlineBlockerOnConfirmedClean`)
	 * with the record that was removed and the retiring write's order, so the
	 * composer never has to re-derive the count from rendered text. Bounded at
	 * `MAX_RESOLVED_BLOCKER_FILES`; the overflow is counted for the "… and N
	 * more" tail.
	 */
	private noteResolvedBlockerFile(
		record: InlineBlockerRecord,
		retiringWriteOrder: number | undefined,
		confirmedClean: boolean,
	): void {
		// An error older than the session was not resolved: it is still there.
		const { held } = this.aged(record);
		if (!held) return;
		if (
			!this._resolvedBlockerFilesThisTurn.has(record.filePath) &&
			this._resolvedBlockerFilesThisTurn.size >= MAX_RESOLVED_BLOCKER_FILES
		) {
			this._resolvedBlockerFilesDropped += 1;
			return;
		}
		this._resolvedBlockerFilesThisTurn.set(record.filePath, {
			filePath: record.filePath,
			blockerCount: held.diagnostics?.length ?? held.lines?.length ?? 1,
			// A write order token carries its turn above the write index
			// (`writeOrderToken`); the line names only the write.
			writeIndex:
				confirmedClean || retiringWriteOrder === undefined
					? undefined
					: retiringWriteOrder % 2 ** 32,
			confirmedClean,
			turnIndex: this.ctx.turnIndex(),
			...(record.session === undefined ? {} : { session: record.session }),
		});
	}

	/**
	 * Clear a file's verdict after a clean dispatch. Returns false when a newer
	 * dispatch of the same file already recorded or cleared it (#3507), or when
	 * `analysis` ran without authorship over the very bytes the record is about
	 * (#4137 round 3). Such a run withholds the blocker channel (#3226), so its
	 * clean result is no evidence against an authored verdict on the same bytes;
	 * before this, an opaque recovery of bytes the agent authored cleared the
	 * record whenever the already-analysed latch was gone (a concurrent
	 * session's turn start, the session's own next turn), and turn end then
	 * reported a false "Resolved". The refusal consumes no write order and is
	 * counted as `blocker-clear-refused` per file key. A record with no
	 * `recordedHash` (#2982: the file was unreadable or over the baseline cap at
	 * record time) cannot be matched and is cleared as before.
	 *
	 * #4484: a blocker is pending until a fresh observation no longer holds it,
	 * so a run whose own observation still holds `analysis.blocking` blockers
	 * never clears the record, whatever its authorship or its delta said; it
	 * is refused and counted the same way. #5998: that observation is also a
	 * fresh read of the file that finds it blocked, so it re-arms the record at
	 * what it observed (`rearmOnReobservation`): its rows and the bytes it read
	 * become the record's, and every judge reads the record as current.
	 */
	clearInlineBlockers(
		filePath: string,
		writeIndex?: number,
		orderTurn = this.ctx.orderTurn(),
		analysis?: {
			authored: boolean;
			sha256: string | undefined;
			/** #5932: the size of the bytes `sha256` is of. */
			size?: number | undefined;
			/** #6541: the runners that reached a verdict (`verdictRunnerIds`). */
			answered?: readonly string[] | undefined;
			/** #6746: the run checked the whole file and found nothing. */
			wholeFile?: boolean;
			blocking?: number;
			/** #5932: when the clearing run read the file (`analysisReadAtMs`). */
			readAtMs?: number | undefined;
			/**
			 * #5998: the blockers the run still holds on the file, at the lines
			 * of the bytes it read (the rows it would record if it were authored).
			 */
			observed?: readonly Diagnostic[] | undefined;
			/** #5998: the anchor about the bytes the run read (`analysisAnchor`). */
			anchor?: AnalysisAnchor | undefined;
		},
	): boolean {
		const existing = this._pendingInlineBlockers.get(filePath);
		if (existing && (analysis?.blocking ?? 0) > 0) {
			incrementDegradationCount({
				kind: "blocker-clear-refused",
				subject: normalizeMapKey(filePath),
				reason:
					"the clearing run still observed a blocker on the file; the record stays until an observation holds none (#4484)",
			});
			const rearmed = rearmOnReobservation(
				existing,
				{
					rows: analysis?.observed ?? [],
					readAtMs: analysis?.readAtMs,
					size: analysis?.size,
					sha256: analysis?.sha256,
					anchor: analysis?.anchor,
				},
				this.ctx.projectRoot(),
			);
			if (rearmed) this._pendingInlineBlockers.set(filePath, rearmed);
			return false;
		}
		if (
			existing &&
			analysis &&
			(!analysis.authored ||
				(existing.moved && !raisersAnswered(existing, analysis))) &&
			analysis.sha256 !== undefined &&
			existing.recordedHash === analysis.sha256
		) {
			// Counted per file key: one ledger entry per file, a durable row at the
			// first refusal and the ledger's power-of-two milestones, never one per
			// occurrence.
			incrementDegradationCount({
				kind: "blocker-clear-refused",
				subject: normalizeMapKey(filePath),
				reason: analysis.authored
					? "an analysis read the bytes of a renamed file without an answer from the runners that raised its blocker; it does not retire the record (#6541)"
					: "an analysis without authorship read the bytes an authored verdict is about; its clean result does not retire the record (#4137)",
			});
			return false;
		}
		if (
			!this._inlineBlockerWriteOrder.shouldWrite(
				normalizeMapKey(filePath),
				writeOrderToken(orderTurn, writeIndex),
			)
		)
			return false;
		// #6911: a size release is unconfirmed, never "Resolved this turn".
		const sizeReleased =
			tooLargeForOwnRules(filePath) &&
			existing?.diagnostics?.length &&
			existing.diagnostics.every(heldByOwnRulesOnly);
		if (existing && !sizeReleased)
			this.noteResolvedBlockerFile(
				existing,
				writeOrderToken(orderTurn, writeIndex),
				false,
			);
		if (analysis?.wholeFile) this._checkedBytes.delete(filePath);
		else if (analysis?.sha256 !== undefined)
			this._checkedBytes.set(filePath, analysis.sha256);
		this._pendingInlineBlockers.delete(filePath);
		this._released.delete(filePath);
		return true;
	}

	/**
	 * #1631: demote a cached blocker to stale without dropping it (#1419
	 * demote-not-drop). Called by the turn-boundary freshness sweep when the
	 * file or one of its forward imports drifted on disk after the verdict.
	 * Idempotent: re-marking an already-stale entry (for ANY reason) is a
	 * no-op — a `"past-eof"` demotion already took this record out of the
	 * authoritative channel, and `sweepInlineBlockerFreshness` re-checks next
	 * turn once that heals. Returns true only when this call transitioned the
	 * entry to stale, so a caller can log the demotion exactly once.
	 */
	markInlineBlockerStale(
		filePath: string,
		reason: "dependency-drift" | "past-eof" = "dependency-drift",
	): boolean {
		const key = filePath;
		const existing = this._pendingInlineBlockers.get(key);
		if (!existing || existing.stale) return false;
		this._pendingInlineBlockers.set(key, {
			...existing,
			stale: true,
			staleReason: reason,
		});
		return true;
	}

	/**
	 * #6541: an import of the file resolves to `gone`, an absolute path that was
	 * deleted, so its verdict needs a new check. The dependency-drift demotion,
	 * plus the path the commit gate checks and quotes; it also covers a record
	 * another gate demoted already. Only a resolved import may be passed: the
	 * gate releases on it.
	 */
	markImportGone(filePath: string, gone: string): boolean {
		const existing = this._pendingInlineBlockers.get(filePath);
		if (!existing || existing.goneImport === gone) return false;
		this._pendingInlineBlockers.set(filePath, {
			...existing,
			stale: true,
			staleReason: "dependency-drift",
			goneImport: gone,
		});
		return true;
	}

	/**
	 * #6541: a renamed file keeps its finding. `movedTo` names the files that now
	 * hold the bytes of a record whose own file is gone, or answers `undefined`
	 * for a file this change did not take. A destination that has a record keeps
	 * its findings too. The next check of the new path settles the record as it
	 * settles any other.
	 *
	 * #6746: a carried record leaves its old path here, and a stored copy of it
	 * is older from now on (`adoptStoredBlocker`). One with no destination stays
	 * where it is, with what the change knows of the file (`uncarried`).
	 */
	carryMovedBlockers(
		movedTo: (blocked: InlineBlockerRecord) => readonly string[] | undefined,
		uncarried?: (blocked: InlineBlockerRecord) => FileGone,
	): void {
		const settled = new Map<string, InlineBlockerRecord | undefined>();
		for (const [from, blocked] of this._pendingInlineBlockers.entries()) {
			if (statFindingPath(from).state !== "missing") continue;
			const places = movedTo(blocked);
			if (places === undefined) continue;
			const fromKey = normalizeMapKey(from);
			for (const to of places) {
				const held = this._pendingInlineBlockers.get(to);
				this._pendingInlineBlockers.set(to, {
					...blocked,
					filePath: to,
					moved: true,
					...(blocked.diagnostics && {
						diagnostics: blocked.diagnostics.map((d) =>
							d.filePath && normalizeMapKey(d.filePath) === fromKey
								? { ...d, filePath: to }
								: d,
						),
					}),
				});
				if (held) this.keepHeldFindings(to, held);
			}
			if (places.length > 0) {
				settled.set(from, undefined);
				this._inlineBlockerWriteOrder.nextToken(fromKey);
			} else if (uncarried)
				settled.set(from, { ...blocked, fileGone: uncarried(blocked) });
		}
		this.rebuildInlineBlockers((from, blocker) =>
			settled.has(from) ? settled.get(from) : blocker,
		);
	}

	/** #6746: records whose own file is missing and git has not answered for. */
	unaskedMissingBlockers(): InlineBlockerRecord[] {
		// A file that is back ends its absence here, at the latest: the next time
		// it is gone is a new question.
		this.getInlineBlockersSnapshot();
		return this.peekInlineBlockers().filter(
			(blocker) =>
				(blocker.fileGone ?? "unasked") === "unasked" &&
				statFindingPath(blocker.filePath).state === "missing",
		);
	}

	/**
	 * #6746, #5968: a blocker only the stored gate record knows. It takes the
	 * same steps as a record of this process. One whose file is missing enters
	 * once: any verdict or move of the path in this process is newer than the
	 * stored copy. One whose file is there is still in the stored record because
	 * no check of this process settled it, so it enters at every commit.
	 */
	adoptStoredBlocker(
		blocker: Omit<InlineBlockerRecord, "session">,
		sessionId: string | undefined,
	): void {
		// Both keys read now: on Windows the map's own key is of the live file.
		const key = normalizeMapKey(blocker.filePath);
		if (
			this.wasReleased(blocker.filePath, blocker.recordedHash) ||
			this.peekInlineBlockers().some(
				({ filePath }) => normalizeMapKey(filePath) === key,
			) ||
			(statFindingPath(blocker.filePath).state === "missing" &&
				!this._inlineBlockerWriteOrder.shouldWrite(key, 0))
		)
			return;
		const spent = this._storedRefusals.get(blocker.filePath);
		const checked = this._checkedBytes.get(blocker.filePath);
		this._pendingInlineBlockers.set(blocker.filePath, {
			...blocker,
			...(blocker.stored &&
				spent?.recordedHash === blocker.recordedHash &&
				spent),
			...(checked !== undefined &&
				checked === getFileStateHash(blocker.filePath) && {
					recordedHash: checked,
				}),
			...this.ctx.recordSession(sessionId),
		});
	}

	/** #5968: ends the gate's look at the stored record's blockers. */
	setStoredAside(): void {
		this.rebuildInlineBlockers((filePath, blocker) => {
			if (!blocker.stored) return blocker;
			const { recordedHash, outsideChangeRefused } = blocker;
			this._storedRefusals.set(filePath, {
				...(recordedHash !== undefined && { recordedHash }),
				outsideChangeRefused,
			});
			return undefined;
		});
	}

	/**
	 * Replace each record by what `next` answers, `undefined` to drop it.
	 *
	 * Rebuild, never delete-in-place: `normalizeMapKey` realpaths a live file but
	 * lowercases the tail of a deleted one, so on Windows a mixed-case name gets
	 * a DIFFERENT key once its file is gone, and a delete or a set by path would
	 * miss the entry or add a second (#1245, verified live: `MyCase.ts` survived
	 * reconcile). Live entries are set again to identical keys.
	 */
	private rebuildInlineBlockers(
		next: (
			displayPath: string,
			blocker: InlineBlockerRecord,
		) => InlineBlockerRecord | undefined,
	): void {
		const entries = [...this._pendingInlineBlockers.entries()];
		this._pendingInlineBlockers.clear();
		for (const [displayPath, blocker] of entries) {
			const kept = next(displayPath, blocker);
			if (kept) this._pendingInlineBlockers.set(displayPath, kept);
		}
	}

	/**
	 * #6541: add the findings `to` held before a moved record was carried onto
	 * it. The result is a live record of the bytes now there, held until every
	 * runner that raised either set answers. A record with text only keeps the
	 * text of both, and no runner's answer covers it.
	 */
	private keepHeldFindings(to: string, held: InlineBlockerRecord): void {
		const carried = this._pendingInlineBlockers.get(to);
		if (!carried) return;
		const {
			staleReason: _staleReason,
			analysisAnchor: _analysisAnchor,
			diagnostics,
			...rest
		} = carried;
		const live = {
			...rest,
			stale: false,
			goneImport: undefined,
			policySuppressed: false,
		};
		if (!diagnostics || !held.diagnostics) {
			this._pendingInlineBlockers.set(to, {
				...live,
				summary: [held.summary, carried.summary].join("\n"),
				sources: [
					...new Set([
						...(held.sources ?? ["unknown"]),
						...(carried.sources ?? ["unknown"]),
					]),
				],
			});
			return;
		}
		this._pendingInlineBlockers.set(to, { ...live, diagnostics });
		// A row of other bytes has no line in these: the past-EOF sweep would
		// retire the whole record on it (#4509).
		const older = held.recordedHash !== carried.recordedHash;
		this.recordDeferredInlineBlockers(
			to,
			held.diagnostics.map((d) =>
				older ? { ...d, positionStale: true as const } : d,
			),
			{ recordedAtMs: Date.now() },
		);
	}

	/**
	 * #1641: re-derive the past-EOF demotion for one inline-blocker record.
	 * Unlike {@link markInlineBlockerStale} (a one-way latch for the
	 * dependency-drift gate), this RE-ARMS: called every turn end with the
	 * gate's freshly-computed verdict, it can both demote (rising edge) and
	 * heal (falling edge — a transient shrink-then-restore of the file). Never
	 * touches a record a sibling gate demoted (`staleReason !== "past-eof"`
	 * while `stale`) — composing with #1631's dependency-drift gate means each
	 * gate only heals its own demotions. Returns true only on an actual
	 * transition, so the caller logs/resyncs exactly once per edge.
	 */
	setInlineBlockerPastEofStale(filePath: string, isPastEof: boolean): boolean {
		const key = filePath;
		const existing = this._pendingInlineBlockers.get(key);
		if (!existing) return false;
		if (existing.stale && existing.staleReason !== "past-eof") return false;
		const currentlyPastEof =
			!!existing.stale && existing.staleReason === "past-eof";
		if (currentlyPastEof === isPastEof) return false;
		this._pendingInlineBlockers.set(key, {
			...existing,
			stale: isPastEof,
			staleReason: isPastEof ? "past-eof" : undefined,
		});
		return true;
	}

	/**
	 * #2982: re-derive the self-drift demotion for one inline-blocker record.
	 *
	 * Modelled on {@link setInlineBlockerPastEofStale}, not on
	 * {@link markInlineBlockerStale}: it RE-ARMS rather than latching, so a
	 * file whose bytes drift and then come back (a checkout, a revert, an
	 * editor writing the original content) un-demotes on the next sweep
	 * instead of staying demoted for the session. That re-arm covers a file whose
	 * bytes COME BACK; it does not cover an agent rewrite that never returns to
	 * them, which is why this axis carries its own delivery cap
	 * (`SELF_DRIFT_MAX_DELIVERIES`, #4990) — a record that heals before the cap
	 * un-demotes and is never retired, so the security-provenance concern
	 * (#2982 review) still holds.
	 *
	 * Composes with the sibling gates the same way they compose with each
	 * other: it never touches a record another gate demoted, and never heals a
	 * demotion it did not make. Returns true only on an actual transition, so
	 * the caller counts exactly one edge.
	 */
	setInlineBlockerSelfDriftStale(
		filePath: string,
		isSelfDrift: boolean,
	): boolean {
		const key = filePath;
		const existing = this._pendingInlineBlockers.get(key);
		if (!existing) return false;
		if (existing.stale && existing.staleReason !== "self-drift") return false;
		const currentlySelfDrift =
			!!existing.stale && existing.staleReason === "self-drift";
		if (currentlySelfDrift === isSelfDrift) return false;
		// Omit the key rather than assigning `undefined` to it: under
		// `exactOptionalPropertyTypes` those are different, and writing the
		// `undefined` is a strictness spike the ratchet counts. Healing has to
		// drop `staleReason` off the rebuilt record, so destructure it away
		// instead of letting `...existing` carry the old value through.
		//
		// The delivery count goes with it (#4990 review F3): it is the cap's
		// tally for ONE demotion episode, and a heal ends the episode. Carried
		// across, the next demotion retired on its first delivery with a ledger
		// reason claiming a full cap the agent never saw.
		const {
			staleReason: _cleared,
			staleDeliveryCount: _clearedCount,
			...rest
		} = existing;
		this._pendingInlineBlockers.set(key, {
			...rest,
			stale: isSelfDrift,
			...(isSelfDrift ? { staleReason: "self-drift" as const } : {}),
		});
		return true;
	}

	/**
	 * #1944: retire a past-EOF demotion after its ONE degraded delivery.
	 *
	 * The past-EOF gate demotes and re-arms, but nothing ever retired the
	 * record, so a blocker whose file shrank past the cited lines re-served on
	 * every turn end for the rest of the session — measured live at 80+
	 * minutes on session 01a0234c. The re-serve is unbounded, not the six
	 * turns the first evidence window suggested.
	 *
	 * It is unbounded because the record cannot resolve itself. The two
	 * clearing events (`clearInlineBlockers` on a later dispatch of the same
	 * path, `retireInlineBlockerOnConfirmedClean` on a fresh clean verdict)
	 * both need the file to be looked at again, and the agent has no reason to
	 * look: the coordinates it was handed do not exist. "Re-run to confirm" is
	 * an instruction this record makes impossible to follow.
	 *
	 * So the delivery surface retires it after serving it once, degraded. That
	 * is a DROP, which #1419's demote-not-drop rule normally forbids; the
	 * exception is narrow and stated here. The finding was already delivered
	 * this turn with its dead coordinates annotated, and what remains is a
	 * message pinned to a line the file does not have. `deadLines` is required
	 * and must be non-empty, so a record stale for any OTHER reason, or
	 * past-EOF with no identified dead line, still stands.
	 *
	 * @returns true when an entry was retired — the caller records it, so the
	 * suppression is never silent (#1432 Gap 1).
	 */
	retireDemotedPastEofBlocker(
		filePath: string,
		deadLines: readonly number[],
	): boolean {
		const key = this.pastEofRetireKey(filePath, deadLines);
		if (key === undefined) return false;
		this._pendingInlineBlockers.delete(key);
		return true;
	}

	/**
	 * #3813: the retire rule of {@link retireDemotedPastEofBlocker}, without
	 * the delete. The turn-end composer asks it at render time (to word the
	 * retirement note) and only retires once the cap has let the delivery
	 * through; the rule stays here, in one place.
	 */
	wouldRetireDemotedPastEofBlocker(
		filePath: string,
		deadLines: readonly number[],
	): boolean {
		return this.pastEofRetireKey(filePath, deadLines) !== undefined;
	}

	/** The store key of the record the past-EOF retire rule admits, if any. */
	private pastEofRetireKey(
		filePath: string,
		deadLines: readonly number[],
	): string | undefined {
		if (deadLines.length === 0) return undefined;
		const key = filePath;
		const existing = this._pendingInlineBlockers.get(key);
		if (!existing) return undefined;
		// Only this gate's own demotion. A dependency-drift demotion (#1631)
		// keeps in-bounds coordinates the agent CAN re-run against, so it stays
		// in the store until a fresh verdict clears it.
		if (!existing.stale) return undefined;
		return (existing.staleReason ?? "past-eof") === "past-eof"
			? key
			: undefined;
	}

	/**
	 * #1950 fix-round F1: read the current delivery count WITHOUT committing
	 * an increment. `runtime-turn.ts` needs the count a delivery would reach
	 * BEFORE it knows whether that delivery will actually reach the agent —
	 * the turn-end signature dedupe (`turn-end-findings-last`) can suppress a
	 * turn whose rendered content is identical to the last one, and a
	 * suppressed turn must not advance the counter (the agent never saw it).
	 * The caller peeks, renders the tentative body, and only calls
	 * {@link incrementInlineBlockerStaleDelivery} once it knows the turn's
	 * content is NOT being suppressed.
	 */
	peekInlineBlockerStaleDeliveryCount(filePath: string): number {
		const key = filePath;
		return this._pendingInlineBlockers.get(key)?.staleDeliveryCount ?? 0;
	}

	/**
	 * #1950: commit one more turn end that re-served this record while
	 * `stale`. The caller (`runtime-turn.ts`) only calls this for a
	 * `"dependency-drift"` or `"self-drift"` demotion — a `"past-eof"`
	 * demotion retires after its own single delivery (#1944,
	 * `retireDemotedPastEofBlocker`) and never accumulates a count — and only
	 * AFTER confirming the turn's content will not be suppressed by the
	 * signature dedupe (see {@link peekInlineBlockerStaleDeliveryCount}), or
	 * (#6623) for a turn with other `writtenFiles` than the last one counted,
	 * when the transcript still shows the note, so this never counts plain
	 * turn-end loop iterations. Returns the new count, or 0 when there is no entry to count
	 * against (already retired, or never recorded).
	 */
	incrementInlineBlockerStaleDelivery(
		filePath: string,
		writtenFiles = "",
	): number {
		const key = filePath;
		const existing = this._pendingInlineBlockers.get(key);
		if (!existing) return 0;
		const next = (existing.staleDeliveryCount ?? 0) + 1;
		this._pendingInlineBlockers.set(key, {
			...existing,
			staleDeliveryCount: next,
			staleCountedFiles: writtenFiles,
		});
		return next;
	}

	/**
	 * #1950/#4990: retire a drift demotion once it has been delivered its axis's
	 * cap with no re-run confirming or clearing it.
	 * `"dependency-drift"` retires at `DEPENDENCY_DRIFT_MAX_DELIVERIES` and
	 * `"self-drift"` at `SELF_DRIFT_MAX_DELIVERIES` (both decided by the caller,
	 * `runtime-turn.ts`, which also owns the count). Unlike
	 * {@link retireDemotedPastEofBlocker}, the record is NOT provably
	 * unrecoverable — its coordinates are still in bounds, and a fresh dispatch
	 * of the file could still confirm or clear it. This is a bounded-noise cap,
	 * not a "this can never resolve" verdict, and the caller's ledger reason must
	 * say so (`demoted-finding-retired`'s "capped, re-run can still confirm" vs.
	 * past-EOF's "retired, unrecoverable").
	 *
	 * Only ever touches the named axis's OWN demotion: a record demoted by a
	 * sibling gate on the same file is that gate's record to retire, not this
	 * one's.
	 *
	 * @returns true when an entry was retired — the caller records it, so the
	 * suppression is never silent (#1432 Gap 1).
	 */
	retireDemotedDriftBlocker(
		filePath: string,
		reason: "dependency-drift" | "self-drift",
	): boolean {
		const key = filePath;
		const existing = this._pendingInlineBlockers.get(key);
		if (!existing) return false;
		if (!existing.stale) return false;
		if (existing.staleReason !== reason) return false;
		this._pendingInlineBlockers.delete(key);
		return true;
	}

	/**
	 * Retire a file's inline blocker because a FRESH, content-bound diagnostic
	 * verdict proved it gone (#1561).
	 *
	 * The map was invalidated by exactly two events: a later dispatch of the
	 * SAME path returning no blockers, and that path ceasing to exist (#1245).
	 * Neither covers the common case that produced #1561 — a blocker on file F
	 * whose cause lives in file G. Fixing G re-dispatches G, not F, so F's
	 * verdict was never re-taken and "Unresolved from this turn" was re-injected
	 * for the rest of the session. In the live case the agent then ran
	 * `lsp_diagnostics` on F, pi-lens answered "confirmed clean", and the
	 * blocker was STILL re-served on the next three turn ends: #571 wired that
	 * tool's confirmed result into the widget footer and stopped there.
	 *
	 * This is the seam #1198 invariant 4 left undecided, decided: an affirmative
	 * clean from the authoritative current view retires the stale verdict.
	 *
	 * Ordering (#1198 invariants 1-2). Both stores draw from the same
	 * `nextWriteIndex()` counter, ordered turn first (#3540: the counter
	 * restarts at every turn), so when both sides are stamped the retire
	 * requires the clean verdict to be strictly NEWER. A slow old clean that
	 * settles after a fresh dispatch found real blockers must not erase them.
	 * When either side is unstamped the two cannot be ordered at all; the fresh
	 * confirmed verdict wins, because it is the only one of the two backed by an
	 * actual observation of current content. Only production's single record site
	 * is stamped, so in practice the unstamped branch is legacy callers/tests.
	 *
	 * COVERAGE (#1561 F1). A blocker is retired only by a verdict that can speak
	 * for the tools that raised it. Inline blockers come from the whole dispatch,
	 * not just the language server: `dispatcher.ts` collects every
	 * `semantic === "blocking"` diagnostic across all runners, so eslint,
	 * biome-check, actionlint, elixir/gleam-check and ast-grep security rules all
	 * land in this map. A language-server check knows nothing about any of them,
	 * so the coverage test is per ROW (#4990 gap 1): the diagnostics whose source
	 * the verdict covered leave the record, the rest stay, and a record with no
	 * structured rows fails CLOSED and is never retired, because "we don't know
	 * what raised this" must not resolve to "an LSP check can clear it".
	 *
	 * Before #4990 the test was all-or-nothing on `record.sources`, so a record
	 * with `["lsp", "oxlint"]` outlived a confirmed-clean typescript verdict
	 * forever: one server cannot speak for the oxlint row, and the oxlint row was
	 * never re-dispatched either. Per-source row retirement is the same filter
	 * the record's own builder already applies (`inlineBlockerSources`), so a
	 * partly-covered record narrows to what the verdict did not speak for and
	 * keeps gating only on those rows.
	 *
	 * @returns true when the record was retired OR narrowed (at least one source
	 * row left it). The caller records either, so a drop is never silent
	 * (#1432 Gap 1).
	 */
	retireInlineBlockerOnConfirmedClean(
		filePath: string,
		/** #3540: a `nextWriteOrderToken()` reservation, turn first. */
		confirmedAtWriteOrder?: number,
		coveredSources?: readonly string[],
		/** #6603: the check's rows; without them it releases no held row. */
		reported?: readonly Diagnostic[],
	): boolean {
		const key = filePath;
		const existing = this._pendingInlineBlockers.get(key);
		if (!existing) return false;
		if (
			existing.writeOrder !== undefined &&
			confirmedAtWriteOrder !== undefined &&
			confirmedAtWriteOrder <= existing.writeOrder
		) {
			return false;
		}
		// Fail closed on unknown provenance: "we don't know what raised this" must
		// not resolve to "an LSP check can clear it".
		if (!existing.sources || existing.sources.length === 0) return false;
		const covered = new Set(coveredSources ?? []);
		if (
			existing.sources.every((source) => covered.has(source)) &&
			!existing.diagnostics?.some((d) => d.heldBy)
		) {
			// #3218 criterion 2: this retire is a resolution — name it at turn end.
			this.noteResolvedBlockerFile(existing, undefined, true);
			this._pendingInlineBlockers.delete(key);
			return true;
		}
		// Partial coverage (#4990 gap 1). Without the structured rows there is no
		// honest per-source split, so the record stands, exactly as before.
		const diagnostics = existing.diagnostics;
		if (!diagnostics || diagnostics.length === 0) return false;
		const kept = diagnostics.flatMap((d) => {
			if (!covered.has(inlineBlockerSourceOf(d))) return [d];
			return d.heldBy ? [ownUnconfirmed(d) ? checked(d) : d] : [];
		});
		this.settleHeld(
			existing,
			kept,
			reported && {
				reported,
				// A holder that is a server is the language server: no auxiliary's
				// rule states another tool's problem (`mayRestate`).
				answered: ({ serverId, runnerId = "" }) =>
					covered.has(serverId === undefined ? runnerId : "lsp"),
			},
			true,
		);
		return this._pendingInlineBlockers.get(key) !== existing;
	}

	/**
	 * #5020: retire the rows of other files' records that cite a file a fresh
	 * observation has settled. A chart-wide runner (helm-lint, helm-render) or an
	 * import-following one (mypy, phpstan) reports a blocking row against a file
	 * it did not dispatch for, so the row lands in the WRITTEN file's record
	 * (#1641). That record is re-taken only by a dispatch of the written file,
	 * which the agent has no reason to make once the cited file is fixed or gone:
	 * `clearInlineBlockers` never ran for it, and the commit gate stayed shut with
	 * nothing left to fix.
	 *
	 * The row is another file's claim, so the cited file's own state retires it
	 * (`why`), and only two states do. `"cited-file-clean"`: the cited file was
	 * dispatched and the runner that raised the row answered with no blocker of
	 * its own on it (the caller proves that; `shouldRetire` is its verdict per
	 * row). `"cited-file-missing"`: the cited file no longer exists, which the
	 * #1245 reconcile already decides for a record's OWN file. Everything else
	 * stays, rows with no structured diagnostics included (fail closed), and so
	 * does a row that cites no file (`isCrossFileBlocker` is total).
	 *
	 * A clean verdict retires only a record it is strictly newer than
	 * (`confirmedAtWriteOrder`, turn first), as `retireInlineBlockerOnConfirmedClean`
	 * orders its own: a slow old clean must not erase a newer observation.
	 *
	 * `of` limits the retire to one session's records, the partition
	 * `getInlineBlockersSnapshot` reads. Omitted, every session's record is
	 * judged.
	 *
	 * @returns one entry per record that lost rows, with the session that owns
	 * it, so the caller can bring the commit gate (the latch and the persisted
	 * record) back in line. Counted once per file in the degradation ledger.
	 */
	retireForeignRows(
		why: "cited-file-clean" | "cited-file-missing",
		shouldRetire: (row: Diagnostic) => boolean,
		confirmedAtWriteOrder?: number,
		of?: { sessionId: string | undefined },
	): Array<{ filePath: string; owner: string | undefined }> {
		const changed: Array<{ filePath: string; owner: string | undefined }> = [];
		for (const existing of this.getInlineBlockersSnapshot(of)) {
			const key = existing.filePath;
			if (
				confirmedAtWriteOrder !== undefined &&
				existing.writeOrder !== undefined &&
				confirmedAtWriteOrder <= existing.writeOrder
			)
				continue;
			const diagnostics = existing.diagnostics;
			if (!diagnostics) continue;
			const retired: Diagnostic[] = [];
			const kept: Diagnostic[] = [];
			for (const row of diagnostics) {
				(isCrossFileBlocker(row, existing.filePath) && shouldRetire(row)
					? retired
					: kept
				).push(row);
			}
			if (retired.length === 0) continue;
			// The widget store holds the same row against the same written file
			// (`WidgetDiagnostic.citedFile`); it leaves with the gate's, in this
			// one place, so no caller can retire the one and quote the other.
			this.ctx.retireWidgetCitedRows(existing.filePath, retired);
			changed.push({
				filePath: existing.filePath,
				owner: existing.session ?? this.ctx.turnSession(undefined),
			});
			incrementDegradationCount({
				kind: "cross-file-row-retired",
				subject: normalizeMapKey(existing.filePath),
				reason:
					why === "cited-file-clean"
						? "a row naming another file left the record: that file was dispatched and its runner reported nothing on it (#5020)"
						: "a row naming another file left the record: that file no longer exists (#5020)",
			});
			if (kept.length === 0) {
				if (why === "cited-file-clean")
					this.noteResolvedBlockerFile(existing, undefined, true);
				this._pendingInlineBlockers.delete(key);
			} else {
				this._pendingInlineBlockers.set(
					key,
					narrowedRecord(existing, kept, this.ctx.projectRoot()),
				);
			}
		}
		return changed;
	}

	/**
	 * #5020: the rows whose cited file is gone, for the two reads the commit gate
	 * depends on (the turn end and the gate's own evaluation). Only an ABSOLUTE
	 * cite is judged: a relative one is relative to whatever the runner ran in,
	 * which the record does not keep, so a row that cannot be placed stays
	 * (fail closed) rather than being resolved against a guess.
	 *
	 * Both reads persist what they retire into the caller's own cwd cache, and
	 * each caller retires only its OWN session's records (`of`, required): the
	 * acting session's own records, whose cache is the coordinator root's cache
	 * or the session cwd's, whichever wrote them. A sweep by another session at
	 * another cwd would write the wrong project's cache and leave the owner's
	 * record refusing its next commit (PR #5033 round 3, F1 and item 4).
	 * Another session's dead cite is that session's own turn end or commit gate
	 * to retire.
	 */
	retireForeignRowsOfMissingFiles(of: {
		sessionId: string | undefined;
	}): Array<{
		filePath: string;
		owner: string | undefined;
	}> {
		return this.retireForeignRows(
			"cited-file-missing",
			(row) => path.isAbsolute(row.filePath) && !fs.existsSync(row.filePath),
			undefined,
			of,
		);
	}

	/**
	 * #5932: retire the records whose own file changed on disk after the read
	 * the record's binding names (`outsideChangeOf`). Such a record is no longer
	 * evidence of a live blocker, and the file reads as not checked, never as
	 * clean. Bytes a read found blocked are no change (a revert, a touch): the
	 * blocker holds. A record pi-lens cannot judge stays a blocker with one
	 * record per file per session. A deleted file is the snapshot's reconcile.
	 *
	 * #5999 D1 (replaces the gate-first retire of #5948 F2): for the commit
	 * gate (`gate`), a changed record in the committed tree that the gate
	 * counts is first kept and named in `refused`, so the gate refuses once and
	 * asks for a re-check. A run that reads the file in between re-arms the
	 * record if the blocker is still there (`rearmOnReobservation`) or clears it
	 * if not; the next gate that still finds the file changed and unread
	 * retires it. A record outside the committed tree is left to its own
	 * tree's gate or the session read, so no other commit spends its refusal;
	 * a record the disposition policy suppresses whole held no commit, so it
	 * retires at once.
	 *
	 * pi-lens's own write is no outside change (#5998): each writer moves the
	 * binding over it (`followOwnWrite`), and until that writer has ended its
	 * file's record stays (`holdOwnWrite`).
	 *
	 * The session read and the commit gate call this before they read the
	 * store. The session read retires its own session's records. The gate judges
	 * every session's (#5968): a blocker belongs to its file, so an outside fix
	 * lets go of it the same way whoever recorded it.
	 *
	 * #5968: a retired record is set aside (`_released`), and comes back here
	 * when its file holds the recorded bytes again.
	 *
	 * #6541: a record whose import was deleted (`goneImport`) takes the same two
	 * steps at the gate, while the import is still missing: once it is back the
	 * verdict is about this project again. The session read leaves it: it shows
	 * as stale there.
	 *
	 * #6746: at the gate, a record in the committed tree whose own file is
	 * missing is refused for once, whichever session owns it: the tree is what is
	 * committed, and no owner's turn end will show the record. It is never retired
	 * here.
	 *
	 * @returns the retired records, with their owners, so the caller can bring
	 * the persisted record back in line, and the files refused this time.
	 */
	retireInlineBlockersChangedOnDisk(of: {
		sessionId: string | undefined;
		/** The commit gate, and the tree its command commits (#4941). */
		gate?: { inScope: ((filePath: string) => boolean) | undefined };
	}): {
		retired: RetiredBlocker[];
		refused: RefusedBlocker[];
	} {
		const retired: RetiredBlocker[] = [];
		this.restoreReverted();
		const refused = of.gate
			? this.refuseMissingFiles(of.gate.inScope, of.sessionId)
			: [];
		for (const existing of this.getInlineBlockersSnapshot(
			of.gate ? undefined : of,
		)) {
			if (this._ownWritesRunning.has(existing.filePath)) continue;
			const inScope = of.gate?.inScope;
			if (inScope && !inScope(existing.filePath)) continue;
			const change = outsideChangeOf(existing);
			const goneImport =
				change !== "changed" &&
				of.gate &&
				existing.goneImport !== undefined &&
				statFindingPath(existing.goneImport).state === "missing"
					? existing.goneImport
					: undefined;
			if (change !== "changed" && goneImport === undefined) {
				if (change === "fresh" && existing.outsideChangeRefused !== undefined)
					this._pendingInlineBlockers.set(existing.filePath, {
						...existing,
						outsideChangeRefused: undefined,
					});
				continue;
			}
			const seen = goneImport ?? getFileStateHash(existing.filePath);
			if (
				of.gate &&
				!existing.policySuppressed &&
				existing.outsideChangeRefused !== seen
			) {
				this._pendingInlineBlockers.set(existing.filePath, {
					...existing,
					outsideChangeRefused: seen,
				});
				refused.push({
					filePath: existing.filePath,
					goneImport,
					otherSession: !this.ownedBy(existing, of.sessionId),
				});
				continue;
			}
			this._pendingInlineBlockers.delete(existing.filePath);
			if (goneImport === undefined)
				this._released.set(existing.filePath, {
					blocker: {
						...existing,
						analysisAnchor: undefined,
						outsideChangeRefused: undefined,
						stored: undefined,
					},
					told: false,
				});
			retired.push({
				filePath: existing.filePath,
				owner: existing.session ?? this.ctx.turnSession(undefined),
				recordedHash: existing.recordedHash,
			});
			recordDegradationOnce({
				kind: "inline-blocker-file-changed",
				subject: normalizeMapKey(existing.filePath),
				reason:
					goneImport === undefined
						? "the file changed on disk after the verdict read it, so its recorded blocker no longer holds the all-clear or the commit gate (#5932)"
						: "a file it imported was deleted after the verdict, so its recorded blocker no longer holds the commit gate (#6541)",
			});
		}
		return { retired, refused };
	}

	/**
	 * #5968: whether this stored verdict (path + recordedHash) was let go and is
	 * not back. A verdict without a hash never matches (fail closed).
	 */
	wasReleased(filePath: string, recordedHash: string | undefined): boolean {
		if (recordedHash === undefined) return false;
		return this._released.get(filePath)?.blocker.recordedHash === recordedHash;
	}

	/** #5968: a released blocker whose file holds the recorded bytes again is back. */
	private restoreReverted(): void {
		for (const { blocker } of this._released.values()) {
			if (
				blocker.recordedHash === undefined ||
				getFileStateHash(blocker.filePath) !== blocker.recordedHash
			)
				continue;
			this._released.delete(blocker.filePath);
			this._pendingInlineBlockers.set(blocker.filePath, blocker);
		}
	}

	/**
	 * #5968: the files in scope whose blocker was let go unchecked, for the one
	 * commit that names them.
	 */
	takeUntoldReleases(
		inScope: ((filePath: string) => boolean) | undefined,
	): string[] {
		const files: string[] = [];
		for (const release of this._released.values()) {
			const { filePath } = release.blocker;
			if (release.told || (inScope && !inScope(filePath))) continue;
			release.told = true;
			files.push(filePath);
		}
		return files;
	}

	/**
	 * #6746: the gate's step for records whose own file is missing. A deleted file
	 * holds no commit (#5950 B1). Any other is refused for once, with what is
	 * known; the record stays for the answer or the file to come back.
	 */
	private refuseMissingFiles(
		inScope: ((filePath: string) => boolean) | undefined,
		sessionId: string | undefined,
	): RefusedBlocker[] {
		const refused: RefusedBlocker[] = [];
		this.rebuildInlineBlockers((filePath, blocker) => {
			if (statFindingPath(filePath).state !== "missing") return blocker;
			if (blocker.fileGone === "deleted" || blocker.policySuppressed)
				return blocker;
			if (inScope && !inScope(filePath)) return blocker;
			if (blocker.outsideChangeRefused) {
				recordDegradationOnce({
					kind: "inline-blocker-file-changed",
					subject: normalizeMapKey(filePath),
					reason:
						"the file is gone from disk and was not found anywhere else, so its recorded blocker does not hold the commit gate while it is gone (#6746)",
				});
				return blocker;
			}
			const fileGone = blocker.fileGone ?? "unasked";
			refused.push({
				filePath,
				fileGone,
				otherSession: !this.ownedBy(blocker, sessionId),
			});
			return { ...blocker, fileGone, outsideChangeRefused: filePath };
		});
		return refused;
	}

	/**
	 * #5998: one of pi-lens's own writers starts on the file. The returned
	 * release runs once, when it has ended.
	 */
	holdOwnWrite(filePath: string): () => void {
		const running = this._ownWritesRunning;
		running.set(filePath, (running.get(filePath) ?? 0) + 1);
		return () => {
			const left = (running.get(filePath) ?? 1) - 1;
			if (left > 0) running.set(filePath, left);
			else running.delete(filePath);
		};
	}

	/**
	 * #5998: pi-lens's own writer (a formatter, an autofix) replaced the bytes
	 * with hash `beforeSha256` by `after`. No check ran, so nothing was fixed:
	 * the record's binding, when it was those bytes, moves to the new ones, and
	 * the record stays a blocker for the gate, the turn end and the session
	 * read. A binding that was not those bytes does not move: somebody else had
	 * changed the file first, and their change keeps its own rule.
	 *
	 * `rewrite` places the record's rows in the new bytes and says whether the
	 * disposition policy still suppresses them all there; it runs only when the
	 * verdict's own baseline moves. Returns whether that one did, so the caller
	 * moves the anchor with it.
	 */
	followOwnWrite(
		filePath: string,
		beforeSha256: string,
		after: { size: number; sha256: string },
		rewrite: (blocker: {
			diagnostics: readonly Diagnostic[];
			policySuppressed: boolean;
		}) => { diagnostics: Diagnostic[]; policySuppressed: boolean },
	): boolean {
		const existing = this._pendingInlineBlockers.get(filePath);
		// A writer that changed nothing is no write: moving `rewrittenAtMs` for it
		// would refuse the answer of a run that did read these bytes.
		if (!existing || after.sha256 === beforeSha256) return false;
		if (existing.recordedHash !== beforeSha256) return false;
		const { diagnostics, policySuppressed } = rewrite({
			diagnostics: existing.diagnostics ?? [],
			policySuppressed: existing.policySuppressed === true,
		});
		this._pendingInlineBlockers.set(filePath, {
			// A record that holds text only has no row to place.
			...(existing.diagnostics
				? narrowedRecord(existing, diagnostics, this.ctx.projectRoot())
				: existing),
			recordedSize: after.size,
			recordedHash: after.sha256,
			rewrittenAtMs: Date.now(),
			policySuppressed,
		});
		return true;
	}

	/**
	 * #3218 criterion 2: a retirement no turn_end has delivered yet. The
	 * read-only turn_end path uses it to fall through to the composer instead of
	 * returning early, so a `lens_diagnostics` confirmation reaches the agent.
	 */
	hasResolvedBlockerFiles(): boolean {
		return this._resolvedBlockerFilesThisTurn.size > 0;
	}

	/**
	 * #3218 criterion 2: hand the turn-end composer the retired files it can
	 * deliver, and remove exactly those, so a retire is delivered once. An entry
	 * `holdBack` names STAYS for the next turn_end: the composer holds back a
	 * file its own message still lists as unresolved (a retire that landed after
	 * the blockers were snapshotted), because one message must never say both,
	 * and a line that would not fit the message cap (called in list order).
	 * The "… and N more" overflow count rides with a batch that lists files and
	 * is otherwise kept, so a bare tail is never delivered.
	 *
	 * #4921: `of` names the consuming turn session; another session's note
	 * stays for that session's turn end, unseen by `holdBack`.
	 */
	consumeResolvedBlockerFiles(
		holdBack: (entry: ResolvedBlockerFile) => boolean,
		of?: { sessionId: string | undefined },
	): {
		files: ResolvedBlockerFile[];
		dropped: number;
	} {
		const files: ResolvedBlockerFile[] = [];
		const held: ResolvedBlockerFile[] = [];
		for (const entry of this._resolvedBlockerFilesThisTurn.values()) {
			if (of && !this.ownedBy(entry, of.sessionId)) held.push(entry);
			else (holdBack(entry) ? held : files).push(entry);
		}
		// Rebuild, never delete-in-place (see `rebuildInlineBlockers`).
		this._resolvedBlockerFilesThisTurn.clear();
		for (const entry of held) {
			this._resolvedBlockerFilesThisTurn.set(entry.filePath, entry);
		}
		if (files.length === 0) return { files, dropped: 0 };
		const dropped = this._resolvedBlockerFilesDropped;
		this._resolvedBlockerFilesDropped = 0;
		return { files, dropped };
	}

	/**
	 * The inline blockers a reader may show or count: every one but a missing
	 * file's. `clearInlineBlockers` fires only on a later dispatch of the same
	 * path, which a deleted file never gets, so its blocker would re-surface
	 * every turn (#1245), and a deleted file unblocks the commit (#5950 B1,
	 * maintainer, 2026-12-09).
	 *
	 * #6746: such a record is left out, not dropped. A read cannot know whether
	 * the file was moved, so the record waits for the disk change that asks
	 * (`publishGoneBlockedFiles`), and blocks again when its file comes back. One
	 * per path that held a blocker, until `session_start`.
	 *
	 * #5932: only a path that is gone is left out. A stat that fails otherwise
	 * (EACCES) cannot tell gone from present, so the record stays a blocker and
	 * says so; `existsSync` read such a failure as a deletion.
	 *
	 * The map is tiny and reads are bounded (once per turn_end / tool_result), so
	 * the probe cost is negligible.
	 *
	 * #4921: `of` names a turn session, and the snapshot holds only that
	 * session's records: what its turn end may deliver, sweep or re-judge.
	 * Omitted, every record: the commit gate's view, which answers for the
	 * tree whichever session wrote the blocker.
	 */
	getInlineBlockersSnapshot(of?: {
		sessionId: string | undefined;
	}): InlineBlockerRecord[] {
		const present: InlineBlockerRecord[] = [];
		this.rebuildInlineBlockers((filePath, blocker) => {
			const { state } = statFindingPath(filePath);
			if (state === "missing") return blocker;
			if (state === "unknown") recordBlockerFreshnessUnknown(filePath);
			// The file is back: its absence is over, and so is the refusal for it.
			const live =
				blocker.fileGone && state === "present"
					? { ...blocker, fileGone: undefined, outsideChangeRefused: undefined }
					: blocker;
			const { held } = this.aged(live);
			if (held) present.push(held);
			return live;
		});
		return of
			? present.filter((entry) => this.ownedBy(entry, of.sessionId))
			: present;
	}

	/**
	 * Every record, one of a missing file too, and nothing is dropped (#6746).
	 * For a reader inside a disk change: a later publication of the same change
	 * may still carry a missing file's record to where the file went.
	 */
	peekInlineBlockers(): InlineBlockerRecord[] {
		return [...this._pendingInlineBlockers.values()];
	}

	/** Take what the snapshot shows; a missing file's record stays (#6746). */
	consumeInlineBlockers(): InlineBlockerRecord[] {
		const entries = this.getInlineBlockersSnapshot();
		this.rebuildInlineBlockers((_filePath, blocker) =>
			entries.includes(blocker) ? undefined : blocker,
		);
		return entries;
	}
}
