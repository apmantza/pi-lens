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
 * are the real ones. In the gate cells at the end the installer's store read
 * (presence only, #5410 V1), the covering-lane gate, the root resolver, the
 * bash and toml server rows and the ClientRegistry that launches them are
 * real; the language-server client the registry wraps the process in is the
 * other process-boundary double.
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
import {
	coveringLaneAvailable,
	lspPrimaryCoversFile,
	resetDispatchAvailabilityState,
} from "../../../clients/dispatch/runners/utils/runner-helpers.js";
import { checkToolAvailability } from "../../../clients/dispatch/dispatcher.js";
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
import { makeRunnerCtx } from "../../support/runner-ctx.js";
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
 * #5410 V5-1: the covering-lane gate is the registry's own spawn admission.
 * Each cell puts the toml or bash server in pi-lens's store only, with
 * installs off, sets pi's trust, asks the gate the runners ask, and then asks
 * the real ClientRegistry for the same row. The registry launches through the
 * doubled launcher, so a launch is a launcher call with the store copy.
 * Recurrence pinned: under `untrusted` the registry refuses every builtin
 * server before it launches, while the gate read the store and said covered,
 * so the CLI was skipped for a server that never ran (TOML and shell findings
 * lost). Round 3's cells called `BashServer.spawn` by hand, below that
 * refusal, and read agreement.
 */
describe("the gate opens exactly when the registry launches (#5410 V5-1)", () => {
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
		const gate = await gateOpen(file, env.tmpDir);
		const acquired = await registryAcquire(file, env.tmpDir);
		const launchedStore = acquired.launched.some((command) =>
			stored[row].includes(command),
		);
		expect(gate).toBe(launchedStore);
		expect(acquired.outcome).toBe(
			trust === "untrusted" ? "trust-refused" : "cold-spawn",
		);
	});
});

/**
 * #5410 CR1, CR2: the gate reads the launcher's own plan, so a binary the
 * launcher never tries opens no lane. Each cell plants one copy where only the
 * old gate looked: npm `@taplo/cli` in the project's node_modules/.bin (a
 * build with no LSP: `taplo lsp` exits 1, so the planted copy does too), a
 * taplo in the project's .venv, and a bash-language-server hoisted to the
 * repository root above the package (its own package.json) that roots the
 * bash server. The real ClientRegistry asks for the server, and the launch
 * double starts any absolute path that exists, so a launcher that tried the
 * copy would start it here; installs are off, so nothing else can. Recurrence
 * pinned: the CLI runner skipped for a server that never ran, and TOML
 * findings vanished in every project with an `@taplo/cli` devDependency.
 */
describe("the gate opens only for a copy the launcher tries (#5410 CR1, CR2)", () => {
	const savedDisable = process.env.PI_LENS_DISABLE_LSP_INSTALL;
	const savedPath = process.env.PATH;
	let env: ReturnType<typeof setupTestEnvironment>;

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-gate-plan-5410-");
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
		setProjectTrustState("trusted");
	});

	afterEach(() => {
		process.env.PATH = savedPath;
		if (savedDisable === undefined)
			delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
		else process.env.PI_LENS_DISABLE_LSP_INSTALL = savedDisable;
		resetDirectLspCommandAvailability();
		resetDispatchAvailabilityState();
		resetProjectTrust();
		env.cleanup();
	});

	function plantExitsOnLsp(dir: string, bin: string): string {
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(
			dir,
			process.platform === "win32" ? `${bin}.cmd` : bin,
		);
		fs.writeFileSync(file, '#!/bin/sh\n[ "$1" = lsp ] && exit 1\nexit 0\n');
		fs.chmodSync(file, 0o755);
		return file;
	}

	it.each([
		["npm @taplo/cli in the project's node_modules/.bin", "toml"],
		["taplo in the project's .venv", "venv"],
		[
			"bash-language-server hoisted above the package that roots the server",
			"ancestor",
		],
	] as const)(
		"%s: the gate stays shut and the launcher never starts it",
		async (_label, cell) => {
			const venvBin = process.platform === "win32" ? "Scripts" : "bin";
			const planted =
				cell === "toml"
					? plantExitsOnLsp(
							path.join(env.tmpDir, "node_modules", ".bin"),
							"taplo",
						)
					: cell === "venv"
						? plantExitsOnLsp(path.join(env.tmpDir, ".venv", venvBin), "taplo")
						: plantExitsOnLsp(
								path.join(env.tmpDir, "node_modules", ".bin"),
								"bash-language-server",
							);
			const file =
				cell === "ancestor"
					? path.join(env.tmpDir, "packages", "a", "run.sh")
					: path.join(env.tmpDir, "a.toml");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			if (cell === "ancestor")
				fs.writeFileSync(path.join(path.dirname(file), "package.json"), "{}\n");
			fs.writeFileSync(file, "a = 1\n");
			await expect(gateOpen(file, env.tmpDir)).resolves.toBe(false);
			const acquired = await registryAcquire(file, env.tmpDir);
			expect(acquired.outcome).toBe("declined");
			expect(acquired.launched).not.toContain(planted);
		},
	);

	it("a bash server in the root's own node_modules/.bin opens the gate and starts", async () => {
		const planted = plantExitsOnLsp(
			path.join(env.tmpDir, "node_modules", ".bin"),
			"bash-language-server",
		);
		const file = path.join(env.tmpDir, "run.sh");
		fs.writeFileSync(file, "echo ok\n");
		await expect(gateOpen(file, env.tmpDir)).resolves.toBe(true);
		const acquired = await registryAcquire(file, env.tmpDir);
		expect(acquired.outcome).toBe("cold-spawn");
		expect(acquired.launched.at(-1)).toBe(planted);
	});
});

/** The covering-lane gate the runners ask, for the file's builtin primary. */
async function gateOpen(file: string, cwd: string): Promise<boolean> {
	const ctx = makeRunnerCtx(file, cwd, {
		kind: file.endsWith(".toml") ? "toml" : "shell",
		hasTool: checkToolAvailability,
	});
	const cover = lspPrimaryCoversFile(
		ctx,
		file.endsWith(".toml") ? "taplo" : "shellcheck",
	);
	expect(cover?.launchServer).toBeDefined();
	return cover ? coveringLaneAvailable(ctx, cover) : false;
}

const noHooks: ClientGenerationHooks = {
	releaseNotifyWrite: () => {},
	forgetReadiness: () => {},
	forgetNotifyBacklog: () => {},
	clearStallDemotion: () => {},
	rearmFirstContact: () => {},
	noteDiagnosticsPublished: () => {},
};

/**
 * Ask a fresh real ClientRegistry for the file's primary server, the row the
 * gate reads, and report its acquisition outcome and every command the
 * doubled launcher was handed.
 */
async function registryAcquire(
	file: string,
	cwd: string,
): Promise<{ outcome: string | undefined; launched: string[] }> {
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
		};
	} finally {
		await registry.shutdownClients({});
		resetSessionRootsForTests();
	}
}
