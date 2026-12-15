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
 * are the real ones. The bash cells at the end also double the installer's
 * version probe of a planted store shim (a child process); the installer's
 * store read, the gate and the bash server row are real.
 *
 * Recurrence pinned: a second store answering "can this command run" beside
 * the availability policy (shape 52), keyed by the bare name.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { launchLSP, managedVersionProbe } = vi.hoisted(() => ({
	launchLSP: vi.fn(),
	managedVersionProbe: { binDir: "" },
}));
vi.mock("../../../clients/lsp/launch.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/launch.js")>()),
	launchLSP,
}));
// The installer's version probe of a managed shim is the child-process
// boundary: it answers for a file planted in the managed npm bin dir and
// passes every other spawn through.
vi.mock("../../../clients/safe-spawn.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../../clients/safe-spawn.js")>();
	return {
		...actual,
		safeSpawnAsync: async (...args: Parameters<typeof actual.safeSpawnAsync>) =>
			managedVersionProbe.binDir !== "" &&
			String(args[0]).startsWith(managedVersionProbe.binDir)
				? { error: null, status: 0, stdout: "5.4.0\n", stderr: "" }
				: actual.safeSpawnAsync(...args),
	};
});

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
	resetDispatchAvailabilityState,
	toolLaunchable,
} from "../../../clients/dispatch/runners/utils/runner-helpers.js";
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
		managedVersionProbe.binDir = binDir;
		launchLSP.mockImplementation(async (command: string) => {
			if (spellings.includes(command)) return fakeProc;
			throw toolNotFound();
		});
	});

	afterEach(() => {
		for (const file of spellings) fs.rmSync(file, { force: true });
		managedVersionProbe.binDir = "";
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
				toolLaunchable("bash-language-server", env.tmpDir),
			).resolves.toBe(true);
			const spawned = await BashServer.spawn(env.tmpDir, { allowInstall });
			expect(spawned?.source).toBe("managed");
			expect(spellings).toContain(launchLSP.mock.calls.at(-1)?.[0]);
		},
	);
});
