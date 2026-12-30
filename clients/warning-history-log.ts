/**
 * The one writer behind the per-project warning history files
 * (`actionable-warnings.jsonl`, `code-quality-warnings.jsonl`): queued writes,
 * secret redaction, rotation to `<file>.1` and the exit flush all belong to
 * `createNdjsonLogger`.
 *
 * The path is lazy, like `diagnostic-logger.ts`, because it depends on the
 * project: one logger serves every project, and the logger bounds its per-path
 * state itself.
 */
import { getMaxLogSizeMB } from "./log-rotation-limits.js";
import { createNdjsonLogger } from "./ndjson-logger.js";

let targetPath = "";
const writer = createNdjsonLogger({
	filePath: () => targetPath,
	maxBytes: getMaxLogSizeMB() * 1024 * 1024,
});

/** Queue one line per row for `historyPath`. No rows, no write. */
export function appendWarningHistory(
	historyPath: string,
	rows: readonly object[],
): void {
	// `append` resolves the path before it returns, so no other call can move it.
	targetPath = historyPath;
	for (const row of rows) writer.append(JSON.stringify(row));
}
