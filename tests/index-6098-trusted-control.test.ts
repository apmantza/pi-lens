// flake-shape: real-process-spawn — the trusted control starts the shared fake LSP server over a real stdio wire.
/**
 * #6098 control: the project of `tests/index-6098-untrusted-session.test.ts`,
 * once pi trusts it, returns the server's real finding and no trust wording.
 * Without it the untrusted file would pass for a project whose checks never
 * worked. Own file: see `tests/support/untrusted-session-kit.ts`.
 *
 * Recurrence guarded: #6098, a refusal wording that leaks into a trusted run.
 */
import { describe, expect, it } from "vitest";
import {
	drive,
	FAKE_FINDING,
	notices,
	REFUSED,
	SESSION_TIMEOUT_MS,
	sentToModel,
} from "./support/untrusted-session-kit.js";

describe("#6098 the same project, trusted", () => {
	it(
		"returns the real finding for the same project once pi trusts it",
		{ timeout: SESSION_TIMEOUT_MS },
		async () => {
			const run = await drive("trusted-control", { trusted: true });
			try {
				expect(run.edit).toContain(FAKE_FINDING);
				expect(run.perFile).toContain(FAKE_FINDING);
				for (const text of [run.edit, run.perFile, run.sweep]) {
					expect(text).not.toContain(REFUSED);
					expect(text).not.toContain("not trusted");
				}
				expect(notices(run.handle)).toEqual([]);
				expect(sentToModel(run.handle, "has not trusted this project")).toBe(0);
			} finally {
				await run.handle.dispose();
			}
		},
	);
});
