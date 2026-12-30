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

// #6253: the NOSONAR reasons were added to the two message arms of
// parsePrismaValidateOutput, which had no test; a dropped arm would put the whole
// joined output in the finding message.
async function messageFor(stderr: string): Promise<string | undefined> {
	const env = setupTestEnvironment("pi-lens-prisma-message-");
	try {
		const filePath = path.join(env.tmpDir, "schema.prisma");
		fs.writeFileSync(filePath, "model A {}\n");
		// The project's own prisma binary, which the real registry resolver
		// finds first; the spawn below is the only double.
		const bin = path.join(env.tmpDir, "node_modules", ".bin");
		fs.mkdirSync(bin, { recursive: true });
		fs.writeFileSync(path.join(bin, "prisma"), "#!/bin/sh\n", { mode: 0o755 });
		safeSpawnAsync.mockImplementation(async (_cmd, args: string[]) =>
			args.includes("validate")
				? { error: null, status: 1, stdout: "", stderr }
				: { error: null, status: 0, stdout: "6.16.2\n", stderr: "" },
		);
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
