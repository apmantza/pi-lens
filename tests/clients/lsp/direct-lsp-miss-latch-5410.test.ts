// flake-shape: in-process-mock — the launcher is the child-process boundary: the stub answers a process or tool-not-found, and the real server rows, negative cache, availability latch and trust seam read that answer (#5410).
/**
 * #5410: the negative cache of a direct LSP command (an interactive server
 * such as shuck, launched by its bare name) is the shared availability latch,
 * keyed by the lookup that missed: the command and the root it was searched
 * from. Before, it was keyed by the bare command alone and blind to trust, so
 * a miss at one root skipped every other root for ten minutes, and a miss
 * while the project was untrusted (its own PATH entries scoped out) outlived
 * the trust grant.
 *
 * The launch primitive is doubled at the process boundary: it answers
 * `tool-not-found` where the command cannot be found and a process where it
 * can, which is the only fact the cache reads. The shuck server row (built by
 * the interactive-server factory), the cache, the latch and the trust seam
 * are the real ones.
 *
 * Recurrence pinned: a second store answering "can this command run" beside
 * the availability policy (shape 52), keyed by the bare name.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { launchLSP } = vi.hoisted(() => ({ launchLSP: vi.fn() }));
vi.mock("../../../clients/lsp/launch.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/launch.js")>()),
	launchLSP,
}));

import { resetDirectLspCommandAvailability } from "../../../clients/lsp/server-launch.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { ShuckServer, TomlServer } from "../../../clients/lsp/server.js";
import { withLspProjectCodePermission } from "../../../clients/lsp/launch.js";
import { setupTestEnvironment } from "../test-utils.js";
import {
	getProjectTrustState,
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";

const fakeProc = { process: {}, stdout: {}, stderr: {} } as never;
const toolNotFound = () =>
	Object.assign(new Error("spawn shuck ENOENT"), {
		kind: "tool-not-found" as const,
	});

const server = ShuckServer;

const ROOT_A = "/work/app-a";
const ROOT_B = "/work/app-b";

describe("direct LSP command misses ride the availability latch (#5410)", () => {
	beforeEach(() => {
		launchLSP.mockReset();
		resetDirectLspCommandAvailability();
		resetProjectTrust();
	});

	afterEach(() => {
		resetDirectLspCommandAvailability();
		resetProjectTrust();
	});

	it("a miss at one root does not skip the command at another root", async () => {
		setProjectTrustState("trusted");
		launchLSP.mockImplementation(async (_cmd: string, _args, opts) => {
			if (opts?.cwd === ROOT_A) throw toolNotFound();
			return fakeProc;
		});
		await expect(server.spawn(ROOT_A)).resolves.toBeUndefined();
		await expect(server.spawn(ROOT_B)).resolves.toBeDefined();
		expect(launchLSP).toHaveBeenCalledTimes(2);
	});

	it("a miss under an untrusted project is re-asked once pi trusts it", async () => {
		setProjectTrustState("untrusted");
		// The launcher scopes the project's own PATH entries out until trust.
		launchLSP.mockImplementation(async () => {
			if (getProjectTrustState() !== "trusted") throw toolNotFound();
			return fakeProc;
		});
		await expect(server.spawn(ROOT_A)).resolves.toBeUndefined();
		setProjectTrustState("trusted");
		await expect(server.spawn(ROOT_A)).resolves.toBeDefined();
		expect(launchLSP).toHaveBeenCalledTimes(2);
	});

	it("a miss at the same root under the same trust is not re-launched", async () => {
		setProjectTrustState("trusted");
		launchLSP.mockImplementation(async () => {
			throw toolNotFound();
		});
		await expect(server.spawn(ROOT_A)).resolves.toBeUndefined();
		await expect(server.spawn(ROOT_A)).resolves.toBeUndefined();
		expect(launchLSP).toHaveBeenCalledTimes(1);
	});

	// The toml server and the taplo runner's covering-lane gate reach the same
	// rungs (#5410 agreement table, cell project-only taplo): the gate finds the
	// project's own `@taplo/cli` shim, so the server must start it too, or the
	// runner would defer to a server that never starts.
	it("the toml server tries the project's node_modules/.bin/taplo before PATH", async () => {
		const env = setupTestEnvironment("pi-lens-toml-5410-");
		try {
			const bin = path.join(env.tmpDir, "node_modules", ".bin");
			fs.mkdirSync(bin, { recursive: true });
			const shim = path.join(
				bin,
				process.platform === "win32" ? "taplo.cmd" : "taplo",
			);
			fs.writeFileSync(shim, "#!/bin/sh\n");
			setProjectTrustState("trusted");
			launchLSP.mockResolvedValue(fakeProc);
			await expect(
				withLspProjectCodePermission(true, () => TomlServer.spawn(env.tmpDir)),
			).resolves.toBeDefined();
			expect(launchLSP.mock.calls[0]?.[0]).toBe(shim);
		} finally {
			env.cleanup();
		}
	});
});
