/**
 * The turn-end MADGE lane (#6165): circular imports among the files whose
 * imports this turn changed.
 *
 * Off by default (#766): it tells the agent nothing. It writes debug output
 * and one row; the circular dependencies a user reads come from the
 * session-start `madge` cache through `lens_diagnostics`. Enabled with
 * `--lens-turn-end-madge` / `turnEnd.madge.enabled=true`.
 */

import { fromTurnStateKey } from "../../cache-manager.js";
import { bounded } from "../../deadline-utils.js";
import type { DependencyChecker } from "../../dependency-checker.js";
import { HOOK_WALL_BUDGET_MS } from "../../hook-budgets.js";
import { logScanRow, type ProjectScanTurn } from "../project-scan.js";

export async function checkTurnEndCircularImports(
	turn: ProjectScanTurn,
	depChecker: DependencyChecker,
	/** Whose worklist names the changed files; undefined for the envelope's. */
	turnStateSessionId: string | undefined,
	getFlag: (name: string) => unknown,
): Promise<void> {
	const { cwd, dbg } = turn;
	const startedAt = Date.now();
	// A ~0ms entry with no metadata is indistinguishable from "ran and was
	// fast" when re-analyzing the #766 tail, so the skipped case is marked.
	let row: Record<string, unknown> = { skipped: true };
	if (
		!turn.storedLateOnly &&
		getFlag("lens-turn-end-madge") &&
		!(await turn.admission.refusal("madge", cwd)) &&
		(await bounded(depChecker.ensureAvailable(cwd), {
			ms: HOOK_WALL_BUDGET_MS.turn_end,
			signal: turn.signal,
			hook: "turn_end",
			label: "madge.ensureAvailable",
		}))
	) {
		const files = turn.cacheManager.getFilesForMadge(cwd, turnStateSessionId);
		if (files.length > 0) {
			dbg(`turn_end: madge checking ${files.length} file(s) for circular deps`);
			// Checked concurrently (bounded) rather than one `await` per file: the
			// shared circular-dep state update is folded inside checkFilesBatch so
			// concurrent spawns can't clobber each other (#766).
			const absolute = files.map((file) => fromTurnStateKey(cwd, file));
			const batch = await depChecker.checkFilesBatch(absolute, cwd);
			row = batch.stats;
			for (const file of files) {
				const result = batch.results.get(fromTurnStateKey(cwd, file));
				if (!result?.hasCircular || result.circular.length === 0) continue;
				dbg(
					`turn_end: circular dependency note for ${file} (suppressed in blockers-only mode)`,
				);
			}
		}
	}
	logScanRow("madge", cwd, startedAt, row);
}
