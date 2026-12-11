/**
 * #6105: the session of `tests/index-6105-outside-root-untrusted.test.ts` in a
 * trusted project. The controls show that the server reports the planted error
 * for every file it is asked about: one in the session's checkout, and one in
 * the same worktree once the write tool has registered it. So the shell-written
 * files hold an error nobody asked about, and the agent must not read clean.
 *
 * Recurrence guarded: #6105, "✓ clean" for a file that holds an error.
 */
import { expect, it } from "vitest";
import {
	CLEAN_CLAIM,
	drive,
	NOT_CHECKED,
	NOT_STARTED,
	PLANTED_ERROR,
	SESSION_TIMEOUT_MS,
} from "./support/outside-root-session-kit.js";

it(
	"trusted: says nothing checked a shell write into an unregistered worktree (#6105)",
	{ timeout: SESSION_TIMEOUT_MS },
	async () => {
		const run = await drive("trusted", true);
		try {
			expect(run.inside).toContain(PLANTED_ERROR);
			expect(run.written).toContain(PLANTED_ERROR);
			for (const text of [run.first, run.second]) {
				expect(text).toContain(NOT_CHECKED);
				expect(text).not.toMatch(CLEAN_CLAIM);
				expect(text).not.toContain(NOT_STARTED);
			}
			expect(run.everything).not.toMatch(CLEAN_CLAIM);
			expect(run.firstRow).toMatchObject({
				status: "skipped",
				metadata: { skipReason: "outside-project-root" },
			});
			expect(run.declines.map((row) => row.phase)).toEqual([
				"lsp_capability_skip",
			]);
			expect(run.handle.errors).toEqual([]);
		} finally {
			await run.handle.dispose();
		}
	},
);
