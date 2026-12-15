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
 * can, which is the only fact the cache reads. The server factory, the cache,
 * the latch and the trust seam are the real ones.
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

import {
	createInteractiveServer,
	resetDirectLspCommandAvailability,
} from "../../../clients/lsp/server-launch.js";
import {
	getProjectTrustState,
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";

const fakeProc = { process: {}, stdout: {}, stderr: {} } as never;
const toolNotFound = () =>
	Object.assign(new Error("spawn zz-lsp ENOENT"), {
		kind: "tool-not-found" as const,
	});

const server = createInteractiveServer({
	orphanProcess: { names: ["zz-lsp"], images: [] },
	id: "zz-5410",
	name: "ZZ 5410",
	extensions: [".zz"],
	root: (async () => undefined) as never,
	language: "zz",
	command: "zz-lsp",
});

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
});
