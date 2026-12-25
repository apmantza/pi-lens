/**
 * #6560: a recorded blocker whose file did not change while an import of it
 * did.
 *
 * A type-aware linter reads what the file imports, so its verdict can stop
 * being true without one byte of the file moving. Nothing asked again: a write
 * checks the edited file only, and `sweepInlineBlockerFreshness` looks at
 * imports for a record that is all language-server rows. The blocker then held
 * the commit gate until somebody rewrote its file.
 *
 * At turn end, before the late-runner drain, each such record's rows are marked
 * "not checked" and their own runners run again over the unchanged file. The
 * drain settles the answers as it settles any late runner's: a run that no
 * longer reports a row retires it, a run that does confirms it, and a run that
 * fails leaves it a blocker that reads "not checked". An import change alone
 * never retires anything.
 *
 * The record does not say which rule reads imports, so every runner's row is
 * asked, a `no-debugger` too: one bounded run per import change.
 */

import { classifyAnalysisRoot } from "./analysis-root.js";
import { createImportDriftCheck } from "./blocker-freshness.js";
import {
	type InlineBlockerRecord,
	importReaderOf,
	outsideChangeOf,
} from "./blocker-ledger.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { whenRunnersSettle } from "./dispatch/pending-runner-findings.js";
import type { Diagnostic, PiAgentAPI } from "./dispatch/types.js";
import type { GenerationHandle } from "./generation-guard.js";
import { logLatency } from "./latency-logger.js";
import { rangesOfLines } from "./line-alignment.js";
import { normalizeMapKey } from "./path-utils.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";

/**
 * Linter runs one turn end may start. The rest wait for the next turn end, the
 * longest unchecked first. Well under the pending store's cap of 50, which
 * evicts the oldest answer.
 */
export const MAX_IMPORT_RECHECK_RUNS = 8;

/**
 * How long a turn end may wait for the answers: half its wall budget. A slower
 * answer settles at a later turn end or at the commit gate.
 */
export const IMPORT_RECHECK_WAIT_MS = 1_500;

/** When the record's rows last had an answer about the imports. */
function checkedAtMs(record: InlineBlockerRecord): number {
	return Math.max(record.recordedAtMs ?? 0, record.importsCheckedAtMs ?? 0);
}

/** The runners to ask again, each with its recorded rows. */
function rowsByRunner(rows: readonly Diagnostic[]): Map<string, Diagnostic[]> {
	const byRunner = new Map<string, Diagnostic[]>();
	for (const row of rows) {
		const runnerId = importReaderOf(row)?.runnerId;
		if (runnerId === undefined) continue;
		const owned = byRunner.get(runnerId);
		if (owned) owned.push(row);
		else byRunner.set(runnerId, [row]);
	}
	return byRunner;
}

/** The recorded lines, or undefined (the whole file) when a row has none. */
function recordedRanges(rows: readonly Diagnostic[]) {
	const lines = rows.flatMap((d) =>
		d.line === undefined || d.positionStale ? [] : [d.line],
	);
	return lines.length === rows.length ? rangesOfLines(lines) : undefined;
}

interface RecheckOptions {
	pi: PiAgentAPI;
	/** The turn session whose records this turn end judges. */
	sessionId: string | undefined;
	/** The session the drain delivers to. */
	deliverySessionId: string;
	sessionGeneration: GenerationHandle;
}

/** Start the runners of `rows` over `filePath`; which of them will answer. */
async function recheck(
	filePath: string,
	cwd: string,
	rows: ReadonlyMap<string, readonly Diagnostic[]>,
	options: RecheckOptions,
): Promise<string[]> {
	const { mode, root } = classifyAnalysisRoot(filePath, cwd);
	if (mode === "none") return [];
	const { recheckRecordedRunners } = await import("./dispatch/integration.js");
	return recheckRecordedRunners(
		filePath,
		mode === "session" ? cwd : (root ?? cwd),
		options.pi,
		{
			runnerIds: new Set(rows.keys()),
			ranges: recordedRanges([...rows.values()].flat()),
			analysisRootMode: mode,
			sessionGeneration: options.sessionGeneration,
			sessionId: options.deliverySessionId,
		},
	);
}

/**
 * Re-check this session's recorded blockers whose imports changed, and wait
 * for the answers. The caller bounds the wait; an answer that comes later is
 * still delivered. See the module doc.
 */
export async function recheckBlockersOfChangedImports(
	runtime: RuntimeCoordinator,
	cwd: string,
	options: RecheckOptions,
): Promise<void> {
	const startedAt = Date.now();
	const candidates = runtime.blockers
		.getInlineBlockersSnapshot({ sessionId: options.sessionId })
		.filter(
			(record) =>
				!record.stale &&
				!record.policySuppressed &&
				record.recordedAtMs !== undefined &&
				rowsByRunner(record.diagnostics ?? []).size > 0,
		)
		.sort((a, b) => checkedAtMs(a) - checkedAtMs(b));
	if (candidates.length === 0) return;

	const importChanged = createImportDriftCheck(runtime, cwd);
	const started: { filePath: string; runnerId: string }[] = [];
	let runs = 0;
	let files = 0;
	let waiting = 0;
	let notStarted = 0;
	for (const record of candidates) {
		const { filePath } = record;
		// A file whose own bytes changed has its own rules (the sweep, the gate).
		if (outsideChangeOf(record) !== "fresh") continue;
		if (!(await importChanged(filePath, checkedAtMs(record)))) continue;
		const rows = rowsByRunner(record.diagnostics ?? []);
		const runnerIds = new Set(rows.keys());
		files += 1;
		if (runs + runnerIds.size > MAX_IMPORT_RECHECK_RUNS) {
			waiting += runnerIds.size;
			runtime.blockers.markImportsChanged(filePath, { running: runnerIds });
			continue;
		}
		runs += runnerIds.size;
		runtime.blockers.markImportsChanged(filePath, {
			running: runnerIds,
			checkedAtMs: Date.now(),
		});
		let running: string[] = [];
		try {
			running = await recheck(filePath, cwd, rows, options);
		} catch (error) {
			// Fail closed: the rows stay blockers and read "not checked".
			recordDegradationOnce({
				kind: "blocker-import-recheck-failed",
				subject: normalizeMapKey(filePath),
				reason: `the check after an import change did not start: ${String(error).slice(0, 200)}`,
			});
		}
		for (const runnerId of runnerIds) {
			if (running.includes(runnerId)) started.push({ filePath, runnerId });
			else {
				notStarted += 1;
				runtime.blockers.endRecheckWithoutVerdict(filePath, runnerId);
			}
		}
	}
	if (files === 0) return;
	await whenRunnersSettle(started);
	logLatency({
		type: "phase",
		toolName: "turn_end",
		filePath: cwd,
		phase: "blocker_import_recheck",
		durationMs: Date.now() - startedAt,
		metadata: { files, runs: started.length, waiting, notStarted },
	});
}
