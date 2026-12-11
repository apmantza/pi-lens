/**
 * #6105: a shell write into an unregistered linked worktree of the session's
 * repository is not checked, and the agent is told so, in a project pi has not
 * trusted. `tests/index-6105-outside-root-trusted.test.ts` is the same session
 * in a trusted one.
 *
 * Recurrence guarded: the touch declined the file and asked no server, the
 * language-server runner read its empty list as an answer, and the agent read
 * "✓ clean" for a file that holds an error.
 *
 * Does not prove: that the worktree is checked after a shell write (#2050).
 */
import { expect, it } from "vitest";
import {
	CLEAN_CLAIM,
	drive,
	NOT_CHECKED,
	NOT_STARTED,
	SESSION_TIMEOUT_MS,
} from "./support/outside-root-session-kit.js";

it(
	"untrusted: says nothing checked a shell write into an unregistered worktree (#6105)",
	{ timeout: SESSION_TIMEOUT_MS },
	async () => {
		const run = await drive("untrusted", false);
		try {
			for (const text of [run.first, run.second]) {
				expect(text).toContain(NOT_CHECKED);
				expect(text).not.toMatch(CLEAN_CLAIM);
			}
			// The second result may re-state the first file; neither names a server
			// that failed, because none was asked.
			expect(run.second).not.toContain(NOT_STARTED);
			expect(run.perFile).toContain(NOT_CHECKED.replace("lsp: ", ""));
			expect(run.batch).toContain("0 files confirmed clean, 2 unconfirmed");
			expect(run.batch).toContain(NOT_CHECKED.replace("lsp: ", ""));
			expect(run.firstRow).toMatchObject({
				status: "skipped",
				metadata: { skipReason: "outside-project-root" },
			});
			expect(run.everything).not.toMatch(CLEAN_CLAIM);
			// Four declined reads of one root, one record.
			expect(run.declines.map((row) => row.phase)).toEqual([
				"lsp_capability_skip",
			]);
			expect(run.handle.errors).toEqual([]);
		} finally {
			await run.handle.dispose();
		}
	},
);
