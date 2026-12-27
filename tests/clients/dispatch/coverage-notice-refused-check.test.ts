/**
 * A check pi-lens did not start in an untrusted project leaves the file
 * unconfirmed. Recurrence: the primary language server answered, ESLint was
 * refused, and the write read `clean` with no notice.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { hashContentBytes } from "../../../clients/content-stamp.js";
import {
	clearCoverageNoticeState,
	clearLatencyReports,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import {
	type RunnerGroup,
	type RunnerResult,
	recordedUnchecked,
	skipped,
} from "../../../clients/dispatch/types.js";
import { judgeLateAnswer } from "../../../clients/late-answer-drain.js";
import {
	clearWidgetState,
	getFileDiagnosticSummaries,
	recordDiagnostics,
} from "../../../clients/widget-state.js";
import { asRunner } from "../../support/runner-double.js";
import { createTempFile, setupTestEnvironment } from "../test-utils.js";

const ANSWERED: RunnerResult = {
	status: "succeeded",
	diagnostics: [],
	semantic: "none",
};

describe("coverage notice and a check refused for trust", () => {
	let registry: RunnerRegistry;
	const groups: RunnerGroup[] = [
		{ mode: "all", runnerIds: ["lsp"] },
		{ mode: "all", runnerIds: ["eslint"] },
	];

	const register = (id: string, result: RunnerResult) =>
		registry.register(
			asRunner({
				id,
				appliesTo: ["jsts", "rust"],
				priority: 4,
				run: async (): Promise<RunnerResult> => result,
			}),
		);

	const push = () => pushGroups(groups);

	const pushGroups = (run: RunnerGroup[], file = "test.ts") =>
		dispatchForFile(
			createDispatchContext(
				file,
				"/project",
				{ getFlag: () => false },
				new FactStore(),
			),
			run,
			registry,
		);

	beforeEach(() => {
		registry = new RunnerRegistry();
		clearCoverageNoticeState();
		clearLatencyReports();
	});

	it("does not read clean when the language server answered and ESLint was refused", async () => {
		register("lsp", ANSWERED);
		register("eslint", skipped("trust-refused"));

		const first = await push();
		const second = await push();

		expect(first.verdict.checked).toBe(false);
		expect(first.output).toContain("eslint: ");
		expect(first.output).toContain("not a clean result");
		expect(second.verdict.checked).toBe(false);
		expect(second.output).not.toContain("not a clean result");
	});

	it("names the refused ESLint in the notice of an unchecked file", async () => {
		register("lsp", skipped("not-installed"));
		register("eslint", skipped("trust-refused"));

		const result = await push();

		const notices = result.warnings.filter((w) => w.tool === "pi-lens");
		expect(notices).toHaveLength(1);
		expect(notices[0]?.message).toContain("eslint: ");
	});

	// Recurrence: the status line repeated the whole trust reason per check.
	it("says the trust reason once on the status line", async () => {
		register("lsp", skipped("trust-refused"));
		register("eslint", skipped("trust-refused"));
		register("markdownlint", skipped("trust-refused"));

		const answered = await pushGroups([
			{ mode: "all", runnerIds: ["lsp"] },
			{ mode: "all", runnerIds: ["eslint", "markdownlint"] },
		]);

		expect(answered.verdict).toMatchObject({
			reason: expect.stringContaining(
				"; not run for trust: eslint, markdownlint",
			),
		});
		expect(answered.output).toContain("eslint: it can run");
	});

	it("says it once when the language server answered", async () => {
		register("lsp", ANSWERED);
		register("eslint", skipped("trust-refused"));
		register("markdownlint", skipped("trust-refused"));

		const result = await pushGroups([
			{ mode: "all", runnerIds: ["lsp"] },
			{ mode: "all", runnerIds: ["eslint", "markdownlint"] },
		]);

		expect(result.verdict).toMatchObject({
			reason: "not run for trust: eslint, markdownlint",
		});
	});

	it("says it once for two refused primary checks", async () => {
		register("lsp", skipped("trust-refused"));
		register("rust-clippy", skipped("trust-refused"));

		const result = await pushGroups(
			[{ mode: "all", runnerIds: ["lsp", "rust-clippy"] }],
			"test.rs",
		);

		expect(result.verdict).toMatchObject({
			reason: "not checked (not run for trust: lsp, rust-clippy)",
		});
	});

	// Recurrence: a language server that had not answered yet was the whole
	// notice, so nothing said that the refused check beside it never ran.
	it("names a refused primary check beside a silent language server", async () => {
		const write = (clippy: RunnerResult) => {
			registry = new RunnerRegistry();
			register("lsp", {
				...ANSWERED,
				status: "failed",
				unconfirmedServerIds: ["rust"],
			});
			register("rust-clippy", clippy);
			return pushGroups(
				[{ mode: "all", runnerIds: ["lsp", "rust-clippy"] }],
				"test.rs",
			);
		};
		const silent = await write(skipped("not-installed"));
		const first = await write(skipped("trust-refused"));
		const second = await write(skipped("trust-refused"));

		expect(silent.output).toContain("rust silent");
		expect(silent.output).not.toContain("rust-clippy");
		expect(first.output).toContain("rust silent");
		expect(first.output).toContain("rust-clippy: it can run");
		for (const { verdict } of [first, second])
			expect(verdict).toMatchObject({
				checked: false,
				reason:
					"rust silent (diagnostics are incomplete); not run for trust: rust-clippy",
			});
	});

	// Recurrence (#6626): the refusal hid the scanner from the panel's note, so
	// its answer never ended the scanner's part.
	it("keeps the refusal once the scanner's late answer is in", async () => {
		const env = setupTestEnvironment("pi-lens-6626-refused-");
		const text = "export const a = 1;\n";
		const file = createTempFile(env.tmpDir, "refused.ts", text);
		register("lsp", {
			...ANSWERED,
			unconfirmedServerIds: ["opengrep", "typos"],
			deferredServerIds: ["opengrep"],
		});
		register("eslint", skipped("trust-refused"));
		const { diagnostics, verdict, inconclusiveSources } = await pushGroups(
			groups,
			file,
		);
		clearWidgetState();
		recordDiagnostics(
			file,
			diagnostics,
			undefined,
			undefined,
			recordedUnchecked(verdict, inconclusiveSources),
			new Set(inconclusiveSources?.serverIds),
		);
		const note = () => getFileDiagnosticSummaries()[0]?.uncheckedReason;
		const answer = (serverId: string) =>
			judgeLateAnswer({
				pair: {
					filePath: file,
					serverId,
					role: "auxiliary",
					markedAtMs: Date.now(),
				},
				entry: {
					diags: [],
					publishedAt: Date.now() + 1,
					aboutHash: hashContentBytes(Buffer.from(text)),
				},
				cwd: env.tmpDir,
				readContent: () => text,
			});
		expect(note()).toBe(
			"opengrep deferred, typos silent (diagnostics are incomplete); not run for trust: eslint",
		);
		answer("opengrep");
		expect(note()).toBe(
			"typos did not answer (diagnostics are incomplete); not run for trust: eslint",
		);
		answer("typos");
		expect(note()).toBe("not run for trust: eslint");
		clearWidgetState();
		env.cleanup();
	});

	it("still reads clean when ESLint is only missing", async () => {
		register("lsp", ANSWERED);
		register("eslint", skipped("not-installed"));

		const result = await push();

		expect(result.verdict.checked).toBe(true);
	});
});
