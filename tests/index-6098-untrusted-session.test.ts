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
 * Recurrence guarded: #6098. In an untrusted project nothing told the model
 * or the user that pi's trust answer was why the checks came back silent.
 * The per-surface refusal wording moved to its own file
 * (`a/tests/index-6098-untrusted-refusal.test.ts`, round 3 review F2) so the
 * session that needs the LSP answer runs first in its worker.
 *
 * Does not prove: a real typescript-language-server (the PR body quotes that
 * probe), and a pi CLI process (the SettingsManager is the CLI's own seam).
 */
import { describe, expect, it } from "vitest";
import { UNTRUSTED_PROJECT_NOTICE } from "../clients/project-trust.js";
import { endTurn } from "./support/pi-session-commit-gate.js";
import {
	drive,
	notices,
	SESSION_TIMEOUT_MS,
	sentToModel,
} from "./support/untrusted-session-kit.js";

describe("#6098 an untrusted project says why its checks are off", () => {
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
					// #6102: earlier messages can replay the previous session's
					// notice. New guidance is appended to this prompt's user message;
					// count that message alone so two new copies cannot pass.
					const prompt = resumed.requests[0]
						?.filter((message) => message.role === "user")
						.at(-1);
					expect(JSON.stringify(prompt)).toContain("continue");
					expect(
						JSON.stringify(prompt).split(UNTRUSTED_PROJECT_NOTICE).length - 1,
					).toBe(1);
				} finally {
					await resumed.dispose();
				}
			} finally {
				await first.handle.dispose();
			}
		},
	);
});
