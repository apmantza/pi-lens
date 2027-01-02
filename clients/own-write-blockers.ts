/**
 * #5998: a write by pi-lens itself proves nothing was fixed, so it ends no
 * blocker. Each pi-lens writer whose file no dispatch checks afterwards takes
 * the hold below around its write, and the file's record moves with the bytes.
 */
import * as nodeFs from "node:fs";
import { hashContentBytes } from "./content-stamp.js";
import type { Diagnostic } from "./dispatch/types.js";
import { applyInlineBlockerPolicy } from "./inline-blocker-dispositions.js";
import { isCrossFileBlocker } from "./inline-blocker-fields.js";
import { anchorToPriorAnalysis } from "./prior-analysis-anchor.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import { rootForFile } from "./session-owner.js";

/**
 * #5998: a hold on the blocker records of the file a pi-lens writer is about to
 * rewrite. It is taken once the writer has the file to itself, right before its
 * first byte; the returned settle runs once that writer has ended, with
 * `wrote` false when it refused to write. Until then the records stay. A
 * package-wide fixer may rewrite any file that holds a record, so `packageWide`
 * holds them all.
 */
export type OwnWriteHold = (
	filePath: string,
	packageWide?: boolean,
) => (wrote?: boolean) => void;

/**
 * #5998: the {@link OwnWriteHold} over `runtime`'s records: the bytes before
 * and after the write, compared by hash, and each row placed in the new bytes
 * as the next write's carry places it. A row with no place there (the writer
 * changed its own line) is marked `positionStale` and keeps its older number.
 */
export function holdBlockersOverOwnWrite(
	runtime: RuntimeCoordinator,
): OwnWriteHold {
	return (filePath, packageWide = false) => {
		const held = new Map<
			string,
			{ release: () => void; before: string | undefined }
		>();
		const files = packageWide
			? [
					filePath,
					...runtime.blockers
						.getInlineBlockersSnapshot()
						.map((r) => r.filePath),
				]
			: [filePath];
		for (const file of files) {
			if (held.has(file)) continue;
			const bytes = readBytesIfPresent(file);
			held.set(file, {
				release: runtime.blockers.holdOwnWrite(file),
				// Read with no record too: the dispatch may record one over these
				// bytes while a formatter that outlived its bound still runs.
				before: bytes && hashContentBytes(bytes),
			});
		}
		return (wrote = true) => {
			for (const [file, { release, before }] of held) {
				release();
				if (
					!wrote ||
					before === undefined ||
					!runtime.blockers.hasInlineBlocker(file)
				)
					continue;
				const bytes = readBytesIfPresent(file);
				if (bytes) followOwnWrite(runtime, file, before, bytes);
			}
		};
	};
}

/** A file's bytes; undefined when it cannot be read, which moves no record. */
function readBytesIfPresent(filePath: string): Buffer | undefined {
	try {
		return nodeFs.readFileSync(filePath);
	} catch {
		// none: a deleted file is the snapshot's reconcile (#1245), and one that
		// cannot be read keeps the recorded baseline and its own rule.
		return undefined;
	}
}

function followOwnWrite(
	runtime: RuntimeCoordinator,
	filePath: string,
	beforeSha256: string,
	bytes: Buffer,
): void {
	const root = rootForFile(filePath, runtime.projectRoot);
	const anchoring = anchorToPriorAnalysis(
		runtime.blockers.getAnalysisAnchor(filePath),
		bytes.toString("utf-8"),
		bytes,
		filePath,
	);
	const place = (d: Diagnostic): Diagnostic => {
		if (d.line === undefined || isCrossFileBlocker(d, filePath, root)) return d;
		const at = anchoring.positionOf({
			line: d.line,
			lineHash: d.lineHash,
			positionStale: d.positionStale,
		});
		return typeof at === "number"
			? { ...d, line: at }
			: { ...d, positionStale: true };
	};
	const moved = runtime.blockers.followOwnWrite(
		filePath,
		beforeSha256,
		{ size: bytes.byteLength, sha256: hashContentBytes(bytes) },
		(blocker) => {
			const diagnostics = blocker.diagnostics.map(place);
			return {
				diagnostics,
				// The policy judged the old bytes, and its anchors read the file.
				policySuppressed:
					blocker.policySuppressed &&
					applyInlineBlockerPolicy({ filePath, summary: "", diagnostics }, root)
						.body === undefined,
			};
		},
	);
	// Every owed line stays owed, at its place in the new bytes.
	if (moved)
		runtime.blockers.setAnalysisAnchor(
			filePath,
			anchoring.next(undefined, undefined, false, undefined),
		);
}
