import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunnerGroup } from "../../../../clients/dispatch/types.js";
import { plantGateConfig } from "../../../support/gate-config-fixtures.js";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";
import { asRunner } from "../../../support/runner-double.js";

const safeSpawnAsync = vi.fn();

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	safeSpawnAsync,
}));

// The eslint runner resolves its binary and probes availability through
// runner-helpers; both are environment, not behavior under test (#448). The
// probe stub answers available so every case reaches the spawn seam.
vi.mock(
	"../../../../clients/dispatch/runners/utils/runner-helpers.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../../clients/dispatch/runners/utils/runner-helpers.js")
		>()),
		resolveToolCommand: vi.fn(() => "eslint"),
		createCwdCachedProbe: vi.fn(() => {
			const probe = async () => true;
			(probe as unknown as Record<string, unknown>).getVerdict = () => ({
				outcome: "available",
				classification: "probe-success",
			});
			(probe as unknown as Record<string, unknown>).reset = () => {};
			return probe;
		}),
	}),
);

// The eslint gate asks `tool-config-presence.ts`, which reads the real filesystem;
// these tests plant their own workspaces, so each plants the eslint config the
// gate needs. Config discovery is not what this suite tests.

function createCtx(filePath: string, cwd: string) {
	plantGateConfig("eslint", cwd);
	return makeRunnerCtx(filePath, cwd);
}

describe("eslint runner", () => {
	beforeEach(() => {
		vi.resetModules();
		safeSpawnAsync.mockReset();
	});

	it("reports exit-0 warning findings instead of discarding them (#1954)", async () => {
		const env = setupTestEnvironment("pi-lens-eslint-warning-exit-zero-");
		try {
			const filePath = path.join(env.tmpDir, "sample.ts");
			fs.writeFileSync(filePath, "const unused = 1;\n");

			// ESLint exits 0 whenever no rule reaches ERROR severity
			// (--max-warnings unset), so a warnings-only report arrives at
			// exit 0 with a full JSON payload on stdout.
			safeSpawnAsync.mockResolvedValue({
				error: null,
				status: 0,
				stdout: JSON.stringify([
					{
						filePath,
						messages: [
							{
								ruleId: "no-unused-vars",
								severity: 1,
								message: "'unused' is assigned a value but never used.",
								line: 1,
								column: 7,
								fix: { range: [0, 17], text: "" },
							},
						],
						errorCount: 0,
						warningCount: 1,
					},
				]),
				stderr: "",
			});

			const runner = (
				await import("../../../../clients/dispatch/runners/eslint.js")
			).default;
			const result = await runner.run(createCtx(filePath, env.tmpDir) as never);

			expect(result.diagnostics).toHaveLength(1);
			expect(result.semantic).toBe("warning");
			expect(result.status).toBe("succeeded");
			expect(result.diagnostics[0]).toMatchObject({
				tool: "eslint",
				rule: "no-unused-vars",
				severity: "warning",
				semantic: "warning",
			});
		} finally {
			env.cleanup();
		}
	});

	it("a warning-only exit-0 run still stops plan.ts's jsts fallback group at eslint (#1954)", async () => {
		const env = setupTestEnvironment("pi-lens-eslint-fallback-stop-");
		try {
			const filePath = path.join(env.tmpDir, "sample.ts");
			// #5416: not an unused variable: that class is a blocker whichever tool
			// reports it, and this case is about a run that only warns.
			fs.writeFileSync(filePath, "console.log(1);\n");

			safeSpawnAsync.mockResolvedValue({
				error: null,
				status: 0,
				stdout: JSON.stringify([
					{
						filePath,
						messages: [
							{
								ruleId: "no-console",
								severity: 1,
								message: "Unexpected console statement.",
								line: 1,
								column: 1,
							},
						],
						errorCount: 0,
						warningCount: 1,
					},
				]),
				stderr: "",
			});

			const eslintRunner = (
				await import("../../../../clients/dispatch/runners/eslint.js")
			).default;
			const { dispatchForFile, RunnerRegistry } =
				await import("../../../../clients/dispatch/dispatcher.js");

			// plan.ts's real jsts lint group is a fallback chain:
			// ["eslint", "oxlint", "biome-check-json"]. A warning-only exit-0
			// result must keep status "succeeded" (keyed off blocking severity +
			// exit code, the sibling convention from #1947's review) so the chain
			// still stops at eslint — otherwise oxlint and biome-check-json would
			// re-run on the same file: extra spawns, a possible install,
			// duplicate findings.
			let downstreamRuns = 0;
			const registry = new RunnerRegistry();
			registry.register({ ...eslintRunner, priority: 1 });
			for (const id of ["oxlint", "biome-check-json"]) {
				registry.register(
					asRunner({
						id,
						appliesTo: ["jsts"],
						priority: id === "oxlint" ? 2 : 3,
						async run() {
							downstreamRuns++;
							return { status: "succeeded", diagnostics: [], semantic: "none" };
						},
					}),
				);
			}

			const groups: RunnerGroup[] = [
				{
					mode: "fallback",
					runnerIds: ["eslint", "oxlint", "biome-check-json"],
				},
			];
			const result = await dispatchForFile(
				{
					...createCtx(filePath, env.tmpDir),
					deltaMode: false,
				} as never,
				groups,
				registry,
			);

			expect(downstreamRuns).toBe(0);
			expect(result.warnings.some((w) => w.tool === "eslint")).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	it("keeps reporting exit-1 error findings as blocking", async () => {
		const env = setupTestEnvironment("pi-lens-eslint-error-exit-one-");
		try {
			const filePath = path.join(env.tmpDir, "sample.ts");
			fs.writeFileSync(filePath, "debugger;\n");

			safeSpawnAsync.mockResolvedValue({
				error: null,
				status: 1,
				stdout: JSON.stringify([
					{
						filePath,
						messages: [
							{
								ruleId: "no-debugger",
								severity: 2,
								message: "Unexpected 'debugger' statement.",
								line: 1,
								column: 1,
							},
						],
						errorCount: 1,
						warningCount: 0,
					},
				]),
				stderr: "",
			});

			const runner = (
				await import("../../../../clients/dispatch/runners/eslint.js")
			).default;
			const result = await runner.run(createCtx(filePath, env.tmpDir) as never);

			expect(result.status).toBe("failed");
			expect(result.semantic).toBe("blocking");
			expect(result.diagnostics[0]).toMatchObject({
				tool: "eslint",
				rule: "no-debugger",
				severity: "error",
				semantic: "blocking",
			});
		} finally {
			env.cleanup();
		}
	});

	// #1954 review P3: stderr feeds the parser only when a FAILING run's stdout
	// went missing. #6205 F27: the first version of this test printed `[]` on
	// stdout, so it could not tell the stdout-only selector from
	// `stdout || stderr` (the mutation survived). Here stderr holds a VALID
	// eslint report with a finding for the file: read, it would become that
	// finding; unread, blank stdout at exit 0 is no report (#6205 F11).
	it("never reads stderr as the report of a healthy exit-0 run (#1954 review P3)", async () => {
		const env = setupTestEnvironment("pi-lens-eslint-stderr-gating-");
		try {
			const filePath = path.join(env.tmpDir, "sample.ts");
			fs.writeFileSync(filePath, "export const ok = 1;\n");
			safeSpawnAsync.mockResolvedValue({
				error: null,
				status: 0,
				stdout: "",
				stderr: JSON.stringify([
					{
						filePath,
						messages: [
							{
								ruleId: "no-unused-vars",
								severity: 2,
								message: "'ok' is assigned a value but never used.",
								line: 1,
								column: 14,
							},
						],
					},
				]),
			});

			const runner = (
				await import("../../../../clients/dispatch/runners/eslint.js")
			).default;
			const result = await runner.run(createCtx(filePath, env.tmpDir) as never);

			expect(result.status).toBe("skipped");
			expect(result.skipFault).toBe("report-unreadable");
			expect(result.diagnostics).toHaveLength(0);
		} finally {
			env.cleanup();
		}
	});

	// #6205 F28: a JSON string is valid JSON and no eslint results array; it
	// iterated as no file and read clean.
	it("reads a JSON string on stdout at exit 0 as no report", async () => {
		const env = setupTestEnvironment("pi-lens-eslint-json-string-");
		try {
			const filePath = path.join(env.tmpDir, "sample.ts");
			fs.writeFileSync(filePath, "export const ok = 1;\n");
			safeSpawnAsync.mockResolvedValue({
				error: null,
				status: 0,
				stdout: '""',
				stderr: "",
			});

			const runner = (
				await import("../../../../clients/dispatch/runners/eslint.js")
			).default;
			const result = await runner.run(createCtx(filePath, env.tmpDir) as never);

			expect(result.status).toBe("skipped");
			expect(result.skipFault).toBe("report-unreadable");
		} finally {
			env.cleanup();
		}
	});

	it("reports a clean exit-0 run as succeeded with no findings", async () => {
		const env = setupTestEnvironment("pi-lens-eslint-clean-");
		try {
			const filePath = path.join(env.tmpDir, "sample.ts");
			fs.writeFileSync(filePath, "export const ok = 1;\n");

			safeSpawnAsync.mockResolvedValue({
				error: null,
				status: 0,
				stdout: JSON.stringify([
					{ filePath, messages: [], errorCount: 0, warningCount: 0 },
				]),
				stderr: "",
			});

			const runner = (
				await import("../../../../clients/dispatch/runners/eslint.js")
			).default;
			const result = await runner.run(createCtx(filePath, env.tmpDir) as never);

			expect(result.status).toBe("succeeded");
			expect(result.semantic).toBe("none");
			expect(result.diagnostics).toHaveLength(0);
		} finally {
			env.cleanup();
		}
	});

	it("reports an exit-2 config error instead of claiming a clean file", async () => {
		const env = setupTestEnvironment("pi-lens-eslint-fatal-");
		try {
			const filePath = path.join(env.tmpDir, "sample.ts");
			fs.writeFileSync(filePath, "const x = 1;\n");

			safeSpawnAsync.mockResolvedValue({
				error: null,
				status: 2,
				stdout: "",
				stderr: "ESLint configuration error.",
			});

			const runner = (
				await import("../../../../clients/dispatch/runners/eslint.js")
			).default;
			const result = await runner.run(createCtx(filePath, env.tmpDir) as never);

			expect(result.status).toBe("failed");
			expect(result.diagnostics).toMatchObject([
				{ id: "eslint:parse-error:1", severity: "warning" },
			]);
		} finally {
			env.cleanup();
		}
	});
});
