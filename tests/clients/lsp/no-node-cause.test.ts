/**
 * #6475: on a pi without Node, the TypeScript server's silence read "it could
 * not be started, or was still starting" and Node was not named.
 *
 * Real installer, real `node` lookup and real cause; the host is faked as a
 * Bun-compiled pi and no child process starts. POSIX-only: shebang stubs.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGlobalPiLensDir } from "../../../clients/file-utils.js";
import { ensureTool, getToolPath } from "../../../clients/installer/index.js";
import {
	noteServerLacksNode,
	PRIMARY_UNAVAILABLE_CAUSE,
	primaryUnavailableCause,
	serverLacksNode,
} from "../../../clients/lsp/diagnostic-binding.js";
import { startNotingNode } from "../../../clients/node-runtime.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { setupTestEnvironment } from "../test-utils.js";

// The process boundary: nothing on this machine is found or installed.
vi.mock("../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/safe-spawn.js")>()),
	safeSpawnAsync: vi.fn(async () => ({
		error: null,
		status: 1,
		stdout: "",
		stderr: "",
	})),
}));

const realExecPath = process.execPath;

describe.skipIf(process.platform === "win32")(
	"a server start on a pi without Node (#6475)",
	() => {
		let env: ReturnType<typeof setupTestEnvironment>;

		beforeEach(() => {
			env = setupTestEnvironment("pi-lens-no-node-cause-");
			const host = path.join(env.tmpDir, "host", "pi");
			fs.mkdirSync(path.dirname(host), { recursive: true });
			fs.writeFileSync(host, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			vi.stubEnv("PATH", path.dirname(host));
			Object.defineProperty(process.versions, "bun", {
				value: "1.4.4",
				configurable: true,
			});
			process.execPath = host;
			setProjectTrustState("trusted");
		});

		afterEach(() => {
			noteServerLacksNode("typescript", false);
			Reflect.deleteProperty(process.versions, "bun");
			process.execPath = realExecPath;
			resetProjectTrust();
			vi.unstubAllEnvs();
			env.cleanup();
		});

		const start = <T>(run: () => Promise<T>) =>
			startNotingNode(run, (lacked) =>
				noteServerLacksNode("typescript", lacked),
			);
		// `deno` is typescript's `fallbackFor` alternate and needs no Node.
		const cause = () => primaryUnavailableCause(["typescript", "deno"], []);

		it.each([
			["a discovery", () => getToolPath("typescript-language-server")],
			["an install", () => ensureTool("typescript-language-server")],
		])("names Node when %s of an npm server finds none", async (_, find) => {
			expect(await start(find)).toBeUndefined();
			expect(cause()).toBe("noNode");
		});

		it("names Node when an untrusted project gates the install", async () => {
			setProjectTrustState("untrusted");
			await start(() => ensureTool("typescript-language-server"));
			expect(serverLacksNode("typescript")).toBe(true);
		});

		it("does not blame Node for a tool that does not need it", async () => {
			await start(() => getToolPath("marksman"));
			expect(cause()).toBe("unstarted");
		});

		it("does not blame Node for a server that started anyway", async () => {
			await start(async () => {
				await getToolPath("typescript-language-server");
				return "a project copy";
			});
			expect(cause()).toBe("unstarted");
		});

		it("does not blame Node when it was found and the start failed", async () => {
			const bin = path.join(env.tmpDir, "bin");
			fs.mkdirSync(bin);
			fs.writeFileSync(path.join(bin, "node"), "#!/bin/sh\nexit 0\n", {
				mode: 0o755,
			});
			vi.stubEnv("PATH", bin);
			await start(() => getToolPath("typescript-language-server"));
			expect(cause()).toBe("unstarted");
		});

		it("forgets it once a later start succeeds", async () => {
			await start(() => getToolPath("typescript-language-server"));
			await start(async () => "started");
			expect(cause()).toBe("unstarted");
		});

		it("notes a start that threw", async () => {
			await expect(
				start(async () => {
					await getToolPath("typescript-language-server");
					throw new Error("spawn failed");
				}),
			).rejects.toThrow("spawn failed");
			expect(cause()).toBe("noNode");
		});

		// A native binary npm ships runs without Node: finding it blames nothing.
		it("does not ask for Node when the tool was found", async () => {
			const bin = path.join(
				getGlobalPiLensDir(),
				"tools",
				"node_modules",
				".bin",
				"typescript-language-server",
			);
			fs.mkdirSync(path.dirname(bin), { recursive: true });
			fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
			try {
				await start(async () => {
					expect(
						await getToolPath("typescript-language-server", {
							storeOnly: true,
						}),
					).toBe(bin);
					return undefined;
				});
				expect(cause()).toBe("unstarted");
			} finally {
				fs.rmSync(bin);
			}
		});

		it("keeps the trust refusal and the operator's switch ahead of Node", async () => {
			await start(() => getToolPath("typescript-language-server"));
			expect(
				primaryUnavailableCause(
					["typescript"],
					[],
					[],
					new Set(["typescript"]),
				),
			).toBe("trustRefused");
			expect(primaryUnavailableCause(["typescript"], ["typescript"])).toBe(
				"disabled",
			);
		});

		// The real TypeScriptServer and service, from the start that fails to the
		// sentences the agent reads.
		it("names Node in lsp_diagnostics and in the workspace sweep", async () => {
			const file = path.join(env.tmpDir, "a.ts");
			fs.writeFileSync(file, "export const a = 1;\n");
			fs.writeFileSync(path.join(env.tmpDir, "package.json"), "{}\n");
			const { getLSPService, resetLSPService } =
				await import("../../../clients/lsp/index.js");
			const { createLspDiagnosticsTool } =
				await import("../../../tools/lsp-diagnostics.js");
			try {
				const result = (await createLspDiagnosticsTool().execute(
					"no-node",
					{ path: file, serverScope: "primary", waitMs: 1000 },
					undefined,
					null,
					{ cwd: env.tmpDir },
				)) as { content: Array<{ text?: string }> };
				const text = String(result.content[0]?.text);
				expect(text).toContain(PRIMARY_UNAVAILABLE_CAUSE.noNode);
				expect(text).not.toContain("was not found at any launch path");

				const swept = await getLSPService().runWorkspaceDiagnostics(
					env.tmpDir,
					{ files: [file] },
				);
				expect(swept.map((r) => r.unconfirmedReason)).toEqual([
					"primary_no_node",
				]);
				// The next sweep skips the cold server and still names Node.
				const again = await getLSPService().runWorkspaceDiagnostics(
					env.tmpDir,
					{ files: [file] },
				);
				expect(again.map((r) => r.unconfirmedReason)).toEqual([
					"primary_no_node",
				]);

				// A server whose launch records "not found" as well.
				const yaml = path.join(env.tmpDir, "a.yaml");
				fs.writeFileSync(yaml, "a: 1\n");
				const other = (await createLspDiagnosticsTool().execute(
					"no-node-yaml",
					{ path: yaml, serverScope: "primary", waitMs: 1000 },
					undefined,
					null,
					{ cwd: env.tmpDir },
				)) as { content: Array<{ text?: string }> };
				expect(String(other.content[0]?.text)).toContain(
					PRIMARY_UNAVAILABLE_CAUSE.noNode,
				);
				expect(String(other.content[0]?.text)).not.toContain(
					"was not found at any launch path",
				);
			} finally {
				resetLSPService();
			}
		}, 30_000);
	},
);
