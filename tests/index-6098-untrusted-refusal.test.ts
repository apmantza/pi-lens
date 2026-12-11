// flake-shape: real-process-spawn — the untrusted cases refuse before any spawn; the kit's fixture project drives the same fake server the trusted control starts.
/**
 * #6098 round 3 (review F2): the core refusal case, moved out of
 * `tests/index-6098-untrusted-session.test.ts` into its own file, like the
 * trusted control. A second session in one worker process starts the catalog
 * server instead of the project's command override (the harness shape below),
 * so every tier-2 #6098 file must run the session that needs its LSP answer
 * FIRST in its worker; see `tests/support/untrusted-session-kit.ts`.
 *
 * Recurrence guarded: #6098, an untrusted refusal that read as "it could not
 * be started, or was still starting" on every surface.
 */
import { describe, expect, it } from "vitest";
import {
	drive,
	FAKE_FINDING,
	NOTICE_ROW,
	REFUSED,
	SESSION_TIMEOUT_MS,
	STALE_WORDING,
} from "./support/untrusted-session-kit.js";

describe("#6098 an untrusted project names the refusal on every surface", () => {
	it(
		"names the refusal on the edit, the per-file answer and both sweeps",
		{ timeout: SESSION_TIMEOUT_MS },
		async () => {
			const run = await drive("untrusted-full", { trusted: false });
			try {
				// The first edit's coverage notice states the lsp row's own cause.
				expect(run.edit).toContain(NOTICE_ROW);
				expect(run.edit).not.toContain(FAKE_FINDING);
				expect(run.perFile).toContain(REFUSED);
				expect(run.sweep).toContain(REFUSED);
				// A denial is not retried: the sweep does not suggest it.
				expect(run.sweep).not.toContain("re-run mode=full to retry");
				// A refusal is not retried and not remembered as a cold server: each
				// sweep makes one warm-up attempt of its own and states the cause
				// again, where a cached skip would read "could not be started".
				expect(run.secondSweep).toContain(REFUSED);
				expect(run.secondSweep).not.toContain(STALE_WORDING);
				const warmups = (await run.handle.latencyRows()).rows.filter(
					(row) => row.phase === "lsp_sweep_warmup_start",
				);
				expect(
					warmups.map((row) => (row.metadata as { attempt?: number }).attempt),
				).toEqual([1, 1]);
				for (const text of [run.edit, run.perFile, run.sweep])
					expect(text).not.toContain(STALE_WORDING);
				expect(run.handle.errors).toEqual([]);
			} finally {
				await run.handle.dispose();
			}
		},
	);
});
