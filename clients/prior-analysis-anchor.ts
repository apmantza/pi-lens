/**
 * Where a recorded blocker, and the lines a runner still owes, sit in a file's
 * new bytes. Shared by the next write's carry (`clients/pipeline.ts`, #4484)
 * and a write by pi-lens itself (`clients/own-write-blockers.ts`, #5998).
 */
import { recordDegradationOnce } from "./degradation-ledger.js";
import type { Diagnostic, InconclusiveSources } from "./dispatch/types.js";
import {
	ANY_LINE_TEXT,
	ANY_POSITION,
	type LineKeys,
} from "./finding-identity.js";
import {
	alignLines,
	type AnalysisAnchor,
	boundedAnchor,
	lineReader,
	type LineMap,
	linesOfRanges,
	linesOwedByContent,
	owedContentOf,
	owedRangesAfterDispatch,
	rangesOfLines,
} from "./line-alignment.js";
import { normalizeMapKey } from "./path-utils.js";

/**
 * #4484 round 3: this run's bytes against the anchor of the file's blocker
 * record. `positionOf` maps a recorded blocker's line of the anchor's bytes
 * to this run's (R2): undefined when the line was edited or deleted. Round 4:
 * with no alignment (no anchor, an anchor without hashes, bytes past the
 * caps, or a change past the edit cap) it is {@link ANY_POSITION}, counted
 * once per file. Round 5: so is a blocker whose line no longer holds its own
 * text in the anchor's bytes (`lineHash`: an earlier write without alignment
 * kept it at an older line number). `lineKeys` then admits only an
 * observed finding on a line with the blocker's text; #4509: so is one the
 * record marks `positionStale`. `owed` is the anchor's
 * owed lines per runner, in this run's bytes (R4): remapped ranges with an
 * alignment, otherwise the lines whose text matches an owed line. `next` is
 * the anchor this run's verdict hands on: its own line hashes, and for each
 * runner that reached no verdict and is not still in flight (a collect-later
 * run settles on its own), the lines it analysed for that runner; a run
 * without authorship keeps every earlier owed line too.
 */
export function anchorToPriorAnalysis(
	prior: AnalysisAnchor | undefined,
	fileContent: string | undefined,
	fileBytes: Buffer | undefined,
	filePath: string,
) {
	const lines = fileContent === undefined ? undefined : lineReader(fileContent);
	let hashes: Uint32Array | undefined | null = null;
	const currentHashes = (): Uint32Array | undefined => {
		// The inline blocker baseline's own cap.
		hashes ??=
			fileBytes !== undefined && fileBytes.byteLength <= 2 * 1024 * 1024
				? lines?.all()
				: undefined;
		return hashes ?? undefined;
	};
	const lineCount = () => lines?.count ?? 0;
	// One line's text in these bytes (undefined: unread).
	const textAt = (line: number): string | undefined => lines?.textAt(line);
	let lineMap: LineMap | undefined | null = null;
	const alignment = (): LineMap | undefined => {
		if (lineMap === null) {
			const now = currentHashes();
			lineMap =
				prior?.lineHashes && now
					? alignLines(prior.lineHashes, now)
					: undefined;
		}
		return lineMap;
	};
	// #6918: is this line one the prior bytes already held, unchanged? With no
	// alignment nobody can tell.
	let keptLines: Set<number | undefined> | undefined;
	const isKeptLine = (line: number): boolean | undefined => {
		const map = alignment();
		if (!map) return undefined;
		keptLines ??= new Set(
			Array.from(prior?.lineHashes ?? [], (_, i) => map(i + 1)),
		);
		return keptLines.has(line);
	};
	const unplaced = () =>
		recordDegradationOnce({
			kind: "blocker-position-unaligned",
			subject: normalizeMapKey(filePath),
			reason:
				"a recorded blocker could not be placed in the write's bytes (no alignment, or its line no longer holds its text); it matches its identity only on a line with its own text, and owed lines are matched by content (#4484)",
		});
	const positionOf = (d: {
		line: number;
		lineHash?: number | undefined;
		positionStale?: true | undefined;
	}): number | undefined | typeof ANY_POSITION => {
		const map = alignment();
		// #4509 (N3): a recorded stale entry is never placed by its old number.
		const placed =
			d.positionStale !== true &&
			(d.lineHash === undefined ||
				prior?.lineHashes?.[d.line - 1] === d.lineHash);
		if (map && placed) return map(d.line);
		unplaced();
		return ANY_POSITION;
	};
	// A side without a line or a hash, also past the caps, matches any text.
	const lineKeys: LineKeys<Diagnostic> = {
		prior: (d) => d.lineHash ?? ANY_LINE_TEXT,
		observed: (d) =>
			(d.line === undefined ? undefined : lines?.hashAt(d.line)) ??
			ANY_LINE_TEXT,
	};
	const owed = new Map<string, { start: number; end: number }[]>();
	const owe = (runnerId: string, ranges: { start: number; end: number }[]) => {
		if (ranges.length > 0) owed.set(runnerId, ranges);
	};
	for (const [runnerId, ranges] of prior?.owedRanges ?? []) {
		const map = alignment();
		if (!map) {
			unplaced();
			owe(
				runnerId,
				linesOwedByContent(
					owedContentOf(ranges, prior?.lineHashes),
					currentHashes(),
					lineCount(),
					textAt,
				),
			);
			continue;
		}
		owe(
			runnerId,
			rangesOfLines(
				linesOfRanges(ranges).flatMap((line) => {
					const at = map(line);
					return at === undefined ? [] : [at];
				}),
			),
		);
	}
	for (const [runnerId, content] of prior?.owedContent ?? [])
		owe(
			runnerId,
			linesOwedByContent(content, currentHashes(), lineCount(), textAt),
		);
	return {
		positionOf,
		isKeptLine,
		lineKeys,
		lines,
		owed,
		next(
			sources: InconclusiveSources | undefined,
			modifiedRanges: { start: number; end: number }[] | undefined,
			delivers: boolean,
			editScoped: readonly string[] | undefined,
		): AnalysisAnchor | undefined {
			const lineHashes = currentHashes();
			const owedRanges = owedRangesAfterDispatch({
				delivers,
				noVerdict: sources?.runnerIds ?? [],
				editScoped,
				collectLater: sources?.collectLaterRunnerIds ?? [],
				modifiedRanges,
				owed,
				lineCount,
			});
			if (lineHashes === undefined && owedRanges.size === 0) return undefined;
			return boundedAnchor(lineHashes, owedRanges);
		},
	};
}
