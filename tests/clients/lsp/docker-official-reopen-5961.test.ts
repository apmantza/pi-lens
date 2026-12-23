// flake-shape: elapsed-time-assertion — a floor on the reopen's scripted delay is the only thing that tells the close-time empty from the answer; load only raises it
/**
 * #5961: docker-language-server publishes on `didChange` only when its finding
 * set changes, and pi-lens clears its cache on resync, so an edit that kept the
 * findings lost them. pi-lens re-opens it on each resync, and its `didClose`
 * publishes an empty set that must answer nothing.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	createLSPClient,
	killProcessTree,
} from "../../../clients/lsp/client.js";
import { launchLSP } from "../../../clients/lsp/launch.js";
import { setupTestEnvironment } from "../test-utils.js";

const SERVER = fileURLToPath(
	new URL("../../fixtures/scripted-lsp-server.mjs", import.meta.url),
);
const FINDING = "JSON arguments recommended";
/** Later than the client's push debounce, so the close-time empty lands first. */
const ANSWER_DELAY_MS = 500;

describe(
	"docker-official re-opens on resync (#5961)",
	{ timeout: 20_000 },
	() => {
		let proc: Awaited<ReturnType<typeof launchLSP>> | undefined;
		let client: Awaited<ReturnType<typeof createLSPClient>> | undefined;
		let cleanup: (() => void) | undefined;

		afterEach(async () => {
			await client?.shutdown().catch(() => {});
			if (proc) await killProcessTree(proc.process, proc.pid);
			cleanup?.();
			client = proc = cleanup = undefined;
		});

		const start = async () => {
			const env = setupTestEnvironment("pi-lens-5961-");
			cleanup = env.cleanup;
			const control = path.join(env.tmpDir, "control.json");
			const script = (delayMs: number) =>
				fs.writeFileSync(
					control,
					JSON.stringify({
						push: true,
						onSetChange: true,
						delayMs,
						whenText: "CMD ls",
						items: [{ severity: 2, message: FINDING }],
					}),
				);
			script(0);
			proc = await launchLSP(process.execPath, [SERVER], {
				cwd: env.tmpDir,
				env: { ...process.env, SCRIPTED_LSP_CONTROL: control },
			});
			client = await createLSPClient({
				serverId: "docker-official",
				process: proc,
				root: env.tmpDir,
			});
			const file = path.join(env.tmpDir, "Dockerfile");
			const open = (text: string) => {
				fs.writeFileSync(file, text);
				return client!.notify.open(file, text, "dockerfile");
			};
			const messages = () => client!.getDiagnostics(file).map((d) => d.message);
			return { file, open, messages, script };
		};

		it("keeps the finding when the close-time empty precedes the reopen's answer", async () => {
			const { file, open, messages, script } = await start();
			await open("FROM alpine\nCMD ls\n");
			await client!.waitForDiagnostics(file, 5_000);
			expect(messages()).toEqual([FINDING]);

			script(ANSWER_DELAY_MS);
			await open("FROM alpine\nCMD ls\n\n");
			await client!.waitForDiagnostics(file, 5_000);
			expect(messages()).toEqual([FINDING]);
		});

		it("reads a fix as answered by the reopen, not by the close", async () => {
			const { file, open, messages, script } = await start();
			await open("FROM alpine\nCMD ls\n");
			await client!.waitForDiagnostics(file, 5_000);

			script(ANSWER_DELAY_MS);
			const startedAt = performance.now();
			await open('FROM alpine\nCMD ["ls"]\n');
			expect(await client!.waitForDiagnostics(file, 5_000)).toBe("answered");
			expect(performance.now() - startedAt).toBeGreaterThanOrEqual(
				ANSWER_DELAY_MS,
			);
			expect(messages()).toEqual([]);
		});
	},
);
