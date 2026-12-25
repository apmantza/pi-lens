import { describe, expect, it } from "vitest";
import { withRealPi } from "../support/real-pi-harness.js";

// The provider's typed exhaustion and the real tool's argument validation are
// process-boundary behavior; a mocked provider cannot certify either path.
// flake-shape: real-process-spawn — real pi must surface provider and tool errors
describe("real pi harness: negative scripts", () => {
	it("surfaces typed provider exhaustion instead of hanging", async () => {
		await withRealPi(
			{ fixture: "scenario-1", script: "short.json" },
			async (pi) => {
				await pi.prompt("first");
				await pi.awaitAssistantTurn();
				await pi.prompt("second");
				const ended = await pi.awaitAssistantTurn();
				expect(JSON.stringify(ended)).toMatch(
					/beyond script|ScriptedProviderError|error/i,
				);
			},
		);
	}, 60_000);

	it("surfaces the real tool's own malformed-argument error", async () => {
		await withRealPi(
			{ fixture: "scenario-3", script: "wrong-arguments.json" },
			async (pi) => {
				await pi.prompt("bad arguments");
				const result = await pi.awaitToolResult("edit");
				expect(JSON.stringify(result)).toMatch(/required|path|argument|error/i);
			},
		);
	}, 60_000);

	// #4909: the diagnostic-provenance hang. A reader that came late was handed
	// the newest event, so the tool result between two assistant turns was lost
	// and the test waited out its whole budget.
	it("hands a late reader every event in order", async () => {
		await withRealPi(
			{ fixture: "scenario-2", script: "script.json" },
			async (pi) => {
				await pi.prompt("activate");
				await expect
					.poll(async () => pi.providerObservations().length, {
						timeout: 15_000,
					})
					.toBe(2);
				await expect
					.poll(
						async () =>
							((await pi.getState()).data as { isStreaming: boolean })
								.isStreaming,
						{ timeout: 15_000 },
					)
					.toBe(false);
				const call = await pi.awaitAssistantTurn();
				expect(JSON.stringify(call)).toContain("pi_lens_activate_tools");
				await pi.awaitToolResult("pi_lens_activate_tools");
				const last = await pi.awaitAssistantTurn();
				expect(JSON.stringify(last)).toContain("fork");
			},
		);
	}, 60_000);

	// #4909: pi refuses a prompt sent while a run is active. The harness dropped
	// that answer, so a scenario went on with a turn that never started.
	it("waits for the active run, and reports a prompt pi refused", async () => {
		await withRealPi(
			{ fixture: "scenario-2", script: "script.json" },
			async (pi) => {
				await pi.prompt("first");
				const second = await pi.prompt("second");
				expect(second).toMatchObject({ success: true });
				await expect(
					Promise.all([pi.prompt("third"), pi.prompt("fourth")]),
				).rejects.toThrow(/refused the prompt/);
			},
		);
	}, 60_000);
});
