// flake-shape: in-process-mock — the launcher is the child-process boundary: the stub answers a process or tool-not-found, and the real server rows, negative cache, availability latch and trust seam read that answer (#5410).
// flake-shape: in-process-mock — createLSPClient wraps the language-server child process (JSON-RPC over stdio); the registry's spawn admission and launch are the subject, the process is the boundary (#5410 V5-1).
// flake-shape: service-double — the LSPClientInfo the doubled createLSPClient returns stands for a spawned language server; the registry only stores it and shuts it down (#5410 V5-1).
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
 * are the real ones. In the store cells at the end the installer's store read
 * (presence only, #5410 V1), the root resolver, the bash and toml server rows
 * and the ClientRegistry that launches them are real; the language-server
 * client the registry wraps the process in is the other process-boundary
 * double.
 *
 * Recurrence pinned: a second store answering "can this command run" beside
 * the availability policy (shape 52), keyed by the bare name.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { launchLSP, createLSPClient } = vi.hoisted(() => ({
	launchLSP: vi.fn(),
	createLSPClient: vi.fn(),
}));
vi.mock("../../../clients/lsp/launch.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/launch.js")>()),
	launchLSP,
}));
vi.mock("../../../clients/lsp/client.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/client.js")>()),
	createLSPClient,
}));
import {
	_markDirectLspCommandUnavailableForTests,
	isDirectLspCommandTemporarilyUnavailable,
	resetDirectLspCommandAvailability,
} from "../../../clients/lsp/server-launch.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { ShuckServer } from "../../../clients/lsp/server.js";
import { resetDispatchAvailabilityState } from "../../../clients/dispatch/runners/utils/runner-helpers.js";
import type { LSPServerInfo } from "../../../clients/lsp/server.js";
import type { LSPClientInfo } from "../../../clients/lsp/client.js";
import {
	ClientRegistry,
	type ClientGenerationHooks,
} from "../../../clients/lsp/client-registry.js";
import { getServersForFileWithConfig } from "../../../clients/lsp/config.js";
import { isAuxiliary } from "../../../clients/lsp/server-traits.js";
import {
	registerSessionRoot,
	resetSessionRootsForTests,
} from "../../../clients/lsp/session-roots.js";
import { getGlobalPiLensDir } from "../../../clients/file-utils.js";
import {
	flushSessionStartLog,
	SESSIONSTART_LOG_FILE,
} from "../../../clients/sessionstart-logger.js";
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

	// #5410 F4: the miss re-arms once its TTL passes (a command installed
	// mid-session is found again), and the skip writes one session-start line
	// per miss, not one per edit. Read from the real sink with test mode off
	// for the cell (the sanctioned opt-out, as config-resolved-phase does).
	it("a miss re-arms after its TTL and logs its skip once", async () => {
		const savedMode = process.env.PI_LENS_TEST_MODE;
		const root = `/work/ttl-${process.pid}-${Date.now()}`;
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			process.env.PI_LENS_TEST_MODE = "0";
			await flushSessionStartLog();
			const offset = fs.existsSync(SESSIONSTART_LOG_FILE)
				? fs.statSync(SESSIONSTART_LOG_FILE).size
				: 0;
			setProjectTrustState("trusted");
			_markDirectLspCommandUnavailableForTests("shuck", root);
			expect(isDirectLspCommandTemporarilyUnavailable("shuck", root)).toBe(
				true,
			);
			expect(isDirectLspCommandTemporarilyUnavailable("shuck", root)).toBe(
				true,
			);
			await flushSessionStartLog();
			const tail = fs
				.readFileSync(SESSIONSTART_LOG_FILE)
				.subarray(offset)
				.toString("utf8")
				.split(/\r?\n/)
				.filter((line) =>
					line.includes(
						`lsp direct command shuck at ${root}: skipped by negative availability cache`,
					),
				);
			expect(tail).toHaveLength(1);
			// Default TTL (PI_LENS_DIRECT_LSP_NEGATIVE_TTL_MS unset): ten minutes.
			vi.setSystemTime(Date.now() + 600_001);
			expect(isDirectLspCommandTemporarilyUnavailable("shuck", root)).toBe(
				false,
			);
		} finally {
			vi.useRealTimers();
			if (savedMode === undefined) delete process.env.PI_LENS_TEST_MODE;
			else process.env.PI_LENS_TEST_MODE = savedMode;
		}
	});
});

/**
 * #5410: with installs refused, the launcher still starts a copy already in
 * pi-lens's store (it is not project code), and pi's trust answer still
 * decides whether the registry launches a builtin server at all. Each cell
 * puts the toml or bash server in the store only, with installs off, sets
 * pi's trust and asks the real ClientRegistry for the file's primary. The
 * registry launches through the doubled launcher, so a launch is a launcher
 * call with the store copy. Recurrence pinned: master's launcher returned
 * nothing once installs were refused, so a stored server never started and
 * the CLI ran beside every managed install that had been made earlier.
 */
describe("a stored server starts with installs off, as trust admits (#5410)", () => {
	const savedDisable = process.env.PI_LENS_DISABLE_LSP_INSTALL;
	const savedPath = process.env.PATH;
	const stored = {
		toml: [path.join(getGlobalPiLensDir(), "bin", "taplo")],
		bash: (process.platform === "win32"
			? [
					"bash-language-server.cmd",
					"bash-language-server.exe",
					"bash-language-server",
				]
			: ["bash-language-server"]
		).map((name) =>
			path.join(getGlobalPiLensDir(), "tools", "node_modules", ".bin", name),
		),
	};
	let env: ReturnType<typeof setupTestEnvironment>;

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-gate-registry-5410-");
		const pathDir = path.join(env.tmpDir, "pathbin");
		fs.mkdirSync(pathDir, { recursive: true });
		// Only an empty dir: a host taplo or bash server must not answer.
		process.env.PATH = pathDir;
		process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
		fs.writeFileSync(path.join(env.tmpDir, "pyproject.toml"), "[tool]\n");
		launchLSP.mockReset();
		launchLSP.mockImplementation(async (command: string) => {
			if (path.isAbsolute(command) && fs.existsSync(command)) return fakeProc;
			throw toolNotFound();
		});
		resetDirectLspCommandAvailability();
		resetDispatchAvailabilityState();
		resetProjectTrust();
	});

	afterEach(() => {
		for (const file of [...stored.toml, ...stored.bash]) {
			fs.rmSync(file, { force: true });
		}
		process.env.PATH = savedPath;
		if (savedDisable === undefined)
			delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
		else process.env.PI_LENS_DISABLE_LSP_INSTALL = savedDisable;
		resetDirectLspCommandAvailability();
		resetDispatchAvailabilityState();
		resetProjectTrust();
		env.cleanup();
	});

	it.each([
		["toml", "trusted"],
		["toml", "unknown"],
		["toml", "untrusted"],
		["bash", "trusted"],
		["bash", "unknown"],
		["bash", "untrusted"],
	] as const)("%s server in the store only, %s project", async (row, trust) => {
		for (const file of stored[row]) {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "#!/bin/sh\n");
			fs.chmodSync(file, 0o755);
		}
		setProjectTrustState(trust);
		const file = path.join(env.tmpDir, row === "toml" ? "a.toml" : "a.sh");
		fs.writeFileSync(file, "a = 1\n");
		const acquired = await registryAcquire(file, env.tmpDir);
		const launchedStore = acquired.launched.some((command) =>
			stored[row].includes(command),
		);
		expect(launchedStore).toBe(trust !== "untrusted");
		expect(acquired.outcome).toBe(
			trust === "untrusted" ? "trust-refused" : "cold-spawn",
		);
	});

	// CR5: a store copy that cannot be found when launched (a store shim whose
	// interpreter is gone answers tool-not-found) is the same policy outcome as
	// no store copy with installs off: unavailable, a cooldown, and no count
	// toward the permanent breaker. The r7 head rethrew it, so the registry
	// counted a spawn failure (permanent after five).
	it("a store copy that launches as tool-not-found is declined, not failed (CR5)", async () => {
		for (const file of stored.bash) {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "#!/nonexistent/node\n");
			fs.chmodSync(file, 0o755);
		}
		launchLSP.mockImplementation(async () => {
			throw toolNotFound();
		});
		setProjectTrustState("trusted");
		const file = path.join(env.tmpDir, "a.sh");
		fs.writeFileSync(file, "a=1\n");
		const acquired = await registryAcquire(file, env.tmpDir);
		expect(
			acquired.launched.some((command) => stored.bash.includes(command)),
		).toBe(true);
		expect(acquired.outcome).toBe("declined");
		expect(acquired.broken).toEqual([
			expect.objectContaining({ failures: 0, permanentlyBroken: false }),
		]);
	});
});

const noHooks: ClientGenerationHooks = {
	releaseNotifyWrite: () => {},
	forgetReadiness: () => {},
	forgetNotifyBacklog: () => {},
	clearStallDemotion: () => {},
	rearmFirstContact: () => {},
	noteDiagnosticsPublished: () => {},
};

/**
 * Ask a fresh real ClientRegistry for the file's primary server, and report
 * its acquisition outcome, every command the doubled launcher was handed,
 * and the breaker state the attempt left.
 */
async function registryAcquire(
	file: string,
	cwd: string,
): Promise<{
	outcome: string | undefined;
	launched: string[];
	broken: ReturnType<ClientRegistry["getBrokenStatus"]>;
}> {
	registerSessionRoot(cwd);
	const row = getServersForFileWithConfig(file).find((s) => !isAuxiliary(s));
	expect(row).toBeDefined();
	launchLSP.mockClear();
	createLSPClient.mockReset();
	createLSPClient.mockImplementation(
		async ({ serverId, root }: { serverId: string; root: string }) =>
			({
				serverId,
				root,
				isAlive: () => true,
				isBusy: () => false,
				wasShutdownIntentional: () => true,
				getExitedAt: () => undefined,
				shutdown: async () => undefined,
			}) as unknown as LSPClientInfo,
	);
	const registry = new ClientRegistry(noHooks, undefined, cwd);
	let outcome: string | undefined;
	try {
		await registry.ensureClientForServer(
			file,
			row as LSPServerInfo,
			undefined,
			undefined,
			(next) => {
				outcome = next;
			},
		);
		return {
			outcome,
			launched: launchLSP.mock.calls.map((call) => String(call[0])),
			broken: registry.getBrokenStatus(),
		};
	} finally {
		await registry.shutdownClients({});
		resetSessionRootsForTests();
	}
}
