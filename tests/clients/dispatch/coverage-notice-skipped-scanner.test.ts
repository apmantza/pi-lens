/**
 * #6895: a subagent child or an over-budget session starts no auxiliary
 * scanner, and the write read `clean` with nothing said. The reply names the
 * scanners left out of this file, and no write of it reads clean.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	clearCoverageNoticeState,
	clearLatencyReports,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import type {
	RunnerGroup,
	RunnerResult,
} from "../../../clients/dispatch/types.js";
import {
	_resetLspBudgetDecisionForTests,
	checkCrossProcessLspBudget,
} from "../../../clients/lsp-budget.js";
import { _resetSubagentModeForTests } from "../../../clients/subagent-mode.js";
import { asRunner } from "../../support/runner-double.js";
import { withEnv } from "../../support/with-env.js";

const ANSWERED: RunnerResult = {
	status: "succeeded",
	diagnostics: [],
	semantic: "none",
};
const NOT_RUN = "not run (a subagent process)";

describe("coverage notice and a scanner the session leaves out", () => {
	let registry: RunnerRegistry;

	const push = (
		file = "src.ts",
		flags: Record<string, boolean> = {},
		runnerIds = ["lsp"],
		blockingOnly = false,
	) => {
		const groups: RunnerGroup[] = [{ mode: "all", runnerIds }];
		return dispatchForFile(
			createDispatchContext(
				file,
				"/project",
				{ getFlag: (flag) => flags[flag] ?? false },
				new FactStore(),
				blockingOnly,
			),
			groups,
			registry,
		);
	};
	let restoreEnv: (() => void) | undefined;
	const asSubagent = async <T>(body: () => Promise<T>): Promise<T> => {
		restoreEnv = withEnv({
			PI_SUBAGENT_CHILD: "1",
			PI_LENS_SUBAGENT_FULL: undefined,
		});
		_resetSubagentModeForTests();
		return body();
	};

	beforeEach(() => {
		registry = new RunnerRegistry();
		for (const id of ["lsp", "ast-grep-napi"])
			registry.register(
				asRunner({
					id,
					appliesTo: ["jsts"],
					priority: 4,
					run: async (): Promise<RunnerResult> => ANSWERED,
				}),
			);
		clearCoverageNoticeState();
		clearLatencyReports();
	});
	afterEach(() => {
		restoreEnv?.();
		restoreEnv = undefined;
		_resetSubagentModeForTests();
		_resetLspBudgetDecisionForTests();
	});

	it("names the skipped scanners once and reads clean on no write", async () => {
		const [first, second] = await asSubagent(async () => [
			await push(),
			await push(),
		]);

		expect(first.verdict).toMatchObject({
			checked: false,
			reason: `opengrep, ast-grep, typos ${NOT_RUN}`,
		});
		expect(first.output).toContain("not a clean result");
		expect(second.verdict).toMatchObject({ checked: false });
		expect(second.output).not.toContain("not a clean result");
	});

	it("names them for a session over the language-server budget", async () => {
		restoreEnv = withEnv({ PI_LENS_LSP_BUDGET_CEILING: "1" });
		await checkCrossProcessLspBudget({
			registry: [
				{
					pid: 1,
					heartbeatAt: new Date().toISOString(),
					rssBytes: 0,
					lspChildren: [{ pid: 2 }],
				} as never,
			],
			isPidAlive: () => true,
		});

		const result = await push();

		expect(result.output).toContain(
			"opengrep, ast-grep, typos not run (too many language servers on this machine)",
		);
	});

	it("names only scanners that would have run for the file", async () => {
		await asSubagent(async () => {
			const off = await push("src.ts", { "no-opengrep": true });
			expect(off.verdict).toMatchObject({
				reason: `ast-grep, typos ${NOT_RUN}`,
			});
			const testFile = await push("src.test.ts");
			expect(testFile.verdict).toMatchObject({
				reason: `opengrep, typos ${NOT_RUN}`,
			});
			const full = await push("src.ts", {}, ["lsp", "ast-grep-napi"]);
			expect(full.verdict).toMatchObject({
				reason: `opengrep, typos ${NOT_RUN}`,
			});
			const errorsOnly = await push(
				"src.ts",
				{},
				["lsp", "ast-grep-napi"],
				true,
			);
			expect(errorsOnly.verdict).toMatchObject({
				reason: `opengrep, ast-grep warning rules, typos ${NOT_RUN}`,
			});
		});
	});

	it("prints the scanners before the reason the file already waits on", async () => {
		registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: "lsp",
				appliesTo: ["jsts"],
				priority: 4,
				run: async (): Promise<RunnerResult> => ({
					...ANSWERED,
					status: "skipped",
					skipReason: "trust-refused",
				}),
			}),
		);

		const { verdict } = await asSubagent(() => push());

		const waiting = verdict.checked ? undefined : verdict.waiting;
		expect(waiting).toBeTruthy();
		expect(verdict).toMatchObject({
			reason: `opengrep, ast-grep, typos ${NOT_RUN}; ${waiting}`,
		});
	});

	it("says nothing in a full session or without the language server", async () => {
		const full = await push();
		expect(full.verdict.checked).toBe(true);
		expect(full.output).toBe("");

		const noLsp = await asSubagent(() => push("src.ts", { "no-lsp": true }));
		expect(noLsp.output).not.toContain("not run (");
	});

	it("says nothing where the language server runner did not run", async () => {
		const result = await asSubagent(() =>
			push("src.ts", {}, ["ast-grep-napi"]),
		);

		expect(result.output).toBe("");
	});
});
