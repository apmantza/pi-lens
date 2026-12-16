import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";

const safeSpawnAsync = vi.fn();

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));

vi.mock(
	"../../../../clients/dispatch/runners/utils/runner-helpers.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../../clients/dispatch/runners/utils/runner-helpers.js")
		>()),
		resolveToolCommandWithInstallFallback: async () => "prisma",
	}),
);

// #6253: the NOSONAR reasons were added to the two message arms of
// parsePrismaValidateOutput, which had no test; a dropped arm would put the whole
// joined output in the finding message.
async function messageFor(stderr: string): Promise<string | undefined> {
	const env = setupTestEnvironment("pi-lens-prisma-message-");
	try {
		const filePath = path.join(env.tmpDir, "schema.prisma");
		fs.writeFileSync(filePath, "model A {}\n");
		safeSpawnAsync.mockResolvedValue({
			error: null,
			status: 1,
			stdout: "",
			stderr,
		});
		const runner = (
			await import("../../../../clients/dispatch/runners/prisma-validate.js")
		).default;
		const verdict = await runner.run(
			makeRunnerCtx(filePath, env.tmpDir, { kind: "prisma" }) as never,
		);
		return (verdict as { diagnostics?: readonly { message: string }[] })
			.diagnostics?.[0]?.message;
	} finally {
		env.cleanup();
	}
}

describe("prisma-validate message arms (#6253)", () => {
	beforeEach(() => {
		vi.resetModules();
		safeSpawnAsync.mockReset();
	});

	it("takes the text after `Error:` as the finding message", async () => {
		expect(
			await messageFor(
				"Prisma schema loaded from schema.prisma\nError: Type Foo is neither a built-in type\n  --> schema.prisma:3\nValidation Error Count: 1\n",
			),
		).toMatch(/^Type Foo is neither a built-in type/);
	});

	it("falls back to the text after the validation trailer when no `Error:` precedes it", async () => {
		expect(
			await messageFor("schema.prisma:3 Validation Error Count: 1 bad model\n"),
		).toBe("bad model");
	});
});
