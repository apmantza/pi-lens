/**
 * #6603: a settled run of one tool never retires a recorded blocker that
 * another tool still reports (`restatedBy`).
 *
 * Recurrence it prevents: the server's late, silent answer retiring its own
 * row while the linter still reported the problem.
 */
import { describe, expect, it } from "vitest";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import { inlineBlockerSourceOf } from "../../clients/inline-blocker-fields.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";

describe("#6603: a settled run and a restated blocker", () => {
	const row: Diagnostic = {
		id: "typescript:7027:1",
		message: "Unreachable code detected.",
		filePath: "/p/a.ts",
		line: 1,
		severity: "error",
		semantic: "blocking",
		tool: "lsp",
		runnerId: "lsp",
		serverId: "typescript",
		rule: "typescript:7027",
	};
	const settleSilent = (diagnostics: Diagnostic[]) => {
		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(
			"/p/a.ts",
			"STOP",
			1,
			["lsp"],
			[1],
			{ size: 1, sha256: "h" },
			diagnostics,
			undefined,
			1,
		);
		return runtime.blockers.retireUnobservedRunnerBlockers("/p/a.ts", {
			serverId: "typescript",
			observed: [],
			markedAtMs: 2,
			sha256: "h",
		});
	};

	it("retires the server's silent row, and keeps one the linter restates", () => {
		expect(settleSilent([row])).toBe(1);
		expect(settleSilent([{ ...row, restatedBy: { runnerId: "eslint" } }])).toBe(
			0,
		);
	});

	it("keeps a restated row when the server's own check reads clean", () => {
		const restated = { ...row, restatedBy: { runnerId: "eslint" } };
		const retire = (d: Diagnostic) => {
			const runtime = new RuntimeCoordinator();
			const source = inlineBlockerSourceOf(d);
			runtime.blockers.recordInlineBlockers(
				"/p/a.ts",
				"STOP",
				1,
				[source],
				[1],
				{ size: 1, sha256: "h" },
				[d],
			);
			return runtime.blockers.retireInlineBlockerOnConfirmedClean(
				"/p/a.ts",
				undefined,
				[source],
			);
		};
		expect(retire(row)).toBe(true);
		expect(retire(restated)).toBe(false);
	});
});
