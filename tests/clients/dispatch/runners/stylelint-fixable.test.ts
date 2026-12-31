import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";
import { writePresenceStub } from "../../../helpers/captured-runner-output.js";

const safeSpawnAsync = vi.fn();

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawn: vi.fn(),
	safeSpawnAsync,
}));

vi.mock(
	"../../../../clients/dispatch/runners/utils/runner-helpers.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../../clients/dispatch/runners/utils/runner-helpers.js")
		>()),
		resolveToolCommandWithInstallFallback: vi.fn(async () => "stylelint"),
	}),
);

vi.mock("../../../../clients/tool-policy.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../../../clients/tool-policy.js")>();
	return {
		...actual,
		getLinterPolicyForCwd: () => null,
	};
});

function createCtx(filePath: string, cwd: string) {
	return makeRunnerCtx(filePath, cwd, { kind: "css" });
}

describe("stylelint runner — fixable metadata", () => {
	beforeEach(() => {
		vi.resetModules();
		safeSpawnAsync.mockReset();
	});

	// #6794: a standalone pi with no node ran nothing, and says which is missing.
	it("skips as runtime-missing on a standalone pi with no node", async () => {
		const env = setupTestEnvironment("pi-lens-stylelint-no-node-");
		Object.defineProperty(process.versions, "bun", {
			value: "1.4.4",
			configurable: true,
		});
		try {
			const filePath = path.join(env.tmpDir, "sample.css");
			fs.writeFileSync(filePath, "x\n");
			writePresenceStub(env.tmpDir, "stylelint");
			// Holds the package stub and no node.
			vi.stubEnv("PATH", env.tmpDir);

			const runner = (
				await import("../../../../clients/dispatch/runners/stylelint.js")
			).default;
			const result = await runner.run(createCtx(filePath, env.tmpDir) as never);

			expect(result.skipReason).toBe("runtime-missing");
			expect(safeSpawnAsync).not.toHaveBeenCalled();
		} finally {
			Reflect.deleteProperty(process.versions, "bun");
			vi.unstubAllEnvs();
			env.cleanup();
		}
	});

	it("marks known-fixable rules as fixable with a fixSuggestion", async () => {
		const env = setupTestEnvironment("pi-lens-stylelint-fixable-");
		try {
			const filePath = path.join(env.tmpDir, "sample.css");
			fs.writeFileSync(filePath, "a { color: red; }\n");
			writePresenceStub(env.tmpDir, "stylelint");
			vi.stubEnv("PATH", env.tmpDir);

			safeSpawnAsync.mockResolvedValueOnce({
				error: null,
				status: 1,
				stdout: JSON.stringify([
					{
						source: filePath,
						warnings: [
							{
								line: 1,
								column: 1,
								severity: "warning",
								rule: "no-eol-whitespace",
								text: "Unexpected trailing whitespace (no-eol-whitespace)",
							},
							{
								line: 1,
								column: 5,
								severity: "warning",
								rule: "selector-pseudo-element-no-unknown",
								text: "Unexpected unknown pseudo-element (selector-pseudo-element-no-unknown)",
							},
						],
					},
				]),
				stderr: "",
			});

			const runner = (
				await import("../../../../clients/dispatch/runners/stylelint.js")
			).default;
			const result = await runner.run(createCtx(filePath, env.tmpDir) as never);

			expect(result.diagnostics).toHaveLength(2);
			const fixableDiag = result.diagnostics.find(
				(d) => d.rule === "no-eol-whitespace",
			);
			const notFixableDiag = result.diagnostics.find(
				(d) => d.rule === "selector-pseudo-element-no-unknown",
			);
			expect(fixableDiag?.fixable).toBe(true);
			expect(fixableDiag?.fixSuggestion).toMatch(/stylelint --fix/);
			expect(notFixableDiag?.fixable).toBeFalsy();
			expect(notFixableDiag?.fixSuggestion).toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
			env.cleanup();
		}
	});
});
