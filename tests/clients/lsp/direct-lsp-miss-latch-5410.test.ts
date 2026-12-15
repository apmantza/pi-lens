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
 * are the real ones. In the gate cells at the end the installer's store read
 * (presence only, #5410 V1), the covering-lane gate, the root resolver and
 * the bash and toml server rows are real.
 *
 * Recurrence pinned: a second store answering "can this command run" beside
 * the availability policy (shape 52), keyed by the bare name.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { launchLSP } = vi.hoisted(() => ({
	launchLSP: vi.fn(),
}));
vi.mock("../../../clients/lsp/launch.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/launch.js")>()),
	launchLSP,
}));
import {
	_markDirectLspCommandUnavailableForTests,
	isDirectLspCommandTemporarilyUnavailable,
	resetDirectLspCommandAvailability,
} from "../../../clients/lsp/server-launch.js";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	BashServer,
	ShuckServer,
	TomlServer,
} from "../../../clients/lsp/server.js";
import {
	coveringLaneAvailable,
	lspPrimaryCoversFile,
	resetDispatchAvailabilityState,
} from "../../../clients/dispatch/runners/utils/runner-helpers.js";
import { checkToolAvailability } from "../../../clients/dispatch/dispatcher.js";
import { resolveLspServerCwd } from "../../../clients/lsp/server-roots.js";
import type { LSPServerInfo } from "../../../clients/lsp/server.js";
import { makeRunnerCtx } from "../../support/runner-ctx.js";
import { getGlobalPiLensDir } from "../../../clients/file-utils.js";
import {
	flushSessionStartLog,
	SESSIONSTART_LOG_FILE,
} from "../../../clients/sessionstart-logger.js";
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
 * #5410 F2: the covering-lane gate of the shellcheck runner reads a managed
 * bash-language-server as launchable whatever the install policy, so the
 * launcher must start it whatever the install policy. Refusing installs is
 * discovery-only, not no-discovery (#241): the launcher reads pi-lens's own
 * store and starts what it finds there; nothing on PATH is probed and nothing
 * is installed. Recurrence pinned: the gate said launchable under unknown or
 * untrusted trust and with PI_LENS_DISABLE_LSP_INSTALL=1, the launcher
 * returned at the install refusal, and shellcheck deferred to a server that
 * never started (no shell findings at all).
 */
describe("a managed bash server starts wherever the gate says it can (#5410)", () => {
	const savedDisable = process.env.PI_LENS_DISABLE_LSP_INSTALL;
	const binDir = path.join(
		getGlobalPiLensDir(),
		"tools",
		"node_modules",
		".bin",
	);
	const spellings = (
		process.platform === "win32"
			? [
					"bash-language-server.cmd",
					"bash-language-server.exe",
					"bash-language-server",
				]
			: ["bash-language-server"]
	).map((name) => path.join(binDir, name));
	let env: ReturnType<typeof setupTestEnvironment>;

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-bash-managed-5410-");
		launchLSP.mockReset();
		resetProjectTrust();
		resetDispatchAvailabilityState();
		fs.mkdirSync(binDir, { recursive: true });
		for (const file of spellings) {
			fs.writeFileSync(file, "#!/bin/sh\n");
			fs.chmodSync(file, 0o755);
		}
		launchLSP.mockImplementation(async (command: string) => {
			if (spellings.includes(command)) return fakeProc;
			throw toolNotFound();
		});
	});

	afterEach(() => {
		for (const file of spellings) fs.rmSync(file, { force: true });
		if (savedDisable === undefined)
			delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
		else process.env.PI_LENS_DISABLE_LSP_INSTALL = savedDisable;
		resetDispatchAvailabilityState();
		resetProjectTrust();
		env.cleanup();
	});

	it.each([
		["unknown trust", "unknown", false, false],
		["an untrusted project", "untrusted", false, false],
		["PI_LENS_DISABLE_LSP_INSTALL=1", "trusted", true, true],
	] as const)(
		"under %s the gate and the launcher agree",
		async (_label, trust, allowInstall, disableInstall) => {
			setProjectTrustState(trust);
			if (disableInstall) process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
			await expect(
				gateOpen(path.join(env.tmpDir, "run.sh"), env.tmpDir),
			).resolves.toBe(true);
			const spawned = await BashServer.spawn(env.tmpDir, { allowInstall });
			expect(spawned?.source).toBe("managed");
			expect(spellings).toContain(launchLSP.mock.calls.at(-1)?.[0]);
		},
	);
});

/**
 * #5410 CR1, CR2: the gate reads the launcher's own plan, so a binary the
 * launcher never tries opens no lane. Each cell plants one copy where only the
 * old gate looked: npm `@taplo/cli` in the project's node_modules/.bin (a
 * build with no LSP: `taplo lsp` exits 1, so the planted copy does too), a
 * taplo in the project's .venv, and a bash-language-server hoisted to the
 * repository root above the package (its own package.json) that roots the
 * bash server. The launch double
 * starts any absolute path that exists, so a launcher that tried the copy
 * would start it here; installs are off, so nothing else can. Recurrence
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

	async function launch(
		row: LSPServerInfo,
		file: string,
	): Promise<{ source?: string } | undefined> {
		const root = await resolveLspServerCwd(row, file, env.tmpDir);
		expect(root).toBeDefined();
		return withLspProjectCodePermission(true, () =>
			row.spawn(root as string, { allowInstall: false }),
		);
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
			const row = cell === "ancestor" ? BashServer : TomlServer;
			await expect(launch(row, file)).resolves.toBeUndefined();
			expect(launchLSP.mock.calls.map((call) => call[0])).not.toContain(
				planted,
			);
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
		await expect(launch(BashServer, file)).resolves.toMatchObject({
			source: "direct",
		});
		expect(launchLSP.mock.calls.at(-1)?.[0]).toBe(planted);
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
