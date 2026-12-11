// flake-shape: real-process-spawn — the trusted control starts the shared fake LSP server over a real stdio wire; the untrusted cases refuse before any spawn.
/**
 * #6098: in a project pi has not trusted, every surface says so, and the user
 * and the model are told once per session.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession` whose
 * `SettingsManager` carries the host's trust answer (`projectTrusted: false`
 * is what a headless `pi --mode rpc` run without `--approve` has), a scripted
 * model, and a real `edit`. The project's `json` server is a command
 * override to the shared fake server: trusted, pi-lens admits it and the edit
 * returns its finding; untrusted, the override is refused and so is the
 * catalog server behind it, without a spawn.
 *
 * Recurrence guarded: #6098. In an untrusted project the edit result, the
 * `lens_diagnostics` per-file and sweep answers and the footer all read "it
 * could not be started, or was still starting", and nothing told the model or
 * the user that pi's trust answer was the reason.
 *
 * Does not prove: a real typescript-language-server (the PR body quotes that
 * probe), and a pi CLI process (the SettingsManager is the CLI's own seam).
 */
import { describe, expect, it } from "vitest";
import { UNTRUSTED_PROJECT_NOTICE } from "../clients/project-trust.js";
import { endTurn } from "./support/pi-session-commit-gate.js";
import {
	drive,
	FAKE_FINDING,
	NOTICE_ROW,
	notices,
	REFUSED,
	SESSION_TIMEOUT_MS,
	sentToModel,
	STALE_WORDING,
} from "./support/untrusted-session-kit.js";

describe("#6098 an untrusted project says why its checks are off", () => {
	it(
		"names the refusal on every surface",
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

	// The model's copy rides the first request's context message; later
	// requests of the same session do not repeat it.
	async function toldOnce(startupMode: "full" | "quick") {
		const run = await drive(`notice-${startupMode}`, {
			trusted: false,
			startupMode,
		});
		try {
			expect(notices(run.handle)).toHaveLength(1);
			expect(notices(run.handle)[0]?.type).toBe("warning");
			expect(sentToModel(run.handle, UNTRUSTED_PROJECT_NOTICE)).toBe(1);
			expect(JSON.stringify(run.handle.requests[0])).toContain(
				UNTRUSTED_PROJECT_NOTICE,
			);
			// A full start renders the notice beside the orientation, so the
			// orientation is not displaced.
			if (startupMode === "full")
				expect(JSON.stringify(run.handle.requests[0])).toContain(
					"pi-lens active",
				);
		} finally {
			await run.handle.dispose();
		}
	}

	it("full start: told once", { timeout: SESSION_TIMEOUT_MS }, () =>
		toldOnce("full"),
	);

	it("quick start: told once", { timeout: SESSION_TIMEOUT_MS }, () =>
		toldOnce("quick"),
	);

	it(
		"tells a new session once, after /new",
		{ timeout: SESSION_TIMEOUT_MS },
		async () => {
			const first = await drive("notice-new", { trusted: false });
			try {
				expect(notices(first.handle)).toHaveLength(1);
				const next = await first.handle.restart({ reason: "new" }, [
					endTurn("ready"),
				]);
				try {
					await next.prompt("again");
					expect(notices(next)).toHaveLength(2);
					expect(sentToModel(next, UNTRUSTED_PROJECT_NOTICE)).toBe(1);
				} finally {
					await next.dispose();
				}
			} finally {
				await first.handle.dispose();
			}
		},
	);

	it(
		"tells a resumed session once",
		{ timeout: SESSION_TIMEOUT_MS },
		async () => {
			const first = await drive("notice-resume", { trusted: false });
			try {
				const file = first.handle.sessionFile();
				expect(file).toBeDefined();
				const resumed = await first.handle.restart(
					{ reason: "resume", sessionFile: file as string },
					[endTurn("back")],
				);
				try {
					await resumed.prompt("continue");
					expect(notices(resumed)).toHaveLength(2);
					// The first request of the resumed session carries its own start's
					// copy once; the transcript it replays may hold the first
					// session's, which the model already had.
					expect(
						JSON.stringify(resumed.requests[0]).split(UNTRUSTED_PROJECT_NOTICE)
							.length - 1,
					).toBeGreaterThanOrEqual(1);
					expect(
						sentToModel(resumed, UNTRUSTED_PROJECT_NOTICE),
					).toBeLessThanOrEqual(2);
				} finally {
					await resumed.dispose();
				}
			} finally {
				await first.handle.dispose();
			}
		},
	);
});
