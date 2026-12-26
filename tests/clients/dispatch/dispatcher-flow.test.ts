/**
 * Dispatch System Integration Tests
 *
 * Tests the actual dispatch execution flow:
 * - Runner registration and retrieval
 * - dispatchForFile() with mock runners
 * - Delta mode filtering
 * - Group execution semantics
 * - Conditional runners (when)
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearCoverageNoticeState,
	clearLatencyReports,
	createDispatchContext,
	getLatencyReports,
	RunnerRegistry,
	dispatchForFile as runDispatchForFile,
} from "../../../clients/dispatch/dispatcher.js";
import { earlierLookFactKey } from "../../../clients/dispatch/earlier-look.js";
import {
	observeRunnerLatency,
	resetObservedRunnerLatency,
} from "../../../clients/dispatch/collect-later-tier.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import { parseRenderedTrivyOutput } from "../../../clients/dispatch/runners/helm-render.js";
import { parseMypyOutput } from "../../../clients/dispatch/runners/mypy.js";
import { parsePhpstanJson } from "../../../clients/dispatch/runners/phpstan.js";
import { convertLspDiagnostics } from "../../../clients/dispatch/utils/lsp-diagnostics.js";
import { parseClippyOutput } from "../../../clients/dispatch/runners/rust-clippy.js";
import { resetPendingRunnerFindings } from "../../../clients/dispatch/pending-runner-findings.js";
import {
	type Diagnostic,
	faultResult,
	type RunnerGroup,
	type RunnerResult,
} from "../../../clients/dispatch/types.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import {
	createCleanRunner,
	createConditionalRunner,
	createFailingRunner,
	createMockRunner,
	createWarningRunner,
} from "../../mocks/runner-factory.js";
import { asRunner } from "../../support/runner-double.js";
import { readEntries, reportEntries } from "../../support/runner-double.js";

describe("Dispatch Flow", () => {
	let registry: RunnerRegistry;

	const registerRunner = (
		runner: Parameters<RunnerRegistry["register"]>[0],
	) => {
		registry.register(runner);
	};
	const getRunner = (id: string) => registry.get(id);
	const getRunnersForKind = (kind: "jsts" | "python") =>
		registry.getForKind(kind);
	const dispatchForFile = (
		ctx: Parameters<typeof runDispatchForFile>[0],
		groups: Parameters<typeof runDispatchForFile>[1],
	) => runDispatchForFile(ctx, groups, registry);

	beforeEach(() => {
		registry = new RunnerRegistry();
		clearCoverageNoticeState();
		clearLatencyReports();
	});

	it("#6625: every error that does not block is open, and a blocker is not", async () => {
		// RECURRENCE GUARDED: a linter's advisory error reached no text at all.
		const row = (
			rule: string,
			line: number,
			more: Partial<Diagnostic>,
		): Diagnostic => ({
			id: rule,
			tool: "lint",
			rule,
			message: rule,
			filePath: "test.ts",
			line,
			column: 1,
			severity: "error",
			semantic: "warning",
			...more,
		});
		registerRunner(
			asRunner({
				id: "lint",
				appliesTo: ["jsts"],
				priority: 1,
				run: async () => ({
					status: "failed" as const,
					semantic: "blocking" as const,
					diagnostics: [
						row("blocks", 1, { semantic: "blocking" }),
						row("advisory", 2, {}),
						row("relabelled", 3, {
							severity: "warning",
							reportedSeverity: "error",
						}),
						row("warns", 4, { severity: "warning" }),
					],
				}),
			}),
		);
		const facts = new FactStore();
		for (const age of ["unknown", "old"]) {
			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				{ getFlag: () => false },
				facts,
			);
			const { openErrors } = await dispatchForFile(ctx, [
				{ mode: "all", runnerIds: ["lint"] },
			]);
			expect(openErrors?.map((d) => [d.rule, d.lateDelta])).toEqual([
				["advisory", age],
				["relabelled", age],
			]);
		}
	});

	describe("Runner Registration", () => {
		it("refuses all dispatch runners for an adopted root at the dispatch entry", async () => {
			// Recurrence: #4257 F1 allowed project-configured runners to execute
			// after the adopted-root notice, despite the caller's root classification.
			const run = vi.fn(async () => ({
				status: "succeeded" as const,
				diagnostics: [],
				semantic: "none" as const,
			}));
			registerRunner(
				asRunner({
					id: "adopted-runner",
					appliesTo: ["jsts"],
					priority: 1,
					run,
				}),
			);
			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				{ getFlag: () => false },
				new FactStore(),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"adopted",
			);
			const result = await runDispatchForFile(
				ctx,
				[{ mode: "all", runnerIds: ["adopted-runner"] }],
				registry,
			);
			expect(run).not.toHaveBeenCalled();
			expect(result.diagnostics).toEqual([]);
		});

		it("registers and retrieves a runner by id", () => {
			const runner = createCleanRunner("test-runner");
			registerRunner(runner);

			const retrieved = getRunner("test-runner");
			expect(retrieved).toBeDefined();
			expect(retrieved?.id).toBe("test-runner");
		});

		it("returns undefined for an unregistered runner id", () => {
			const runner = getRunner("non-existent");
			expect(runner).toBeUndefined();
		});

		it("returns only runners registered for the requested file kind", () => {
			registerRunner(
				createMockRunner({
					id: "ts-runner",
					appliesTo: ["jsts"],
					runResult: {
						status: "succeeded",
						diagnostics: [],
						semantic: "none",
					},
				}),
			);
			registerRunner(
				createMockRunner({
					id: "py-runner",
					appliesTo: ["python"],
					runResult: {
						status: "succeeded",
						diagnostics: [],
						semantic: "none",
					},
				}),
			);
			registerRunner(
				createMockRunner({
					id: "all-runner",
					appliesTo: ["jsts", "python"],
					runResult: {
						status: "succeeded",
						diagnostics: [],
						semantic: "none",
					},
				}),
			);

			const tsRunners = getRunnersForKind("jsts");
			expect(tsRunners.map((r) => r.id).sort()).toEqual([
				"all-runner",
				"ts-runner",
			]);

			const pyRunners = getRunnersForKind("python");
			expect(pyRunners.map((r) => r.id).sort()).toEqual([
				"all-runner",
				"py-runner",
			]);
		});

		it("sorts runners by ascending priority", () => {
			registerRunner(
				createMockRunner({
					id: "low",
					appliesTo: ["jsts"],
					priority: 50,
					runResult: {
						status: "succeeded",
						diagnostics: [],
						semantic: "none",
					},
				}),
			);
			registerRunner(
				createMockRunner({
					id: "high",
					appliesTo: ["jsts"],
					priority: 5,
					runResult: {
						status: "succeeded",
						diagnostics: [],
						semantic: "none",
					},
				}),
			);
			registerRunner(
				createMockRunner({
					id: "medium",
					appliesTo: ["jsts"],
					priority: 20,
					runResult: {
						status: "succeeded",
						diagnostics: [],
						semantic: "none",
					},
				}),
			);

			const runners = getRunnersForKind("jsts");
			expect(runners.map((r) => r.id)).toEqual(["high", "medium", "low"]);
		});
	});

	describe("Dispatch Execution", () => {
		it("executes a single runner and returns its diagnostics", async () => {
			registerRunner(createWarningRunner("mock-linter"));

			const ctx = createMockContext("test.ts");
			const groups: RunnerGroup[] = [
				{ mode: "all", runnerIds: ["mock-linter"] },
			];

			const result = await dispatchForFile(ctx, groups);

			expect(result.diagnostics).toHaveLength(1);
			expect(result.diagnostics[0].message).toBe("Mock warning");
			expect(result.warnings).toHaveLength(1);
			expect(result.blockers).toHaveLength(0);
		});

		it("skips all runners for generated files", async () => {
			let runCount = 0;
			registerRunner(
				createMockRunner({
					id: "generated-runner",
					appliesTo: ["jsts"],
					runResult: {
						status: "succeeded",
						diagnostics: [
							{
								id: "generated-warning",
								message: "should not run",
								filePath: "test.generated.ts",
								severity: "warning",
								semantic: "warning",
								tool: "generated-runner",
							},
						],
						semantic: "warning",
					},
					when: () => {
						runCount += 1;
						return true;
					},
				}),
			);

			const ctx = createMockContext("test.generated.ts");
			const result = await dispatchForFile(ctx, [
				{ mode: "all", runnerIds: ["generated-runner"] },
			]);

			expect(ctx.fileRole).toBe("generated");
			expect(result.diagnostics).toEqual([]);
			expect(result.output).toBe("");
			expect(runCount).toBe(0);
		});

		it("shows non-blocking analysis-unavailable notice when semantic tools are missing", async () => {
			registerRunner({
				id: "lsp",
				appliesTo: ["go"],
				priority: 4,
				async run() {
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			});
			registerRunner({
				id: "go-vet",
				appliesTo: ["go"],
				priority: 12,
				async run() {
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			});
			registerRunner({
				id: "golangci-lint",
				appliesTo: ["go"],
				priority: 14,
				async run() {
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			});
			registerRunner(
				asRunner({
					id: "tree-sitter",
					appliesTo: ["go"],
					priority: 20,
					async run() {
						return { status: "succeeded", diagnostics: [], semantic: "none" };
					},
				}),
			);

			const ctx = createMockContext("main.go");
			const groups: RunnerGroup[] = [
				{
					mode: "all",
					runnerIds: ["lsp", "go-vet", "golangci-lint", "tree-sitter"],
				},
			];

			const result = await dispatchForFile(ctx, groups);

			expect(result.hasBlockers).toBe(false);
			expect(result.output).toContain("Pi-lens go analysis unavailable");

			const secondResult = await dispatchForFile(ctx, groups);
			expect(secondResult.output).not.toContain(
				"Pi-lens go analysis unavailable",
			);
		}, 30000);

		it("repeats the coverage notice for a pull dispatch and leaves the push latch untouched (#3791)", async () => {
			// #3791: the pi push surface latches the notice once per session (the
			// sibling test above). A pull surface (`pilens_analyze`, connected by
			// `dedupeCoverageNotice: false`) must say so on every call, and must
			// not consume the latch a later push still needs.
			registerRunner({
				id: "lsp",
				appliesTo: ["go"],
				priority: 4,
				async run() {
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			});
			registerRunner({
				id: "go-vet",
				appliesTo: ["go"],
				priority: 12,
				async run() {
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			});
			registerRunner({
				id: "golangci-lint",
				appliesTo: ["go"],
				priority: 14,
				async run() {
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			});
			registerRunner(
				asRunner({
					id: "tree-sitter",
					appliesTo: ["go"],
					priority: 20,
					async run() {
						return { status: "succeeded", diagnostics: [], semantic: "none" };
					},
				}),
			);

			const ctx = createMockContext("main.go");
			const groups: RunnerGroup[] = [
				{
					mode: "all",
					runnerIds: ["lsp", "go-vet", "golangci-lint", "tree-sitter"],
				},
			];
			const notice = "Pi-lens go analysis unavailable";
			const pull = () =>
				runDispatchForFile(ctx, groups, registry, undefined, {
					dedupeCoverageNotice: false,
				});

			// Pay the push latch first so the pull call has to ignore it, not just
			// start from a clean session.
			const pushFirst = await runDispatchForFile(ctx, groups, registry);
			expect(pushFirst.output).toContain(notice);
			const pushSecond = await runDispatchForFile(ctx, groups, registry);
			expect(pushSecond.output).not.toContain(notice);

			const pullFirst = await pull();
			expect(pullFirst.output).toContain(notice);
			expect(pullFirst.warnings.map((w) => w.message)).toContainEqual(
				expect.stringContaining(notice),
			);
			const pullSecond = await pull();
			expect(pullSecond.output).toContain(notice);
			expect(pullSecond.warnings.map((w) => w.message)).toContainEqual(
				expect.stringContaining(notice),
			);

			// The pull runs did not write the latch: the next push is still
			// suppressed, exactly as it would have been without the pulls.
			const pushThird = await runDispatchForFile(ctx, groups, registry);
			expect(pushThird.output).not.toContain(notice);
		}, 30000);

		it("does not let pull dispatches consume a fresh push notice (#3791 F2)", async () => {
			registerRunner({
				id: "lsp",
				appliesTo: ["go"],
				priority: 4,
				async run() {
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			});
			registerRunner({
				id: "go-vet",
				appliesTo: ["go"],
				priority: 12,
				async run() {
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			});
			registerRunner({
				id: "golangci-lint",
				appliesTo: ["go"],
				priority: 14,
				async run() {
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			});
			registerRunner(
				asRunner({
					id: "tree-sitter",
					appliesTo: ["go"],
					priority: 20,
					async run() {
						return { status: "succeeded", diagnostics: [], semantic: "none" };
					},
				}),
			);

			const ctx = createMockContext("main.go");
			const groups: RunnerGroup[] = [
				{
					mode: "all",
					runnerIds: ["lsp", "go-vet", "golangci-lint", "tree-sitter"],
				},
			];
			const notice = "Pi-lens go analysis unavailable";
			const pull = () =>
				runDispatchForFile(ctx, groups, registry, undefined, {
					dedupeCoverageNotice: false,
				});

			expect((await pull()).output).toContain(notice);
			expect((await pull()).output).toContain(notice);
			const firstPush = await runDispatchForFile(ctx, groups, registry);
			expect(firstPush.output).toContain(notice);
		});

		it("does not let unrelated runner coverage suppress missing-tool notices", async () => {
			registerRunner({
				id: "lsp",
				appliesTo: ["go"],
				priority: 4,
				async run() {
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			});
			registerRunner({
				id: "go-vet",
				appliesTo: ["go"],
				priority: 12,
				async run() {
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			});
			registerRunner(
				asRunner({
					id: "eslint",
					appliesTo: ["jsts"],
					priority: 15,
					async run() {
						return { status: "succeeded", diagnostics: [], semantic: "none" };
					},
				}),
			);

			const ctx = createMockContext("main.go");
			const groups: RunnerGroup[] = [
				{ mode: "all", runnerIds: ["lsp", "go-vet", "eslint"] },
			];

			const result = await dispatchForFile(ctx, groups);

			expect(result.output).toContain("Pi-lens go analysis unavailable");
		});

		it("executes every runner in a group and aggregates diagnostics", async () => {
			registerRunner(createWarningRunner("runner-1"));
			registerRunner(createFailingRunner("runner-2"));
			registerRunner(createCleanRunner("runner-3"));

			const ctx = createMockContext("test.ts");
			const groups: RunnerGroup[] = [
				{
					mode: "all",
					runnerIds: ["runner-1", "runner-2", "runner-3"],
				},
			];

			const result = await dispatchForFile(ctx, groups);

			expect(result.diagnostics).toHaveLength(2); // warning + error
			expect(result.warnings).toHaveLength(1);
			expect(result.blockers).toHaveLength(1);
			expect(result.hasBlockers).toBe(true);
		});

		it("skips runners that do not apply to the file kind in a group", async () => {
			const calls: string[] = [];
			registerRunner(
				createMockRunner({
					id: "python-only",
					appliesTo: ["python"],
					runResult: {
						status: "succeeded",
						diagnostics: [
							{
								id: "wrong-kind",
								message: "must not run",
								filePath: "test.ts",
								severity: "error",
								semantic: "blocking",
								tool: "python-only",
							},
						],
						semantic: "blocking",
					},
				}),
			);
			registerRunner(
				createMockRunner({
					id: "all-kinds",
					appliesTo: [],
					runResult: {
						status: "succeeded",
						diagnostics: [],
						semantic: "none",
					},
					when: () => {
						calls.push("all-kinds");
						return true;
					},
				}),
			);
			registerRunner(
				createMockRunner({
					id: "jsts-only",
					appliesTo: ["jsts"],
					runResult: {
						status: "succeeded",
						diagnostics: [],
						semantic: "none",
					},
					when: () => {
						calls.push("jsts-only");
						return true;
					},
				}),
			);

			const ctx = createMockContext("test.ts");
			const result = await dispatchForFile(ctx, [
				{
					mode: "all",
					runnerIds: ["python-only", "all-kinds", "jsts-only"],
					filterKinds: ["jsts"],
				},
			]);

			expect(calls).toEqual(["all-kinds", "jsts-only"]);
			expect(result.diagnostics).toEqual([]);
			const report = getLatencyReports().at(-1);
			expect(report?.runners).toContainEqual(
				expect.objectContaining({
					runnerId: "python-only",
					status: "skipped",
				}),
			);
			expect(report?.runners).not.toContainEqual(
				expect.objectContaining({
					runnerId: "python-only",
					status: "failed",
				}),
			);
		});

		it("lists an unused value the server and eslint both report once", async () => {
			registerRunner(
				asRunner({
					id: "lsp",
					appliesTo: ["jsts"],
					priority: 4,
					async run() {
						return {
							status: "succeeded",
							diagnostics: [
								{
									id: "lsp-dup-1",
									message: "Unused variable",
									rule: "typescript:6133",
									filePath: "test.ts",
									line: 12,
									severity: "warning",
									semantic: "warning",
									tool: "lsp",
									defectClass: "unused-value",
								},
							],
							semantic: "warning",
						};
					},
				}),
			);

			registerRunner(
				asRunner({
					id: "eslint",
					appliesTo: ["jsts"],
					priority: 12,
					async run() {
						return {
							status: "succeeded",
							diagnostics: [
								{
									id: "eslint-dup-1",
									message: "no-unused-vars: Unused variable",
									rule: "no-unused-vars",
									filePath: "test.ts",
									line: 12,
									severity: "warning",
									semantic: "warning",
									tool: "eslint",
									defectClass: "unused-value",
								},
							],
							semantic: "warning",
						};
					},
				}),
			);

			const ctx = createMockContext("test.ts");
			const groups: RunnerGroup[] = [
				{ mode: "all", runnerIds: ["lsp", "eslint"] },
			];

			const result = await dispatchForFile(ctx, groups);

			expect(result.diagnostics).toHaveLength(1);
			expect(result.diagnostics[0].tool).toBe("eslint");
		});

		// Recurrence: #6590, a finding was dropped because another shared its
		// line, not its problem.
		describe("a finding stands beside an unrelated one on its line (#6590)", () => {
			type Raw = [
				code: number | string,
				severity: 1 | 2 | 3 | 4,
				column: number,
				message: string,
				source?: string,
			];
			const server = (raw: Raw[]) =>
				convertLspDiagnostics(
					raw.map(([code, severity, column, message, source]) => ({
						code,
						severity,
						message,
						source: source ?? "typescript",
						range: {
							start: { line: 0, character: column - 1 },
							end: { line: 0, character: column },
						},
					})),
					"test.ts",
				);
			const finding = (
				tool: string,
				rule: string,
				column: number,
				severity: "error" | "warning" = "warning",
			): Diagnostic => ({
				id: `${tool}-${rule}-${column}`,
				message: `${rule} reported`,
				filePath: "test.ts",
				line: 1,
				column,
				severity,
				semantic: severity === "error" ? "blocking" : "warning",
				tool,
				rule,
			});
			const dispatched = (...diagnostics: Diagnostic[]) =>
				dispatchedIn("/project", diagnostics);
			const resultIn = async (
				cwd: string,
				diagnostics: Diagnostic[],
				/** Omitted: one dispatch with delta off, for the merge alone. */
				facts?: FactStore,
				/** Whose tools run too, though they report nothing. */
				alsoRun: Diagnostic[] = [],
			) => {
				registry = new RunnerRegistry();
				const ids = [
					...new Set([...diagnostics, ...alsoRun].map((d) => d.tool)),
				];
				for (const id of ids)
					registerRunner(
						asRunner({
							id,
							appliesTo: ["jsts"],
							priority: 10,
							async run() {
								return {
									status: "succeeded",
									diagnostics: diagnostics.filter((d) => d.tool === id),
									semantic: "warning",
								};
							},
						}),
					);
				return dispatchForFile(
					createDispatchContext(
						"test.ts",
						cwd,
						{ getFlag: (flag) => flag === "no-delta" && facts === undefined },
						facts ?? new FactStore(),
					),
					[{ mode: "all", runnerIds: ids }],
				);
			};
			const dispatchedIn = async (
				cwd: string,
				diagnostics: Diagnostic[],
				facts?: FactStore,
				alsoRun?: Diagnostic[],
			) => {
				const result = await resultIn(cwd, diagnostics, facts, alsoRun);
				return result.diagnostics.map((d) => `${d.rule} ${d.severity}`).sort();
			};
			const unused = "'x' is declared but its value is never read.";

			it.each([["eqeqeq"], ["prefer-const"]])(
				"keeps %s beside an unrelated TypeScript hint",
				async (rule) => {
					expect(
						await dispatched(
							...server([[6133, 4, 5, unused]]),
							finding("eslint", rule, 5),
						),
					).toEqual([`${rule} warning`, "typescript:6133 hint"]);
				},
			);

			it("keeps a pair that shares only a broad class", async () => {
				expect(
					await dispatched(
						...server([[7030, 4, 5, "Not all code paths return a value."]]),
						finding("eslint", "no-console", 5),
					),
				).toEqual(["no-console warning", "typescript:7030 hint"]);
			});

			it.each([
				["eslint", "no-unused-vars", 6133, "error"],
				["eslint", "@typescript-eslint/no-unused-vars", 6196, "error"],
				["oxlint", "no-unused-vars", 6133, "error"],
				[
					"biome",
					"lint/correctness/noUnusedFunctionParameters",
					6133,
					"warning",
				],
				["eslint", "no-unreachable", 7027, "warning"],
				["eslint", "no-unused-labels", 7028, "warning"],
			])(
				"lists %s %s once beside the TS %i hint, at the %s tier",
				async (tool, rule, code, severity) => {
					expect(
						await dispatched(
							...server([[code, 4, 5, unused]]),
							finding(tool, rule, 5),
						),
					).toEqual([`${rule} ${severity}`]);
				},
			);

			// TypeScript reports a sole unused import at the declaration.
			it("lists an unused import once when TS reports it at column 1", async () => {
				expect(
					await dispatched(
						...server([[6133, 4, 1, unused]]),
						finding("biome", "lint/correctness/noUnusedImports", 8),
					),
				).toEqual(["lint/correctness/noUnusedImports error"]);
			});

			it.each([
				["biome", "lint/correctness/noUndeclaredVariables", 2304],
				["eslint", "no-undef", 2552],
				["eslint", "no-dupe-keys", 1117],
				["eslint", "no-const-assign", 2588],
				["eslint", "no-redeclare", 2451],
			])("lists %s %s once with the TS %i error", async (tool, rule, code) => {
				expect(
					await dispatched(
						...server([[code, 1, 5, "Cannot do that."]]),
						finding(tool, rule, 5),
					),
				).toEqual([`typescript:${code} error`]);
			});

			it("keeps an unused value the server reports at another column", async () => {
				expect(
					await dispatched(
						...server([[6133, 4, 5, unused]]),
						finding("eslint", "no-unused-vars", 12),
					),
				).toEqual(["no-unused-vars error", "typescript:6133 hint"]);
			});

			it("keeps an unrelated rule beside an unused hint at column 1", async () => {
				expect(
					await dispatched(
						...server([[6133, 4, 1, unused]]),
						finding("eslint", "no-console", 1),
					),
				).toEqual(["no-console warning", "typescript:6133 hint"]);
			});

			// A linter may report only some names of the statement.
			it.each([[6192], [6198], [6199]])(
				"keeps the whole-statement TS %i beside a lint finding",
				async (code) => {
					expect(
						await dispatched(
							...server([[code, 4, 1, "All are unused."]]),
							finding("eslint", "no-unused-vars", 1),
						),
					).toEqual(["no-unused-vars error", `typescript:${code} hint`]);
				},
			);

			it.each([
				["shellcheck", "SC2086", "shellcheck", "SC2086"],
				["rust-clippy", "unused_variables", "rustc", "unused_variables"],
				["rust-clippy", "clippy::needless_return", "clippy", "needless_return"],
				[
					"rubocop",
					"Lint/UselessAssignment",
					"RuboCop",
					"Lint/UselessAssignment",
				],
			])(
				"lists %s %s once when the server runs the same analyzer",
				async (tool, rule, source, code) => {
					expect(
						await dispatched(
							...server([[code, 3, 3, "same analyzer", source]]),
							finding(tool, rule, 9),
						),
					).toEqual([`${rule} warning`]);
				},
			);

			// Columns are the tools' own for `#secret = 1;`, `private x = 1`, a
			// private method and a constructor parameter property.
			const privateRules = [
				["biome", "lint/correctness/noUnusedPrivateClassMembers"],
				["eslint", "no-unused-private-class-members"],
				["eslint", "@typescript-eslint/no-unused-private-class-members"],
				["oxlint", "no-unused-private-class-members"],
			];

			it.each(
				privateRules.flatMap(([tool, rule]) => [
					[tool, rule, 6133, 2],
					[tool, rule, 6133, 10],
					[tool, rule, 6138, 22],
				]),
			)(
				"lists %s %s once beside the TS %i hint at column %i",
				async (tool, rule, code, column) => {
					expect(
						await dispatched(
							...server([[code, 4, column as number, unused]]),
							finding(tool as string, rule as string, column as number),
						),
					).toEqual([`${rule} warning`]);
				},
			);

			// Column 1 is where TypeScript puts an unused import, which is never
			// the class member a later column names.
			it.each(
				privateRules.flatMap(([tool, rule]) => [
					[tool, rule, 1],
					[tool, rule, 8],
				]),
			)(
				"keeps %s %s beside an unused name the server reports at column %i",
				async (tool, rule, column) => {
					expect(
						await dispatched(
							...server([[6133, 4, column as number, unused]]),
							finding(tool as string, rule as string, 30),
						),
					).toEqual([`${rule} warning`, "typescript:6133 hint"]);
				},
			);

			it("blocks once on a new unused private member", async () => {
				const facts = new FactStore();
				const rows = [
					...server([[6133, 4, 2, unused]]),
					{
						...finding(
							"biome",
							"lint/correctness/noUnusedPrivateClassMembers",
							2,
						),
						message: "This private class member is unused.",
					},
				];
				await dispatchedIn("/project", [], facts, rows);
				expect(await dispatchedIn("/project", rows, facts)).toEqual([
					"lint/correctness/noUnusedPrivateClassMembers error",
				]);
			});

			// Recurrence: a column-1 allowance for every code would hide a
			// statement's finding behind another one's.
			it("keeps a TS error at column 1 beside a lint finding further on", async () => {
				expect(
					await dispatched(
						...server([[7027, 1, 1, "Unreachable code detected."]]),
						finding("eslint", "no-unreachable", 5),
					),
				).toEqual(["no-unreachable warning", "typescript:7027 error"]);
			});

			it("keeps the same pair in two files", async () => {
				expect(
					await dispatched(...server([[6133, 4, 5, unused]]), {
						...finding("eslint", "no-unused-vars", 5),
						filePath: "other.ts",
					}),
				).toEqual(["no-unused-vars error", "typescript:6133 hint"]);
			});

			it("keeps another rule of the same analyzer", async () => {
				expect(
					await dispatched(
						...server([["SC2086", 3, 3, "quote it", "shellcheck"]]),
						finding("shellcheck", "SC2034", 3),
					),
				).toEqual(["SC2034 warning", "shellcheck:SC2086 info"]);
			});

			it("does not let a disabled lint rule hide the server's copy", async () => {
				const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6590-"));
				fs.writeFileSync(
					path.join(tmp, ".pi-lens.json"),
					JSON.stringify({
						rules: { "no-unused-vars": { disable: ["no-unused-vars"] } },
					}),
				);
				try {
					expect(
						await dispatchedIn(tmp, [
							...server([[6133, 4, 5, unused]]),
							finding("eslint", "no-unused-vars", 5),
						]),
					).toEqual(["typescript:6133 hint"]);
				} finally {
					fs.rmSync(tmp, { recursive: true, force: true });
				}
			});

			it("keeps the same pair on two lines", async () => {
				expect(
					await dispatched(...server([[6133, 4, 5, unused]]), {
						...finding("eslint", "no-unused-vars", 5),
						line: 2,
					}),
				).toEqual(["no-unused-vars error", "typescript:6133 hint"]);
			});

			it("reads a TypeScript code only from a TypeScript server", async () => {
				expect(
					await dispatched(
						...server([[6133, 4, 5, unused, "other"]]),
						finding("eslint", "no-unused-vars", 5),
					),
				).toEqual(["no-unused-vars error", "other:6133 hint"]);
			});

			it("keeps both of two errors", async () => {
				expect(
					await dispatched(
						...server([[2588, 1, 5, "Cannot assign."]]),
						finding("eslint", "no-const-assign", 5, "error"),
					),
				).toEqual(["no-const-assign error", "typescript:2588 error"]);
			});

			it("does not call the server's copy new when the linter says nothing", async () => {
				const facts = new FactStore();
				const hint = server([[6133, 4, 5, unused]]);
				await dispatchedIn(
					"/project",
					[...hint, finding("eslint", "no-unused-vars", 5)],
					facts,
				);
				expect(await dispatchedIn("/project", hint, facts)).toEqual([]);
			});

			it("reports a server error that is new beside a seen lint finding", async () => {
				const facts = new FactStore();
				await dispatchedIn(
					"/project",
					[finding("eslint", "no-redeclare", 5)],
					facts,
				);
				const error = server([[2451, 1, 5, "Cannot redeclare."]]);
				expect(await dispatchedIn("/project", error, facts)).toEqual([
					"typescript:2451 error",
				]);
			});

			// Recurrence: the PR #6602 delta matched rows on one identity for "new"
			// and another for "fixed", so a problem still reported was credited as
			// fixed, and a problem nobody was told about was held back.
			describe("across two dispatches", () => {
				const change = async (
					before: Diagnostic[],
					after: Diagnostic[],
					cwd = "/project",
				) => {
					const facts = new FactStore();
					await resultIn(cwd, before, facts, after);
					const result = await resultIn(cwd, after, facts, before);
					return {
						listed: result.diagnostics
							.map((d) => `${d.rule}@${d.column} ${d.semantic}`)
							.sort(),
						fixed: result.resolvedCount,
					};
				};
				const lint = finding("eslint", "no-unused-vars", 5);
				const [hint] = server([[6133, 4, 5, unused]]);
				const weak = finding("eslint", "no-redeclare", 5);
				const [clash] = server([[2451, 1, 5, "Cannot redeclare."]]);
				const lintError = finding("eslint", "no-const-assign", 5, "error");
				const [error] = server([[2588, 1, 5, "Cannot assign."]]);
				const quote = (column: number) =>
					finding("shellcheck", "SC2086", column);
				const syntaxPair = (column: number) => [
					finding("shellcheck", "SC1073", column, "error"),
					...server([["SC1073", 1, column, "Couldn't parse", "shellcheck"]]),
				];
				const serverQuote = (column: number) =>
					server([["SC2086", 3, column, "quote it", "shellcheck"]])[0];

				it.each<[string, Diagnostic[], Diagnostic[], string[], number]>([
					["lint -> server hint", [lint], [hint], [], 0],
					["both -> server hint", [lint, hint], [hint], [], 0],
					["lint -> none", [lint], [], [], 1],
					["both -> none", [lint, hint], [], [], 1],
					[
						"server hint -> lint",
						[hint],
						[lint],
						["no-unused-vars@5 blocking"],
						0,
					],
					[
						"server hint -> both",
						[hint],
						[lint, hint],
						["no-unused-vars@5 blocking"],
						0,
					],
					[
						"lint warning -> server error",
						[weak],
						[clash],
						["typescript:2451@5 blocking"],
						0,
					],
					[
						"server error over a lint warning -> lint warning",
						[weak, clash],
						[weak],
						["no-redeclare@5 warning"],
						0,
					],
					[
						"lint error -> server error",
						[lintError],
						[error],
						["typescript:2588@5 blocking"],
						0,
					],
					["both errors -> server error", [lintError, error], [error], [], 0],
					["both errors -> lint error", [lintError, error], [lintError], [], 0],
					["both errors -> none", [lintError, error], [], [], 2],
					[
						"two pairs of errors -> one pair",
						[...syntaxPair(3), ...syntaxPair(20)],
						syntaxPair(3),
						[],
						2,
					],
				])("%s", async (_, before, after, listed, fixed) => {
					expect(await change(before, after)).toEqual({ listed, fixed });
				});

				it.each<[string, Diagnostic[], Diagnostic[], string[], number]>([
					[
						"a second one at a later column is new",
						[quote(3)],
						[serverQuote(3), serverQuote(20)],
						["shellcheck:SC2086@20 warning"],
						0,
					],
					[
						"a second one at an earlier column is new",
						[quote(20)],
						[serverQuote(3), serverQuote(20)],
						["shellcheck:SC2086@3 warning"],
						0,
					],
					[
						"one of two gone is one fixed",
						[quote(3), quote(20)],
						[serverQuote(3)],
						[],
						1,
					],
					[
						"the only one at another column is the same one",
						[quote(3)],
						[serverQuote(5)],
						[],
						0,
					],
				])(
					"one lint row answers for one server row: %s",
					async (_, before, after, listed, fixed) => {
						expect(await change(before, after)).toEqual({ listed, fixed });
					},
				);

				it.each([
					["alone", [hint]],
					["beside the disabled copy", [lint, hint]],
				])(
					"blocks on a new server finding a disabled lint rule reported before, %s",
					async (_, after) => {
						const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6590-"));
						fs.writeFileSync(
							path.join(tmp, ".pi-lens.json"),
							JSON.stringify({
								rules: { "no-unused-vars": { disable: ["no-unused-vars"] } },
							}),
						);
						try {
							expect(await change([lint], after, tmp)).toEqual({
								listed: ["typescript:6133@5 blocking"],
								fixed: 0,
							});
						} finally {
							fs.rmSync(tmp, { recursive: true, force: true });
						}
					},
				);
			});

			it("never drops a blocking lint finding", async () => {
				expect(
					await dispatched(
						...server([[6133, 4, 5, unused]]),
						finding("eslint", "no-unused-vars", 5, "error"),
					),
				).toContain("no-unused-vars error");
			});

			it.each([
				["DS002", "DL3002"],
				["DS-0002", "DL3002"],
			])("keeps a blocking trivy %s beside advisory %s", async (ds, dl) => {
				expect(
					await dispatched(
						finding("trivy-config", ds, 1, "error"),
						finding("hadolint", dl, 1),
					),
				).toEqual([`${dl} warning`, `${ds} error`]);
			});

			it.each([
				["DS001", "DL3007"],
				["DS-0001", "DL3006"],
				["DS-0029", "DL3015"],
			])("lists advisory trivy %s once with %s", async (ds, dl) => {
				expect(
					await dispatched(
						finding("trivy-config", ds, 1),
						finding("hadolint", dl, 1),
					),
				).toEqual([`${dl} warning`]);
			});

			it("keeps an advisory trivy check hadolint does not report", async () => {
				expect(
					await dispatched(
						finding("trivy-config", "DS-0026", 1),
						finding("hadolint", "DL3008", 1),
					),
				).toEqual(["DL3008 warning", "DS-0026 warning"]);
			});
		});

		it("skips an unregistered runner id without throwing", async () => {
			registerRunner(createCleanRunner("registered"));

			const ctx = createMockContext("test.ts");
			const groups: RunnerGroup[] = [
				{ mode: "all", runnerIds: ["registered", "missing"] },
			];

			const result = await dispatchForFile(ctx, groups);

			// Should not throw, just skip missing runner
			expect(result.diagnostics).toHaveLength(0);
		});

		it("normalizes code-like diagnostic file paths to current file", async () => {
			registerRunner(
				asRunner({
					id: "code-path",
					appliesTo: ["jsts"],
					priority: 10,
					async run() {
						return {
							status: "succeeded",
							diagnostics: [
								{
									id: "diag-1",
									message: "code-like path should be normalized",
									filePath: "lsp:80007",
									severity: "warning",
									semantic: "warning",
									tool: "code-path",
								},
							],
							semantic: "warning",
						};
					},
				}),
			);

			const ctx = createMockContext("src/main.ts");
			const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["code-path"] }];
			const result = await dispatchForFile(ctx, groups);

			expect(result.diagnostics).toHaveLength(1);
			expect(result.diagnostics[0].filePath).toContain("src/main.ts");
		});

		// Recurrence: `looksLikeDiagnosticCodePath` hand-rolled the backslash fold
		// (`text.replace(/\\/g, "/")`, a pin in path-key-fold-sweep) beside
		// `toPosix`. A Windows-spelled `<dir>\\<rule>:<line>` has its code-like
		// base only after the fold, so a drifted copy of the fold lets such a
		// path through as a file path. The dispatcher is the caller; the fold
		// seam is `toPosix`.
		it.each([
			["src\\lsp:80007", true],
			["C:\\proj\\similarity:3:4", true],
			["lsp:80007", true],
			["src\\main.ts", false],
		])(
			"treats the runner diagnostic path %j as code-like: %s",
			async (rawPath, codeLike) => {
				const logs: string[] = [];
				registerRunner(
					asRunner({
						id: "code-path-backslash",
						appliesTo: ["jsts"],
						priority: 10,
						async run() {
							return {
								status: "succeeded",
								diagnostics: [
									{
										id: "diag-bs",
										message: "backslash code-like path",
										filePath: rawPath,
										severity: "warning",
										semantic: "warning",
										tool: "code-path-backslash",
									},
								],
								semantic: "warning",
							};
						},
					}),
				);

				const ctx = createMockContext("src/main.ts");
				const baseLog = ctx.log.bind(ctx);
				ctx.log = (message: string) => {
					logs.push(message);
					baseLog(message);
				};
				const result = await dispatchForFile(ctx, [
					{ mode: "all", runnerIds: ["code-path-backslash"] },
				]);

				expect(result.diagnostics).toHaveLength(1);
				const ignored = logs.some((line) =>
					line.includes(`ignored diagnostic code-like path '${rawPath}'`),
				);
				expect(ignored).toBe(codeLike);
				if (codeLike) {
					expect(result.diagnostics[0].filePath).toContain("src/main.ts");
				}
			},
		);

		it("fallback mode continues after a failed runner and uses the next success", async () => {
			const calls: string[] = [];
			registerRunner({
				id: "first-fail",
				appliesTo: ["jsts"],
				priority: 10,
				async run() {
					calls.push("first-fail");
					return {
						status: "failed",
						diagnostics: [
							{
								id: "fail-1",
								message: "first failed",
								filePath: "test.ts",
								severity: "warning",
								semantic: "warning",
								tool: "first-fail",
							},
						],
						semantic: "warning",
					};
				},
			});

			registerRunner(
				asRunner({
					id: "second-success",
					appliesTo: ["jsts"],
					priority: 11,
					async run() {
						calls.push("second-success");
						return {
							status: "succeeded",
							diagnostics: [
								{
									id: "warn-2",
									message: "second ran",
									filePath: "test.ts",
									severity: "warning",
									semantic: "warning",
									tool: "second-success",
								},
							],
							semantic: "warning",
						};
					},
				}),
			);

			registerRunner(
				asRunner({
					id: "third-skipped",
					appliesTo: ["jsts"],
					priority: 12,
					async run() {
						calls.push("third-skipped");
						return { status: "succeeded", diagnostics: [], semantic: "none" };
					},
				}),
			);

			const ctx = createMockContext("test.ts");
			const groups: RunnerGroup[] = [
				{
					mode: "fallback",
					runnerIds: ["first-fail", "second-success", "third-skipped"],
				},
			];

			const result = await dispatchForFile(ctx, groups);

			expect(calls).toEqual(["first-fail", "second-success"]);
			expect(result.diagnostics.map((d) => d.id).sort()).toEqual([
				"fail-1",
				"warn-2",
			]);
		});
	});

	describe("Delta Mode (Baseline Filtering)", () => {
		it("filters out baseline issues in delta mode", async () => {
			const facts = new FactStore();
			setBaselineFacts(facts, "/project/test.ts", [
				{
					id: "old-issue",
					message: "Old",
				},
			]);

			registerRunner(
				createMockRunner({
					id: "reporter",
					appliesTo: ["jsts"],
					runResult: {
						status: "succeeded",
						diagnostics: [
							{
								id: "old-issue",
								message: "Old",
								filePath: "test.ts",
								severity: "warning",
								semantic: "warning",
								tool: "reporter",
							},
							{
								id: "new-issue",
								message: "New",
								filePath: "test.ts",
								severity: "warning",
								semantic: "warning",
								tool: "reporter",
							},
						],
						semantic: "warning",
					},
				}),
			);

			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				{ getFlag: () => false },
				facts,
			);
			const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["reporter"] }];

			const result = await dispatchForFile(ctx, groups);

			// Only new issue should be reported
			expect(result.diagnostics).toHaveLength(1);
			expect(result.diagnostics[0].id).toBe("new-issue");
		});

		it("calls a finding new when one tool names it under another id at the same place and rule (#4629)", async () => {
			// Two copies are one finding across LANES (a language server and a CLI),
			// not across ids of one tool: helm-lint's and actionlint's ids carry the
			// message, so a new message at the same line and rule is a new finding.
			// Within one tool the id alone decides, as it did before #4629.
			const file = "/project/test.ts";
			const facts = new FactStore();
			setBaselineFacts(facts, file, [
				{
					id: "reporter-1-error",
					message: "chart name is missing",
					filePath: file,
					line: 3,
					column: 1,
					rule: "error",
					tool: "reporter",
					semantic: "blocking",
				},
			]);

			registerRunner(
				createMockRunner({
					id: "reporter",
					appliesTo: ["jsts"],
					runResult: {
						status: "succeeded",
						diagnostics: [
							{
								id: "reporter-2-error",
								message: "chart version is missing",
								filePath: "test.ts",
								line: 3,
								column: 1,
								rule: "error",
								severity: "error",
								semantic: "blocking",
								tool: "reporter",
							},
						],
						semantic: "blocking",
					},
				}),
			);

			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				{ getFlag: () => false },
				facts,
			);
			const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["reporter"] }];

			const result = await dispatchForFile(ctx, groups);

			expect(result.diagnostics.map((d) => d.id)).toEqual(["reporter-2-error"]);
			expect(result.resolvedCount).toBe(1);
		});

		// #5816: a line-keyed id (`eslint:<rule>:<line>`) names two findings of
		// one rule on one line. The dedupe keeps both, so the delta must too.
		const lineKeyed = (message: string, tool = "reporter"): Diagnostic => ({
			id: `${tool}:no-eval:3`,
			message,
			filePath: "test.ts",
			line: 3,
			column: 1,
			rule: "no-eval",
			severity: "error",
			semantic: "blocking",
			tool,
		});
		const writes = () => {
			const facts = new FactStore();
			let last: Awaited<ReturnType<typeof dispatchForFile>> | undefined;
			const write = async (...diagnostics: Diagnostic[]) => {
				registry = new RunnerRegistry();
				const tools = [...new Set(diagnostics.map((d) => d.tool))];
				for (const tool of tools)
					registerRunner(
						createMockRunner({
							id: tool,
							appliesTo: ["jsts"],
							runResult: {
								status: "succeeded",
								diagnostics: diagnostics.filter((d) => d.tool === tool),
								semantic: "blocking",
							},
						}),
					);
				const result = await dispatchForFile(
					createDispatchContext(
						"test.ts",
						"/project",
						{ getFlag: () => false },
						facts,
					),
					[{ mode: "all", runnerIds: tools }],
				);
				last = result;
				return result.blockers.map((d) => `${d.tool}: ${d.message}`);
			};
			// Every row the last write held, told or not (#6636), and what it resolved.
			return Object.assign(write, {
				listed: () =>
					[...(last?.diagnostics ?? []), ...(last?.heldBackNotes ?? [])].map(
						(d) => `${d.tool}: ${d.message} (${d.semantic})`,
					),
				resolved: () => last?.resolvedCount ?? 0,
			});
		};

		// #5816: within one tool the id names a finding. A compiler message that
		// prints a type changes when an unrelated line does.
		it("holds back a seen finding whose message an unrelated edit rewrote (#5816)", async () => {
			const write = writes();
			await write(lineKeyed("'x' is missing on type '{ host: string; }'"));

			expect(
				await write(
					lineKeyed("'x' is missing on type '{ host: string; port: number; }'"),
				),
			).toEqual([]);
		});

		// #5816: both tools are in the baseline at one key, so the other tool's
		// copy says nothing about this tool's new finding.
		it("blocks a tool's replaced finding where another tool was kept beside it (#5816)", async () => {
			const write = writes();
			const named = (message: string, tool: string): Diagnostic => ({
				...lineKeyed(message, tool),
				id: `${tool}:${message}`,
			});
			const two = [named("b-one", "reporter"), named("b-two", "reporter")];
			// eslint outranks reporter, which reports more: the baseline keeps both.
			expect(await write(named("a-one", "eslint"), ...two)).toHaveLength(3);

			expect(await write(named("a-two", "eslint"), ...two)).toEqual([
				"eslint: a-two",
			]);
		});

		// #5816: one tool's two findings are both kept when another tool reports
		// one at the same place and rule, whichever tool the dedupe prefers.
		it.each([
			["eslint", "reporter"],
			["reporter", "eslint"],
		])(
			"never drops one of two %s findings for a single %s copy (#5816)",
			async (two, one) => {
				const listed = await writes()(
					lineKeyed("first", two),
					lineKeyed("second", two),
					lineKeyed("copy", one),
				);

				expect(listed).toEqual(
					expect.arrayContaining([`${two}: first`, `${two}: second`]),
				);
			},
		);

		it("still lists one copy where two tools word one finding differently (#5816)", async () => {
			expect(
				await writes()(
					lineKeyed("'a' is not defined", "eslint"),
					lineKeyed("a is undefined", "reporter"),
				),
			).toHaveLength(1);
		});

		// #6085 r3: the lanes that stand are the standing lane and each lane that
		// reports more messages; over them each message is listed once, its
		// best-ranked copy standing (the standing lane's on a tie, else the first).
		// Recurrence: a larger lane kept every row of its own, its copy of the
		// standing lane's row included: `alpha` listed twice for 72 of 160 orders
		// of the report's rows (master listed it once there).
		const byMessage = (
			message: string,
			tool: string,
			semantic: "blocking" | "warning" = "blocking",
		): Diagnostic => ({
			...lineKeyed(message, tool),
			id: `${tool}:${message}`,
			semantic,
			severity: semantic === "blocking" ? "error" : "warning",
		});
		it.each<[string, Diagnostic[], string[]]>([
			[
				"a larger lane that holds the standing message lists it once",
				[
					byMessage("alpha", "eslint"),
					byMessage("alpha", "reporter"),
					byMessage("bravo", "reporter"),
				],
				["eslint: alpha (blocking)", "reporter: bravo (blocking)"],
			],
			[
				"a larger lane that holds none of it keeps its rows",
				[
					byMessage("alpha", "eslint"),
					byMessage("bravo", "reporter"),
					byMessage("charlie", "reporter"),
				],
				[
					"eslint: alpha (blocking)",
					"reporter: bravo (blocking)",
					"reporter: charlie (blocking)",
				],
			],
			[
				"two larger lanes that share a message list it once, the first lane's",
				[
					byMessage("alpha", "eslint"),
					byMessage("bravo", "reporter"),
					byMessage("charlie", "reporter"),
					byMessage("charlie", "checker"),
					byMessage("delta", "checker"),
				],
				[
					"eslint: alpha (blocking)",
					"reporter: bravo (blocking)",
					"reporter: charlie (blocking)",
					"checker: delta (blocking)",
				],
			],
			[
				"an error of the larger lane stands over the standing lane's warning of it",
				[
					byMessage("alpha", "eslint", "warning"),
					byMessage("zulu", "eslint"),
					byMessage("alpha", "reporter"),
					byMessage("bravo", "reporter", "warning"),
					byMessage("charlie", "reporter", "warning"),
				],
				[
					"eslint: zulu (blocking)",
					"reporter: alpha (blocking)",
					"reporter: bravo (warning)",
					"reporter: charlie (warning)",
				],
			],
		])(
			"lists each message once over the lanes that stand: %s (#6085)",
			async (_name, rows, expected) => {
				const write = writes();
				await write(...rows);

				expect(write.listed().sort()).toEqual([...expected].sort());
			},
		);

		// #6085 r3: the baseline is stored after the dedupe, which now lists a
		// message once. A tool that lists it where the baseline named another
		// tool for it reports the same finding, not a new one.
		// Recurrence: eslint says `alpha`, reporter says `alpha, bravo`: the
		// baseline holds eslint's `alpha` and reporter's `bravo`, and a write where
		// eslint is silent read reporter's unchanged `alpha` as new and blocked.
		it("holds back a seen message that another tool named in the baseline (#6085)", async () => {
			const write = writes();
			const all = [
				byMessage("alpha", "eslint"),
				byMessage("alpha", "reporter"),
				byMessage("bravo", "reporter"),
			];
			expect(await write(...all)).toHaveLength(2);

			expect(await write(...all.slice(1))).toEqual([]);
		});

		// The other direction: a finding the second write replaces is new, and one
		// that has gone from the tool that named it is fixed, so a message match
		// reads only the same message at the same place and rule.
		it("still calls a replaced message new and a gone one fixed (#6085)", async () => {
			const write = writes();
			expect(
				await write(
					byMessage("alpha", "eslint"),
					byMessage("alpha", "reporter"),
					byMessage("bravo", "reporter"),
				),
			).toHaveLength(2);

			expect(
				await write(
					byMessage("alpha", "reporter"),
					byMessage("charlie", "reporter"),
				),
			).toEqual(["reporter: charlie"]);
			expect(write.resolved()).toBe(1);
		});

		// Recurrence: a message match that read the message alone held back a
		// finding on another line as seen, and one that read it exactly missed the
		// dedupe's own space fold, so a respaced row blocked.
		it("reads the seen message at its own place, through the dedupe's fold (#6085)", async () => {
			const write = writes();
			const at = (line: number, message: string, tool: string): Diagnostic => ({
				...byMessage(message, tool),
				line,
				id: [tool, message, line].join(":"),
			});
			expect(
				await write(
					at(3, "alpha", "eslint"),
					at(3, "alpha", "reporter"),
					at(3, "bravo", "reporter"),
				),
			).toHaveLength(2);

			expect(
				await write(at(3, " alpha", "reporter"), at(3, "bravo", "reporter")),
			).toEqual([]);
			expect(
				await write(at(4, "alpha", "reporter"), at(3, "bravo", "reporter")),
			).toEqual(["reporter: alpha"]);
		});

		// #6085 r4: an earlier row holds back one later row. Ids repeat or shift
		// within a lane, so a set of seen ids, or a message match beside it, held
		// back two rows for one and the added blocker never showed. Each pair of
		// writes runs both ways: the added row is new, then it is fixed.
		const mypy = (...names: Array<[column: number, name: string]>) =>
			reportEntries(
				parseMypyOutput(
					names
						.map(
							([column, name]) =>
								`test.ts:3:${column}: error: Name "${name}" is not defined  [name-defined]`,
						)
						.join("\n"),
					"test.ts",
					"/project",
				),
			) ?? [];
		const clippy = (...found: Array<[line: number, expected: string]>) =>
			readEntries(
				found
					.map(([line, expected]) =>
						JSON.stringify({
							reason: "compiler-message",
							message: {
								message: `mismatched types: expected ${expected}`,
								level: "error",
								code: { code: "E0308" },
								spans: [
									{ file_name: "test.ts", line_start: line, column_start: 5 },
								],
							},
						}),
					)
					.join("\n"),
				(o, s) => parseClippyOutput(o, "test.ts", undefined, s),
			) ?? [];
		const trivy = (...lines: number[]) =>
			parseRenderedTrivyOutput(
				JSON.stringify({
					Results: [
						{
							Target: "d.yaml",
							Misconfigurations: lines.map((StartLine) => ({
								ID: "KSV017",
								Title: "Privileged",
								Severity: "CRITICAL",
								CauseMetadata: { StartLine },
							})),
						},
					],
				}),
				() => ({ filePath: "test.ts", detail: "d.yaml" }),
			).diagnostics;
		const phpstan = (...names: string[]) =>
			readEntries(
				JSON.stringify({
					files: {
						"test.ts": {
							messages: names.map((name) => ({
								message: `Undefined variable: ${name}`,
								line: 3,
								identifier: "variable.undefined",
							})),
						},
					},
				}),
				(o, s) => parsePhpstanJson(o, "test.ts", "/project", s),
			) ?? [];
		const elsewhere = (tool: string): Diagnostic => ({
			...byMessage("zulu", tool),
			line: 9,
		});
		it.each<[string, Diagnostic[], Diagnostic[], string[]]>([
			[
				"mypy's id holds no column: a name before the seen one on its line",
				mypy([9, "x"]),
				mypy([1, "y"], [9, "x"]),
				['mypy: [name-defined] Name "y" is not defined'],
			],
			[
				"clippy's id holds no line: a second finding of one code",
				clippy([10, "i32"]),
				clippy([10, "i32"], [50, "String"]),
				["rust-clippy: mismatched types: expected String"],
			],
			[
				"clippy's one id for two findings: the added one first, the seen one moved",
				clippy([10, "i32"]),
				clippy([5, "String"], [20, "i32"]),
				["rust-clippy: mismatched types: expected String"],
			],
			[
				"the same two, the seen one first",
				clippy([10, "i32"]),
				clippy([20, "i32"], [5, "String"]),
				["rust-clippy: mismatched types: expected String"],
			],
			[
				"the same, where the tool spaced the seen one's words differently",
				clippy([10, "i32,  found bool"]),
				clippy([5, "String"], [20, "i32, found bool"]),
				["rust-clippy: mismatched types: expected String"],
			],
			[
				"trivy's copies are numbered from the top: one above the others",
				trivy(11, 21),
				trivy(5, 11, 21),
				["helm-render: [KSV017] Privileged (CRITICAL) in d.yaml:5."],
			],
			[
				"trivy's copies that all move keep their numbers",
				trivy(10, 20),
				trivy(11, 21),
				[],
			],
			[
				"phpstan's two variables that differ in case (H2)",
				phpstan("$foo"),
				phpstan("$foo", "$Foo"),
				["phpstan: Undefined variable: $Foo"],
			],
			[
				"another tool's two rows where the first tool named one",
				[byMessage("alpha", "eslint")],
				[byMessage("bravo", "reporter"), byMessage("charlie", "reporter")],
				["reporter: charlie"],
			],
			[
				"another tool's wording of one row, that tool seen elsewhere",
				[byMessage("alpha", "eslint"), elsewhere("reporter")],
				[byMessage("bravo", "reporter"), elsewhere("reporter")],
				[],
			],
		])(
			"shows each added blocker once, and calls it fixed when it goes: %s (#6085)",
			async (_name, fewer, more, added) => {
				const here = (rows: Diagnostic[]) =>
					rows.map((d) => ({ ...d, filePath: "test.ts" }));
				const write = writes();
				await write(...here(fewer));

				expect(await write(...here(more))).toEqual(added);
				expect(write.resolved()).toBe(0);
				expect(await write(...here(fewer))).toEqual([]);
				expect(write.resolved()).toBe(added.length);
			},
		);

		// #6085 r5: clippy's id names no place. Paired before the lane rule, a
		// reworded row took the baseline row of another line, and the language
		// server's wording of that line blocked as new.
		it("pairs another lane's wording of a place before a bare id (#6085)", async () => {
			const write = writes();
			const here = (rows: Diagnostic[]) =>
				rows.map((d) => ({ ...d, filePath: "test.ts" }));
			const [bool, string] = here(clippy([10, "bool"], [20, "String"]));
			await write(bool!, string!);

			expect(
				await write(...here(clippy([20, "Vec"])), {
					...bool!,
					tool: "lsp",
					id: "rust-analyzer:E0308:10",
					message: "expected bool, found integer",
				}),
			).toEqual([]);
			expect(write.resolved()).toBe(0);

			// The clippy row moved with its words, so the other lane's row at the
			// place it left is new.
			expect(
				await write(...here(clippy([30, "Vec"])), {
					...bool!,
					tool: "lsp",
					id: "rust-analyzer:E0308:20",
					line: 20,
					message: "expected char, found integer",
				}),
			).toEqual(["lsp: expected char, found integer"]);
		});

		// #6085 r4 (H3): the baseline's one row of the place is the other tool's,
		// and it is still there, so it cannot hold back the finding that returned.
		it("calls a finding that went and came back through another tool new (#6085)", async () => {
			const write = writes();
			const all = [
				byMessage("alpha", "eslint"),
				byMessage("alpha", "reporter"),
				byMessage("bravo", "reporter"),
			];
			await write(...all);
			expect(await write(...all.slice(2))).toEqual([]);

			expect(await write(...all)).toEqual(["eslint: alpha"]);
		});

		it("reports baseline issues when delta mode is disabled", async () => {
			const facts = new FactStore();
			setBaselineFacts(facts, "/project/test.ts", [
				{
					id: "old-issue",
					message: "Old",
				},
			]);

			registerRunner(
				createMockRunner({
					id: "reporter",
					appliesTo: ["jsts"],
					runResult: {
						status: "succeeded",
						diagnostics: [
							{
								id: "old-issue",
								message: "Old",
								filePath: "test.ts",
								severity: "warning",
								semantic: "warning",
								tool: "reporter",
							},
						],
						semantic: "warning",
					},
				}),
			);

			const mockPi = {
				getFlag: (f: string) => f === "no-delta",
			}; // Delta mode OFF
			const ctx = createDispatchContext("test.ts", "/project", mockPi, facts);
			const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["reporter"] }];

			const result = await dispatchForFile(ctx, groups);

			// All issues reported (no filtering)
			expect(result.diagnostics).toHaveLength(1);
		});

		it("promotes new unused-value diagnostics to blockers in delta mode", async () => {
			const facts = new FactStore();
			setBaselineFacts(facts, "/project/test.ts", []);

			registerRunner(
				createMockRunner({
					id: "reporter",
					appliesTo: ["jsts"],
					runResult: {
						status: "succeeded",
						diagnostics: [
							{
								id: "new-unused",
								message: "'x' is declared but its value is never read.",
								filePath: "test.ts",
								severity: "warning",
								semantic: "warning",
								tool: "lsp",
								code: "6133",
							},
						],
						semantic: "warning",
					},
				}),
			);

			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				{ getFlag: () => false },
				facts,
			);
			const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["reporter"] }];

			const result = await dispatchForFile(ctx, groups);

			expect(result.diagnostics).toHaveLength(1);
			expect(result.diagnostics[0].semantic).toBe("blocking");
			expect(result.diagnostics[0].severity).toBe("error");
			expect(result.hasBlockers).toBe(true);
		});

		it("never promotes a runner fault to a blocker when its message names an unused value (#4130)", async () => {
			// Recurrence (CodeRabbit review of #4934): `faultResult`
			// is a warning by construction. A new fault whose message names an
			// unused value reached `promoteDeltaFindingsToBlockers` in the delta, which
			// raised it to `blocking`, so a tool that broke entered the blocker map
			// (#3814).
			const facts = new FactStore();
			setBaselineFacts(facts, "/project/test.ts", []);

			registerRunner(
				createMockRunner({
					id: "reporter",
					appliesTo: ["jsts"],
					runResult: unusedNamingFault(),
				}),
			);

			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				{ getFlag: () => false },
				facts,
			);
			const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["reporter"] }];

			const result = await dispatchForFile(ctx, groups);

			expect(result.diagnostics).toHaveLength(1);
			expect(result.diagnostics[0].semantic).toBe("warning");
			expect(result.diagnostics[0].severity).toBe("warning");
			expect(result.hasBlockers).toBe(false);
		});

		it("keeps a held-back runner fault a warning, so the record never holds it as a blocker (#4130)", async () => {
			// Recurrence: the same fault on the next edit is no longer new, so the
			// delta holds it back as already seen. That is the second caller of the
			// promotion seam (`heldBackPromoted`), which must leave the fault a warning.
			const facts = new FactStore();
			setBaselineFacts(facts, "/project/test.ts", [
				...unusedNamingFault().diagnostics,
			]);

			registerRunner(
				createMockRunner({
					id: "reporter",
					appliesTo: ["jsts"],
					runResult: unusedNamingFault(),
				}),
			);

			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				{ getFlag: () => false },
				facts,
			);
			const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["reporter"] }];

			const result = await dispatchForFile(ctx, groups);

			expect(result.heldBackPromoted?.map((d) => d.semantic)).toEqual([
				"warning",
			]);
			expect(result.hasBlockers).toBe(false);
		});

		it("states why a delta-promoted unused finding blocks, once for several items (#3218)", async () => {
			// Recurrence (2026-09-19 live session): the agent's own edit promoted
			// two hint-severity ts:6133 findings to `blocking`, but the STOP block
			// gave only the tier, so the agent re-ran lens_diagnostics to reconcile
			// "all listed items are ℹ️ tier" with the blocker header.
			const facts = new FactStore();
			setBaselineFacts(facts, "/project/test.ts", []);

			registerRunner(
				createMockRunner({
					id: "reporter",
					appliesTo: ["jsts"],
					runResult: {
						status: "succeeded",
						diagnostics: [
							{
								id: "new-unused-a",
								message: "'tmpdir' is declared but its value is never read.",
								filePath: "test.ts",
								line: 12,
								severity: "hint",
								semantic: "none",
								tool: "lsp",
								code: "6133",
							},
							{
								id: "new-unused-b",
								message:
									"'FetchError' is declared but its value is never read.",
								filePath: "test.ts",
								line: 18,
								severity: "hint",
								semantic: "none",
								tool: "lsp",
								code: "6133",
							},
						],
						semantic: "warning",
					},
				}),
			);

			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				{ getFlag: () => false },
				facts,
			);
			const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["reporter"] }];

			const result = await dispatchForFile(ctx, groups);

			expect(result.hasBlockers).toBe(true);
			expect(result.blockerOutput).toContain(
				"🔴 STOP — 2 issue(s) must be fixed",
			);
			const reason =
				"new in this edit → blocks in delta mode; pre-existing unused declarations only advise.";
			expect(result.blockerOutput).toContain(reason);
			// One line, never per-item boilerplate.
			expect(result.blockerOutput.split(reason)).toHaveLength(2);
		});

		it("does not stamp the promotion reason on a natively blocking or baseline-preexisting unused finding (#3218)", async () => {
			// Recurrence guard for the negative direction: only findings the
			// promotion seam actually raised carry the reason. A natively blocking
			// unused finding (already error/blocking) and a baseline-preexisting
			// unused finding must render with no reason note, or every blocker
			// would claim it was promoted.
			const facts = new FactStore();
			setBaselineFacts(facts, "/project/test.ts", [
				{
					id: "old-unused",
					message: "'preexisting' is declared but its value is never read.",
					filePath: "test.ts",
					line: 30,
					severity: "hint",
					semantic: "none",
					tool: "lsp",
					code: "6133",
				},
			]);

			registerRunner(
				createMockRunner({
					id: "reporter",
					appliesTo: ["jsts"],
					runResult: {
						status: "succeeded",
						diagnostics: [
							{
								id: "native-unused",
								message: "'kept' is declared but its value is never read.",
								filePath: "test.ts",
								line: 5,
								severity: "error",
								semantic: "blocking",
								tool: "lsp",
								code: "6133",
							},
							{
								id: "old-unused",
								message:
									"'preexisting' is declared but its value is never read.",
								filePath: "test.ts",
								line: 30,
								severity: "hint",
								semantic: "none",
								tool: "lsp",
								code: "6133",
							},
						],
						semantic: "warning",
					},
				}),
			);

			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				{ getFlag: () => false },
				facts,
			);
			const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["reporter"] }];

			const result = await dispatchForFile(ctx, groups);

			expect(result.hasBlockers).toBe(true);
			expect(result.blockerOutput).toContain(
				"🔴 STOP — 1 issue(s) must be fixed",
			);
			expect(result.blockerOutput).not.toContain(
				"new in this edit → blocks in delta mode",
			);
		});

		// #6636: a write tells only the warnings it can call new. These rows are
		// not such warnings, or have their own tool's word.
		describe("what a write tells of rows with no snapshot row (#6636)", () => {
			const row = (fields: Partial<Diagnostic>): Diagnostic => ({
				id: "row",
				message: "a row",
				filePath: "test.ts",
				line: 3,
				severity: "warning",
				semantic: "warning",
				tool: "reporter",
				rule: "some-rule",
				...fields,
			});
			const edits = (flag?: string) => {
				const facts = new FactStore();
				return async (
					result: Partial<RunnerResult>,
					content = "code\n".repeat(20),
					line = 9,
				) => {
					registry = new RunnerRegistry();
					registerRunner(
						createMockRunner({
							id: "reporter",
							appliesTo: ["jsts"],
							runResult: {
								status: "succeeded",
								diagnostics: [],
								semantic: "warning",
								...result,
							},
						}),
					);
					const ctx = createDispatchContext(
						"test.ts",
						"/project",
						{ getFlag: (name: string) => name === flag },
						facts,
						undefined,
						[{ start: line, end: line }],
					);
					facts.setFileFact(ctx.filePath, "file.content", content);
					const told = await dispatchForFile(ctx, [
						{ mode: "all", runnerIds: ["reporter"] },
					]);
					return told.diagnostics.map((d) => d.message);
				};
			};

			// Recurrence: a filter on the tier alone hid a tool's failure, an error
			// its config does not let block, and an unused value that blocks.
			it.each([
				["a tool's fault", unusedNamingFault().diagnostics],
				["an error that does not block", [row({ reportedSeverity: "error" })]],
				[
					"a warning its class makes a blocker",
					[row({ tool: "eslint", rule: "no-unused-vars" })],
				],
			])("first edit elsewhere: tells %s", async (_, diagnostics) => {
				expect(await edits()({ diagnostics })).toHaveLength(1);
			});

			const both = {
				diagnostics: [
					row({ message: "from one", serverId: "one" }),
					row({ message: "from two", serverId: "two" }),
				],
			};
			// Recurrence: a run is one answer of several servers, so a server that
			// was slow on the last write had its old rows told as new.
			it("next edit: tells no row of a server that was silent in a run that answered", async () => {
				const edit = edits();
				await edit({ unconfirmedServerIds: ["one"] });

				expect(await edit(both)).toEqual(["from two"]);
			});

			it("next edit: tells a row of the server that answered in a run that did not", async () => {
				const edit = edits();
				await edit({ inconclusive: true, answeredServerIds: ["two"] });

				expect(await edit(both)).toEqual(["from two"]);
			});

			// Recurrence: a write that renamed an unused function said nothing of
			// the new one: the rule and line were those of the old.
			it("next edit: tells the finding a rewritten line has under its old id", async () => {
				const edit = edits();
				const unused = (name: string) => ({
					diagnostics: [
						row({
							line: 1,
							message: `${name} is unused`,
							tool: "biome",
							rule: "lint/correctness/noUnusedVariables",
						}),
					],
				});
				await edit(unused("one"), "function one() {}\n", 1);

				expect(await edit(unused("two"), "function two() {}\n", 1)).toEqual([
					"two is unused",
				]);
			});

			// Recurrence: the old row's line number is of the old text, so the new
			// edit's range says nothing of it.
			it("next edit: an old warning moves off the edited line and is not told", async () => {
				const edit = edits("lens-warnings-as-errors");
				const at = (line: number) => ({
					diagnostics: [row({ line, id: `row:${line}` })],
				});
				await edit(at(2), "a\nold\n", 1);

				expect(await edit(at(3), "a\nadded\nold\n", 2)).toEqual([]);
			});

			// #6636 r3: several current copies of one old row pair with the copy on
			// a line the edit did not write, so the copy on a written line is told.
			const pairRow = (
				line: number,
				kind: "unused" | "unusedHint" | "warning",
			): Diagnostic => {
				if (kind === "warning")
					return row({
						id: `reporter:no-alert:${line}`,
						line,
						message: "unexpected alert",
						tool: "reporter",
						rule: "no-alert",
					});
				return row({
					id: `reporter:no-unused-vars:${line}`,
					line,
					message: "UNUSED_A is unused",
					tool: "reporter",
					rule: "no-unused-vars",
					...(kind === "unusedHint"
						? { severity: "hint", semantic: "none", code: "6133" }
						: {}),
				});
			};
			const pairWrites = (flag?: string) => {
				const facts = new FactStore();
				const write = async (
					content: string,
					ranges: Array<{ start: number; end: number }>,
					diagnostics: Diagnostic[],
				) => {
					registry = new RunnerRegistry();
					registerRunner(
						createMockRunner({
							id: "reporter",
							appliesTo: ["jsts"],
							runResult: {
								status: "succeeded",
								diagnostics,
								semantic: "warning",
							},
						}),
					);
					const ctx = createDispatchContext(
						"test.ts",
						"/project",
						{ getFlag: (name: string) => name === flag },
						facts,
						undefined,
						ranges,
					);
					facts.setFileFact(ctx.filePath, "file.content", content);
					return dispatchForFile(ctx, [
						{ mode: "all", runnerIds: ["reporter"] },
					]);
				};
				return write;
			};
			const lines = (
				...rows: Array<[number, "unused" | "unusedHint" | "warning"]>
			) => rows.map(([line, kind]) => pairRow(line, kind));

			it("copy added above an old warning tells the written copy's line", async () => {
				const write = pairWrites();
				await write(
					"a\nb\nc\nd\ne\nwarn\n",
					[{ start: 1, end: 6 }],
					lines([6, "warning"]),
				);
				const result = await write(
					"a\nwarn\nb\nc\nd\ne\nwarn\n",
					[{ start: 2, end: 2 }],
					lines([2, "warning"], [7, "warning"]),
				);
				expect(result.diagnostics.map((d) => d.line)).toEqual([2]);
				expect(result.heldBackNotes?.map((d) => d.line)).toEqual([7]);
			});

			it("copy added above an old promoted unused warning tells the new blocker", async () => {
				const write = pairWrites();
				await write(
					"a\nb\nc\nd\ne\nUNUSED_A\n",
					[{ start: 1, end: 6 }],
					lines([6, "unused"]),
				);
				const result = await write(
					"a\nUNUSED_A\nb\nc\nd\ne\nUNUSED_A\n",
					[{ start: 2, end: 2 }],
					lines([2, "unused"], [7, "unused"]),
				);
				expect(result.blockers.map((d) => d.line)).toEqual([2]);
				expect(result.heldBackPromoted?.map((d) => d.line)).toEqual([7]);
			});

			it("copy added above an old promoted hint unused warning tells the new blocker", async () => {
				const write = pairWrites("lens-warnings-as-errors");
				await write(
					"a\nb\nc\nd\ne\nUNUSED_A\n",
					[{ start: 1, end: 6 }],
					lines([6, "unusedHint"]),
				);
				const result = await write(
					"a\nUNUSED_A\nb\nc\nd\ne\nUNUSED_A\n",
					[{ start: 2, end: 2 }],
					lines([2, "unusedHint"], [7, "unusedHint"]),
				);
				expect(result.blockers.map((d) => d.line)).toEqual([2]);
				expect(result.heldBackPromoted?.map((d) => d.line)).toEqual([7]);
			});

			it("a new unused warning on a written line and the old one elsewhere tells the new one", async () => {
				const write = pairWrites("lens-warnings-as-errors");
				await write(
					"a\nb\nc\nd\ne\nUNUSED_A\n",
					[{ start: 1, end: 6 }],
					lines([6, "unusedHint"]),
				);
				const result = await write(
					"a\nUNUSED_A\nc\nd\ne\nUNUSED_A\n",
					[{ start: 2, end: 2 }],
					lines([2, "unusedHint"], [6, "unusedHint"]),
				);
				expect(result.blockers.map((d) => d.line)).toEqual([2]);
				expect(result.heldBackPromoted?.map((d) => d.line)).toEqual([6]);
			});

			it("copy added above an old error tells the new blocker and holds the old one", async () => {
				const write = pairWrites();
				const errorAt = (line: number): Diagnostic => ({
					...pairRow(line, "warning"),
					id: `reporter:err-a:${line}`,
					message: "A error",
					rule: "err-a",
					severity: "error",
					semantic: "blocking",
				});
				await write(
					"a\nb\nc\nd\ne\nERR\n",
					[{ start: 1, end: 6 }],
					[errorAt(6)],
				);
				const result = await write(
					"a\nERR\nb\nc\nd\ne\nERR\n",
					[{ start: 2, end: 2 }],
					[errorAt(2), errorAt(7)],
				);
				expect(result.blockers.map((d) => d.line)).toEqual([2]);
				expect(result.heldBackBlockers?.map((d) => d.line)).toEqual([7]);
			});

			it("a changed message at a moved line is still a new blocker", async () => {
				const write = pairWrites();
				const errorAt = (line: number, message: string): Diagnostic => ({
					...pairRow(line, "warning"),
					id: `reporter:err-a:${line}`,
					message,
					rule: "err-a",
					severity: "error",
					semantic: "blocking",
				});
				await write(
					"a\nb\nc\nd\ne\nERR\n",
					[{ start: 1, end: 6 }],
					[errorAt(6, "A error")],
				);
				const result = await write(
					"a\nb\nc\nd\ne\nnew\nERR\n",
					[{ start: 6, end: 6 }],
					[errorAt(7, "B error")],
				);
				expect(result.blockers.map((d) => d.line)).toEqual([7]);
				expect(result.blockerOutput).toContain(
					"🔴 STOP — 1 issue(s) must be fixed:",
				);
				expect(result.heldBackBlockers ?? []).toEqual([]);
			});

			it("pairs an old row with the unwritten copy on its own line before another", async () => {
				const write = pairWrites();
				await write(
					"warn\nclean\nwarn\n",
					[{ start: 1, end: 3 }],
					lines([3, "warning"]),
				);
				const result = await write(
					"warn\nother\nwarn\n",
					[{ start: 2, end: 2 }],
					lines([1, "warning"], [3, "warning"]),
				);
				expect(result.diagnostics.map((d) => d.line)).toEqual([1]);
				expect(result.heldBackNotes?.map((d) => d.line)).toEqual([3]);
			});

			it("tells a new unused warning when the other tool's old row sat at its line", async () => {
				const facts = new FactStore();
				let silent = false;
				registry = new RunnerRegistry();
				const row = (
					tool: string,
					line: number,
					message: string,
				): Diagnostic => ({
					id: `${tool}:no-unused-vars`,
					message,
					filePath: "test.ts",
					line,
					column: 1,
					severity: "warning",
					semantic: "warning",
					tool,
					rule: "no-unused-vars",
				});
				for (const tool of ["A", "B"]) {
					registerRunner(
						asRunner({
							id: tool,
							appliesTo: ["jsts"],
							priority: 10,
							run: async (): Promise<RunnerResult> => {
								if (tool === "A")
									return {
										status: "succeeded",
										diagnostics: silent
											? []
											: [row("A", 2, "UNUSED_A is unused")],
										semantic: "warning",
									};
								return {
									status: "succeeded",
									diagnostics: silent
										? [row("B", 2, "UNUSED_B is unused")]
										: [],
									semantic: "warning",
								};
							},
						}),
					);
				}
				const write = async (content: string) => {
					const ctx = createDispatchContext(
						"test.ts",
						"/project",
						{ getFlag: () => false },
						facts,
						undefined,
						[{ start: 2, end: 2 }],
					);
					facts.setFileFact(ctx.filePath, "file.content", content);
					return dispatchForFile(ctx, [{ mode: "all", runnerIds: ["A", "B"] }]);
				};
				await write("a\nUNUSED_A\nc\n");
				silent = true;
				const result = await write("a\nUNUSED_B\nc\n");
				expect(result.blockers.map((d) => d.line)).toEqual([2]);
				expect(result.heldBackPromoted).toBeUndefined();
			});
		});

		it("does not cross-contaminate delta baselines across cwds sharing a relative path (refs #2489)", async () => {
			// Simulates the warm `pilens_analyze` MCP route: one `FactStore`
			// instance (production's module-scope `sessionFacts` singleton)
			// serving delta-mode dispatches for many different project roots
			// over its lifetime, real `createDispatchContext` + `dispatchForFile`
			// call path throughout — no hand-fed context.
			const facts = new FactStore();
			registerRunner(
				asRunner({
					id: "reporter",
					appliesTo: ["jsts"],
					priority: 10,
					async run(ctx): Promise<RunnerResult> {
						// Project A and project B each have their own `src/index.ts`;
						// the runner reports issue ids specific to whichever absolute
						// file it was actually invoked on.
						const diagnostics: Diagnostic[] = ctx.cwd.includes("projecta")
							? [
									{
										id: "issue-1",
										message: "A's issue",
										filePath: "src/index.ts",
										severity: "error",
										semantic: "blocking",
										tool: "reporter",
									},
								]
							: [
									{
										id: "issue-1",
										message: "B's issue (id collides with A's by coincidence)",
										filePath: "src/index.ts",
										severity: "error",
										semantic: "blocking",
										tool: "reporter",
									},
									{
										id: "issue-2",
										message: "B's second issue",
										filePath: "src/index.ts",
										severity: "error",
										semantic: "blocking",
										tool: "reporter",
									},
								];
						return {
							status: "succeeded",
							diagnostics,
							semantic: "blocking",
						};
					},
				}),
			);
			const groups: RunnerGroup[] = [{ mode: "all", runnerIds: ["reporter"] }];

			// Project A's first-ever delta-mode dispatch of its `src/index.ts`
			// on the shared warm FactStore. This stores A's baseline.
			const ctxA = createDispatchContext(
				"src/index.ts",
				"/projecta",
				{ getFlag: () => false },
				facts,
			);
			await dispatchForFile(ctxA, groups);

			// Project B's first-ever delta-mode dispatch of ITS OWN
			// `src/index.ts` — a different absolute file under a different
			// project root, which shares only the relative path with A's.
			// B has never been dispatched before, so nothing should read as
			// "already seen": both of B's diagnostics must be reported.
			const ctxB = createDispatchContext(
				"src/index.ts",
				"/projectb",
				{ getFlag: () => false },
				facts,
			);
			const resultB = await dispatchForFile(ctxB, groups);

			expect(resultB.diagnostics.map((d) => d.id).sort()).toEqual([
				"issue-1",
				"issue-2",
			]);
		});
	});

	describe("Conditional Runners (when)", () => {
		it("skips the conditional runner when its condition evaluates to false", async () => {
			registerRunner(
				createConditionalRunner("conditional", (ctx) => ctx.autofix),
			);

			const mockPi = { getFlag: () => false };
			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				mockPi,
				new FactStore(),
			);
			const groups: RunnerGroup[] = [
				{ mode: "all", runnerIds: ["conditional"] },
			];

			const result = await dispatchForFile(ctx, groups);

			expect(ctx.autofix).toBe(false);
			expect(result.diagnostics).toHaveLength(0);
		});

		it("skips a runner whose when() throws and continues with the others", async () => {
			registerRunner(
				createMockRunner({
					id: "throws-when",
					appliesTo: ["jsts"],
					when: async () => {
						throw new Error("bad precondition");
					},
					runResult: {
						status: "succeeded",
						diagnostics: [
							{
								id: "should-not-run",
								message: "should not run",
								filePath: "test.ts",
								severity: "warning",
								semantic: "warning",
								tool: "throws-when",
							},
						],
						semantic: "warning",
					},
				}),
			);
			registerRunner(createWarningRunner("healthy"));

			const ctx = createMockContext("test.ts");
			const groups: RunnerGroup[] = [
				{ mode: "all", runnerIds: ["throws-when", "healthy"] },
			];

			const result = await dispatchForFile(ctx, groups);

			expect(result.diagnostics.map((d) => d.id)).toEqual(["healthy-warning"]);
			// #4484 round 3 (R1): a precondition that threw never decided the
			// runner does not apply, so its skip reaches no verdict. Recurrence:
			// the throw read as "not applicable", a verdict, and retired the
			// runner's recorded blockers while they were on disk.
			expect(result.inconclusiveSources?.runnerIds).toEqual(["throws-when"]);
		});

		it("counts a precondition that declines as a verdict (#4484 round 3)", async () => {
			registerRunner(createConditionalRunner("declines", () => false));
			const result = await dispatchForFile(createMockContext("test.ts"), [
				{ mode: "all", runnerIds: ["declines"] },
			]);
			expect(result.inconclusiveSources).toBeUndefined();
		});
	});

	// #4484 round 3 (R4): lines an earlier write owed a runner because it
	// reached no verdict join that runner's range, and only that runner's.
	// Recurrence: a blocker first written while its runner had no verdict was
	// withheld as out of range on the next write and never recorded (TLC
	// MutOwedRanges, witness row 15).
	describe("owed ranges (#4484 round 3)", () => {
		it("widens only the owing runner's range", async () => {
			const seen = new Map<string, unknown>();
			for (const id of ["owed", "settled"]) {
				registerRunner(
					asRunner({
						id,
						appliesTo: ["jsts"],
						priority: 1,
						run: async (ctx) => {
							seen.set(id, ctx.modifiedRanges);
							return { status: "succeeded", diagnostics: [], semantic: "none" };
						},
					}),
				);
			}
			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				{ getFlag: () => false },
				new FactStore(),
				undefined,
				[{ start: 1, end: 1 }],
			);
			await dispatchForFile(
				{ ...ctx, owedRanges: new Map([["owed", [{ start: 2, end: 3 }]]]) },
				[{ mode: "all", runnerIds: ["owed", "settled"] }],
			);
			expect(seen.get("owed")).toEqual([{ start: 1, end: 3 }]);
			expect(seen.get("settled")).toEqual([{ start: 1, end: 1 }]);
		});

		// A collect-later run settles on its own and owes the next write
		// nothing. Recurrence: unmarked, a runner deferred on every write would
		// owe every edited line for good and widen each later edit's range.
		it("names a collect-later run in flight apart from the runners that owe", async () => {
			registerRunner(createCleanRunner("slow"));
			observeRunnerLatency({
				projectRoot: "/project",
				runnerId: "slow",
				durationMs: 60_000,
			});
			try {
				const ctx = createDispatchContext(
					"test.ts",
					"/project",
					{ getFlag: () => false },
					new FactStore(),
					undefined,
					[{ start: 1, end: 1 }],
					"/project",
					1,
				);
				const result = await dispatchForFile(ctx, [
					{ mode: "all", runnerIds: ["slow"] },
				]);
				expect(result.inconclusiveSources?.runnerIds).toEqual(["slow"]);
				expect(result.inconclusiveSources?.collectLaterRunnerIds).toEqual([
					"slow",
				]);
			} finally {
				resetObservedRunnerLatency();
				resetPendingRunnerFindings();
			}
		});
	});

	// #4509: napi runs under Gate B while it holds a recorded blocker, beside
	// the ast-grep server whose copies carry another identity.
	describe("covered runs (#4509)", () => {
		const finding = (
			line: number,
			serverId?: string,
			over: Partial<Diagnostic> = {},
		): Diagnostic => ({
			id: `f-${line}`,
			message: "Function returns 'unknown'",
			filePath: "test.ts",
			line,
			severity: "error",
			semantic: "blocking",
			tool: serverId ? "lsp" : "ast-grep-napi",
			// The spellings each runner gives one rule: the server's LSP copy
			// carries its source, napi's the rule id. The overlap dedupe keys on
			// the normalized rule (#4629), so the two name one finding there.
			// `laneCopyStandsFor` still decides what a settled run records.
			rule: serverId ? "ast-grep:no-unknown-returns" : "no-unknown-returns",
			...(serverId && { serverId }),
			...over,
		});
		const register = (laneAnswers: boolean, lane: Partial<Diagnostic> = {}) => {
			registerRunner(
				asRunner({
					id: "lane",
					appliesTo: ["jsts"],
					priority: 1,
					run: async () => ({
						status: "succeeded",
						// A silent server delivers none of its copies.
						diagnostics: laneAnswers ? [finding(3, "srv", lane)] : [],
						semantic: "blocking",
						...(!laneAnswers && { unconfirmedServerIds: ["srv"] }),
					}),
				}),
			);
			registerRunner(
				asRunner({
					id: "peer",
					appliesTo: ["jsts"],
					priority: 2,
					run: async () => ({
						status: "succeeded",
						diagnostics: [finding(3), finding(5)],
						semantic: "blocking",
						coveredBy: { runnerId: "lane", serverId: "srv" },
					}),
				}),
			);
		};
		const run = async (withSemantic = false) => {
			const ctx = createDispatchContext(
				"test.ts",
				"/project",
				{ getFlag: () => false },
				new FactStore(),
			);
			const result = await dispatchForFile(ctx, [
				{ mode: "all", runnerIds: ["lane", "peer"] },
			]);
			return result.diagnostics
				.map(
					(d) =>
						`${d.runnerId}@${d.line}${withSemantic ? `:${d.semantic}` : ""}`,
				)
				.sort();
		};

		// Recurrence (#4491 row 18b, probe P35): the run and the lane both
		// delivered the finding on the line the lane flagged: one finding,
		// listed twice in the STOP block.
		it("drops a covered run's finding where its answering lane flagged the line", async () => {
			register(true);
			expect(await run()).toEqual(["lane@3", "peer@5"]);
		});

		// Recurrence (#4491 row 26, probe P33): a covered run's verdict with
		// its lane silent is the only reading of the bytes; dropping or
		// voiding it would retire napi's blocker with the violation on disk.
		it("delivers a covered run's findings when its lane is silent", async () => {
			register(false);
			expect(await run()).toEqual(["peer@3", "peer@5"]);
		});

		// Recurrence (#4529 review R1, probe P45): the drop keyed by line
		// alone, so a team sgconfig's server flagging another rule on napi's
		// blocker line swapped napi's blocker out, or at warning left `✓ clean`.
		it("keeps a covered run's finding where its lane flagged another rule on the line", async () => {
			register(true, { rule: "ast-grep:other-rule" });
			expect(await run()).toEqual(["lane@3", "peer@3", "peer@5"]);
		});

		// Recurrence (#4529 review R1): a team sgconfig can downgrade the same
		// rule, and the server's warning copy then stood for napi's blocker,
		// so nothing blocked. The blocker is still the one delivered; the
		// overlap dedupe (#4629) absorbs the weaker copy of the same finding
		// into it, where it used to list both.
		it("keeps a covered run's blocker where its lane's copy of the rule is weaker", async () => {
			register(true, { severity: "warning", semantic: "warning" });
			expect(await run(true)).toEqual(["peer@3:blocking", "peer@5:blocking"]);
		});

		// A cover may name a runner and no server (`coveredBy.serverId` is
		// optional). Reading every finding as that lane's copy would drop the
		// run's own findings that no lane delivers.
		it("reads only the lane runner's copies when the cover names no server", async () => {
			registerRunner(
				asRunner({
					id: "lane",
					appliesTo: ["jsts"],
					priority: 1,
					run: async () => ({
						status: "succeeded",
						diagnostics: [finding(3)],
						semantic: "blocking",
					}),
				}),
			);
			registerRunner(
				asRunner({
					id: "peer",
					appliesTo: ["jsts"],
					priority: 2,
					run: async () => ({
						status: "succeeded",
						diagnostics: [finding(3), finding(5)],
						semantic: "blocking",
						coveredBy: { runnerId: "lane" },
					}),
				}),
			);
			expect(await run()).toEqual(["lane@3", "peer@5"]);
		});

		// #6201 r8 (V7-1): a covered skip defers to its lane's answer, and a
		// skip is never an answer, whatever its reason. The r7 head read a lane
		// that skipped `no-files-matched` as answered, so a skip that deferred
		// to it stood as a verdict on bytes nothing read.
		it.each([
			["answered", { status: "succeeded" as const }, false],
			[
				"skipped as no-files-matched",
				{ status: "skipped" as const, skipReason: "no-files-matched" as const },
				true,
			],
		])(
			"voids a covered skip only when its lane did not answer: lane %s",
			async (_how, laneResult, voided) => {
				registerRunner(
					asRunner({
						id: "lane",
						appliesTo: ["jsts"],
						priority: 1,
						run: async () => ({
							...laneResult,
							diagnostics: [],
							semantic: "none",
						}),
					}),
				);
				registerRunner(
					asRunner({
						id: "peer",
						appliesTo: ["jsts"],
						priority: 2,
						run: async () => ({
							status: "skipped",
							diagnostics: [],
							semantic: "none",
							skipReason: "covered-by-primary",
							coveredBy: { runnerId: "lane" },
						}),
					}),
				);
				const ctx = createDispatchContext(
					"test.ts",
					"/project",
					{ getFlag: () => false },
					new FactStore(),
				);
				const result = await dispatchForFile(ctx, [
					{ mode: "all", runnerIds: ["lane", "peer"] },
				]);
				expect(
					result.inconclusiveSources?.runnerIds?.includes("peer") ?? false,
				).toBe(voided);
			},
		);
	});

	// #2337: ast-grep-napi declares skipTestFiles: true, but that flag was only
	// enforced in RunnerRegistry.getForKind. The jsts write-group path
	// (clients/dispatch/plan.ts) resolves runners by id via registry.get() and
	// runs them through runGroup, which never consulted skipTestFiles — so a
	// runner declaring the flag still ran, and reported findings, on test files.
	describe("skipTestFiles (dispatcher-level gate, #2337)", () => {
		const skipRunnerResult = () => ({
			status: "succeeded" as const,
			diagnostics: [
				{
					id: "napi-finding",
					message: "should not fire on test files",
					filePath: "auth.test.ts",
					severity: "warning" as const,
					semantic: "warning" as const,
					tool: "skip-test-runner",
				},
			],
			semantic: "warning" as const,
		});

		it("skips a skipTestFiles runner via the group/plan path on a test file", async () => {
			registerRunner(
				createMockRunner({
					id: "skip-test-runner",
					appliesTo: ["jsts"],
					skipTestFiles: true,
					runResult: skipRunnerResult(),
				}),
			);

			const ctx = createMockContext("auth.test.ts");
			const groups: RunnerGroup[] = [
				{
					mode: "all",
					runnerIds: ["skip-test-runner"],
					filterKinds: ["jsts"],
				},
			];

			const result = await dispatchForFile(ctx, groups);

			expect(result.diagnostics).toHaveLength(0);
			const report = getLatencyReports().at(-1);
			expect(
				report?.runners.find((r) => r.runnerId === "skip-test-runner")?.status,
			).toBe("test_file_skipped");
		});

		it("still runs a skipTestFiles runner on a non-test file", async () => {
			registerRunner(
				createMockRunner({
					id: "skip-test-runner",
					appliesTo: ["jsts"],
					skipTestFiles: true,
					runResult: skipRunnerResult(),
				}),
			);

			const ctx = createMockContext("auth.ts");
			const groups: RunnerGroup[] = [
				{
					mode: "all",
					runnerIds: ["skip-test-runner"],
					filterKinds: ["jsts"],
				},
			];

			const result = await dispatchForFile(ctx, groups);

			expect(result.diagnostics.map((d) => d.id)).toEqual(["napi-finding"]);
		});

		it("still runs a runner that does not declare skipTestFiles on a test file", async () => {
			registerRunner(
				createMockRunner({
					id: "plain-runner",
					appliesTo: ["jsts"],
					runResult: {
						status: "succeeded",
						diagnostics: [
							{
								id: "plain-finding",
								message: "runs on test files too",
								filePath: "auth.test.ts",
								severity: "warning",
								semantic: "warning",
								tool: "plain-runner",
							},
						],
						semantic: "warning",
					},
				}),
			);

			const ctx = createMockContext("auth.test.ts");
			const groups: RunnerGroup[] = [
				{
					mode: "all",
					runnerIds: ["plain-runner"],
					filterKinds: ["jsts"],
				},
			];

			const result = await dispatchForFile(ctx, groups);

			expect(result.diagnostics.map((d) => d.id)).toEqual(["plain-finding"]);
			const report = getLatencyReports().at(-1);
			expect(
				report?.runners.find((r) => r.runnerId === "plain-runner")?.status,
			).toBe("succeeded");
		});

		it("does not fire onRunnerResult for a skipTestFiles runner on a test file", async () => {
			registerRunner(
				createMockRunner({
					id: "skip-test-runner",
					appliesTo: ["jsts"],
					skipTestFiles: true,
					runResult: skipRunnerResult(),
				}),
			);

			const ctx = createMockContext("auth.test.ts");
			const ids: string[] = [];
			await runDispatchForFile(
				ctx,
				[{ mode: "all", runnerIds: ["skip-test-runner"] }],
				registry,
				(id) => ids.push(id),
			);

			expect(ids).toEqual([]);
		});
	});

	describe("Per-runner result sink (onRunnerResult)", () => {
		it("fires once per executed runner with its exact result incl. failureKind", async () => {
			registerRunner(
				asRunner({
					id: "ok",
					appliesTo: ["jsts"],
					priority: 10,
					async run() {
						return {
							status: "succeeded",
							diagnostics: [
								{
									id: "d1",
									message: "m",
									filePath: "test.ts",
									severity: "warning",
									semantic: "warning",
									tool: "ok",
								},
							],
							semantic: "warning",
						};
					},
				}),
			);
			registerRunner({
				id: "boom",
				appliesTo: ["jsts"],
				priority: 11,
				async run() {
					throw new Error("kaboom");
				},
			});

			const ctx = createMockContext("test.ts");
			const seen: Array<{
				id: string;
				status: string;
				kind: string | undefined;
				diags: number;
			}> = [];
			await runDispatchForFile(
				ctx,
				[{ mode: "all", runnerIds: ["ok", "boom"] }],
				registry,
				(id, result) =>
					seen.push({
						id,
						status: result.status,
						kind: result.failureKind,
						diags: result.diagnostics.length,
					}),
			);

			expect(seen).toEqual([
				{ id: "ok", status: "succeeded", kind: undefined, diags: 1 },
				{ id: "boom", status: "failed", kind: "exception", diags: 0 },
			]);
		});

		it("does not fire for when-skipped or unregistered runners", async () => {
			registerRunner(
				asRunner({
					id: "skipme",
					appliesTo: ["jsts"],
					priority: 10,
					when: async () => false,
					async run() {
						return { status: "succeeded", diagnostics: [], semantic: "none" };
					},
				}),
			);

			const ctx = createMockContext("test.ts");
			const ids: string[] = [];
			await runDispatchForFile(
				ctx,
				[{ mode: "all", runnerIds: ["skipme", "ghost"] }],
				registry,
				(id) => ids.push(id),
			);

			expect(ids).toEqual([]);
		});
	});
});

// Helper function
function createMockContext(filePath: string) {
	return createDispatchContext(
		filePath,
		"/project",
		{
			getFlag: (flag: string) => flag === "no-delta",
		},
		new FactStore(),
	);
}

/**
 * A runner fault built by the production constructor (`faultResult`), whose
 * own message names an unused value. That word is the trigger the delta's
 * unused-value promotion reads.
 */
function unusedNamingFault(): RunnerResult {
	return faultResult(
		{
			kind: "server_error",
			failureMessage: "unused-variable check exited 2",
		},
		{
			id: "lsp:server-error:0",
			message: "LSP server failed: unused-variable check exited 2",
			filePath: "test.ts",
			line: 1,
			column: 1,
			tool: "lsp",
		},
	);
}

function setBaselineFacts(
	facts: FactStore,
	normalizedFilePath: string,
	diagnostics: unknown[],
): void {
	const absKey = `session.baseline.${normalizeMapKey(normalizedFilePath)}`;
	facts.setBoundedSessionFact(absKey, diagnostics);
	// A dispatch stores who answered beside its snapshot (#6636).
	facts.setBoundedSessionFact(earlierLookFactKey(normalizedFilePath), {
		runnerIds: new Set(["reporter"]),
		serverIds: new Set(),
		silentServerIds: new Set(),
	});
}
