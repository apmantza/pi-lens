// flake-shape: real-process-spawn — the subject is which processes outlive a real MCP host process: the host's own exit and signal handlers, a language server it spawned in its own process group, and the next host's start-time reaper, none of which an in-process double has.
// flake-shape: ungoverned-wait-for — the server is the host's child and, once the host is gone, nobody's; its start is visible only as the pid file it writes and its death only as that pid going away, neither exposes an awaitable, and each poll is bounded by its own timeout.
/**
 * #5699: a language server that ignores stdin EOF and SIGTERM must be gone
 * after its MCP host ends, by every route the host can end: stdin end (the
 * client disconnects), SIGTERM, and SIGKILL. Before the fix the MCP host's
 * only exit work closed its IPC socket, so the server outlived it on all
 * three routes, and no MCP process ever ran the orphan reaper, so a second
 * MCP session left it running too (audit A1, A6).
 *
 * Each case starts the real `mcp/server.js` over the real stdio transport,
 * whose `rust` server is overridden to `tests/fixtures/stubborn-lsp-server.mjs`
 * (only SIGKILL ends it), and makes one `pilens_diagnostics` call so the host
 * launches it through the production LSP path. The host then ends one way,
 * and the case reads whether the server's pid survives.
 *
 * - stdin end and SIGTERM: the server is gone, and stdin end leaves no row
 *   for the host in `instances.json` (the row goes only after the kill is
 *   confirmed). Stdin end also ends it with the registry switched off
 *   (`PI_LENS_INSTANCE_REGISTRY=0`), where no registry exit hook runs.
 * - crash after the server started (#5744): an uncaught exception from a
 *   timer reaches the LSP crash guard, which exits 1 through the exit
 *   listeners, so the server is gone and the crashed host's row stays for the
 *   next start's vanished marker. Before #5744 the guard rethrew: Node exited
 *   7, ran no exit listener, and the server outlived the host.
 * - SIGKILL: no code of the host runs, so the server survives that host
 *   (the stated residual); the next MCP host's start reaps it from the row
 *   the dead host left, and prunes the row.
 * - the `fresh` worker (`mcp/worker.ts`, audit A5/A6): it exits through
 *   `process.exit` with its servers alive, and before the fix left its
 *   `instances.json` row behind with them. It reads the same `lsp.json`, so
 *   its server is the stubborn fixture too; that server and the worker's row
 *   are gone once it exits. Its disabled `typos`, overridden to the fixture
 *   as well, never starts (#5734). Behind a registry write that never lands
 *   (`tests/fixtures/stall-registry-tail.mjs`), it still exits once its exit
 *   join's bound fires, and the abandoned join is a durable ledger row
 *   (#5745 r5).
 *
 * POSIX (Linux and macOS) runs every case. Liveness is `process.kill(pid, 0)`
 * (`realIsPidAlive`) on both; the kill guard's `/proc` adoption of the server
 * for cleanup is Linux only and inert elsewhere. Windows has no signals and no
 * process groups: its host dies by TerminateProcess, and the kernel's
 * kill-on-close job ends the direct child (#5694), so it has its own block
 * below (stdin end, SIGTERM and SIGKILL, which Windows turns into the same
 * TerminateProcess). Native macOS and Windows proof is #5699's remainder; the
 * macOS leg of `Install test` runs this file on a push to master or a
 * dispatch (`.github/workflows/ci.yml`, the "POSIX case-insensitive anchors" step).
 * lane: unit (Linux), `Install test` (macOS), windows-vitest.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { realIsPidAlive } from "../../clients/pid-liveness.js";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { adoptProcessTree } from "../support/kill-guard.js";
import { scaledTestTimeout } from "../support/test-timeout-scale.js";
import { McpHarness } from "./harness.js";

const STUBBORN_SERVER = fileURLToPath(
	new URL("../fixtures/stubborn-lsp-server.mjs", import.meta.url),
);
const STALL_REGISTRY_TAIL = new URL(
	"../fixtures/stall-registry-tail.mjs",
	import.meta.url,
);
const CRASH_PRELOAD = new URL(
	"../fixtures/mcp-crash-preload.mjs",
	import.meta.url,
);

/** How long a server may take to die once its host is gone (a SIGKILL from
 *  the host's exit handler lands in microseconds; the margin is a loaded box). */
const DEATH_WAIT_MS = scaledTestTimeout(10_000);
/** How long the next host's start-time reaper may take: it runs fire and
 *  forget after the host's start, and queries `ps` before each kill. */
const REAP_WAIT_MS = scaledTestTimeout(30_000);

const servers: number[] = [];
const harnesses: McpHarness[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.dispose();
	// A server that outlived its host (the defect) is this file's to end. It
	// was adopted from its live host's tree, so the kill guard lets it through.
	for (const pid of servers.splice(0)) {
		if (!realIsPidAlive(pid)) continue;
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A Cargo project whose `rust` server is the stubborn fixture. `typos` is
 *  the fixture too, under its own pid file, and disabled: a `.rs` file
 *  launches it unless the deny applies (#5734). */
function stubbornRustProject() {
	const env = setupTestEnvironment("lsp-host-exit-5699-");
	cleanups.push(env.cleanup);
	const home = path.join(env.tmpDir, "home");
	fs.mkdirSync(home);
	const pidFile = path.join(env.tmpDir, "server.pid");
	const deniedPidFile = path.join(env.tmpDir, "denied.pid");
	fs.writeFileSync(
		path.join(home, "lsp.json"),
		JSON.stringify({
			serverOverrides: {
				rust: { command: [process.execPath, STUBBORN_SERVER, pidFile] },
				typos: { command: [process.execPath, STUBBORN_SERVER, deniedPidFile] },
			},
			disabledServers: ["ast-grep", "typos", "opengrep"],
		}),
	);
	const project = path.join(env.tmpDir, "proj");
	fs.mkdirSync(path.join(project, "src"), { recursive: true });
	fs.writeFileSync(
		path.join(project, "Cargo.toml"),
		'[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n',
	);
	const file = path.join(project, "src", "main.rs");
	fs.writeFileSync(file, "fn main() {}\n");
	return { home, project, file, pidFile, deniedPidFile };
}

function startHost(
	ws: ReturnType<typeof stubbornRustProject>,
	env: Record<string, string> = {},
): McpHarness {
	const harness = new McpHarness({
		cwd: ws.project,
		env: {
			PI_LENS_HOME: ws.home,
			PI_LENS_TEST_MODE: "0",
			PI_LENS_DISABLE_LSP_INSTALL: "1",
			PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS: "1000",
			...env,
		},
	});
	harnesses.push(harness);
	return harness;
}

function readPids(
	pidFile: string,
): { server: number; host: number } | undefined {
	try {
		const [server, host] = fs
			.readFileSync(pidFile, "utf-8")
			.trim()
			.split(" ")
			.map(Number);
		return server > 0 && host > 0 ? { server, host } : undefined;
	} catch {
		return undefined;
	}
}

/** One `pilens_diagnostics` call, then the server's pid and its host's,
 *  adopted for cleanup while the host is still alive. */
async function launchServer(
	harness: McpHarness,
	ws: ReturnType<typeof stubbornRustProject>,
): Promise<{ server: number; host: number }> {
	await harness.request(
		56991,
		"tools/call",
		{
			name: "pilens_diagnostics",
			arguments: {
				source: "lsp",
				scope: "paths",
				serverScope: "primary",
				severity: "all",
				waitMs: 500,
				paths: [ws.file],
			},
		},
		60_000,
	);
	const pids = await vi.waitFor(
		() => {
			const read = readPids(ws.pidFile);
			if (!read) throw new Error("still waiting for the server pid");
			return read;
		},
		{ timeout: 30_000, interval: 50 },
	);
	adoptProcessTree(pids.host, [pids.server]);
	servers.push(pids.server);
	return pids;
}

/** Whether `pid` is still alive after `waitMs`. */
async function survives(pid: number, waitMs: number): Promise<boolean> {
	try {
		await vi.waitFor(
			() => {
				if (realIsPidAlive(pid)) throw new Error(`pid ${pid} is alive`);
			},
			{ timeout: waitMs, interval: 100 },
		);
		return false;
	} catch {
		return true;
	}
}

type RegistryRow = { pid: number; lspChildren: Array<{ serverId: string }> };

function registryRows(home: string): RegistryRow[] {
	let text: string;
	try {
		text = fs.readFileSync(path.join(home, "instances.json"), "utf-8");
	} catch (error) {
		// #5850 F3: only a missing file means no rows. Any other failed read
		// throws, so a "row gone" assertion cannot pass on a read that failed.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return (JSON.parse(text) as { instances: RegistryRow[] }).instances;
}

function registryRowPids(home: string): number[] {
	return registryRows(home).map((row) => row.pid);
}

/** The durable `instance-registry-exit-settle-timeout` rows in `latency.log`. */
function settleTimeoutRows(home: string): unknown[] {
	let text: string;
	try {
		text = fs.readFileSync(path.join(home, "latency.log"), "utf-8");
	} catch {
		return [];
	}
	return text
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { metadata?: { kind?: string } })
		.filter(
			(row) => row.metadata?.kind === "instance-registry-exit-settle-timeout",
		);
}

function exited(pid: number): Promise<void> {
	return vi.waitFor(
		() => {
			if (realIsPidAlive(pid)) throw new Error(`host ${pid} still running`);
		},
		{ timeout: DEATH_WAIT_MS, interval: 50 },
	);
}

// lane: unit (Linux), `Install test` (macOS).
describe.runIf(process.platform !== "win32")(
	"a language server that ignores EOF and SIGTERM ends with its MCP host (#5699)",
	() => {
		it("ends the server and drops the host's row when the client closes stdin", async () => {
			const ws = stubbornRustProject();
			const harness = startHost(ws);
			const pids = await launchServer(harness, ws);
			expect(registryRowPids(ws.home)).toContain(pids.host);

			await harness.closeInput();

			expect({
				serverSurvives: await survives(pids.server, DEATH_WAIT_MS),
				hostRowLeft: registryRowPids(ws.home).includes(pids.host),
			}).toEqual({ serverSurvives: false, hostRowLeft: false });
		}, 120_000);

		// The registry's exit hook also ends the held servers; with the registry
		// switched off, the spawn seam's own exit handler is the only one left.
		it("ends the server on stdin end with the instance registry switched off", async () => {
			const ws = stubbornRustProject();
			const harness = startHost(ws, { PI_LENS_INSTANCE_REGISTRY: "0" });
			const pids = await launchServer(harness, ws);

			await harness.closeInput();

			expect(await survives(pids.server, DEATH_WAIT_MS)).toBe(false);
		}, 120_000);

		it("ends the server when the host is sent SIGTERM", async () => {
			const ws = stubbornRustProject();
			const harness = startHost(ws);
			const pids = await launchServer(harness, ws);

			process.kill(pids.host, "SIGTERM");
			await exited(pids.host);

			expect(await survives(pids.server, DEATH_WAIT_MS)).toBe(false);
		}, 120_000);

		it("ends the server and keeps the row when the host crashes after LSP start", async () => {
			const ws = stubbornRustProject();
			const exitFile = path.join(path.dirname(ws.home), "host-exit-code");
			const harness = startHost(ws, {
				NODE_OPTIONS: `--import=${CRASH_PRELOAD.href}`,
				PI_LENS_TEST_CRASH_EXIT_FILE: exitFile,
			});
			const pids = await launchServer(harness, ws);
			expect(registryRowPids(ws.home)).toContain(pids.host);

			process.kill(pids.host, "SIGUSR2");
			await exited(pids.host);

			expect({
				exitCode: fs.existsSync(exitFile)
					? fs.readFileSync(exitFile, "utf-8")
					: "no exit listener ran",
				serverSurvives: await survives(pids.server, DEATH_WAIT_MS),
				hostRowKept: registryRowPids(ws.home).includes(pids.host),
			}).toEqual({ exitCode: "1", serverSurvives: false, hostRowKept: true });
		}, 120_000);

		it("ends the fresh worker's server and drops its row when the worker exits", async () => {
			const ws = stubbornRustProject();
			const harness = startHost(ws);
			const response = await harness.request(
				56992,
				"tools/call",
				{
					name: "pilens_analyze",
					arguments: { path: ws.file, mode: "fresh" },
				},
				120_000,
			);
			expect(JSON.stringify(response)).not.toContain("fresh analyze failed");
			// The worker reads the user's lsp.json as its host does, so its rust
			// server is the stubborn fixture, whose pid file names the worker as
			// its parent. Before #5733 r1 the worker read no LSP config: it ran
			// whatever rust-analyzer the machine had, and nothing where none was
			// installed. analyzeFileFresh settles on the worker's close, so the
			// worker has exited, and its exit hook has run, by now.
			const pids = readPids(ws.pidFile);
			const denied = readPids(ws.deniedPidFile);
			if (denied) servers.push(denied.server);
			// #5734: the worker applies the whole config, the rust override and
			// the typos deny. The deny is evidence only beside the override: a
			// worker that read no config launches neither stub.
			expect({
				overrideLaunched: pids !== undefined,
				deniedLaunched: denied !== undefined,
			}).toEqual({ overrideLaunched: true, deniedLaunched: false });
			const { server, host: worker } = pids as { server: number; host: number };
			expect(realIsPidAlive(worker)).toBe(false);

			expect({
				serverSurvives: await survives(server, DEATH_WAIT_MS),
				workerRowLeft: registryRowPids(ws.home).includes(worker),
			}).toEqual({ serverSurvives: false, workerRowLeft: false });
		}, 150_000);

		it("lands a spawned command's late row removal before the worker's exit (#5831)", async () => {
			// #5831: the case above failed on CI with the server gone and the
			// worker's row left. A spawned command's row is recorded off the
			// registry tail, and its removal is chained after that record. When
			// the record landed late (behind a slower write, or a peer's hold on
			// the lock), the worker's exit join had already queued its no-op, so
			// the removal started after the join, held the lock at process.exit,
			// and the exit hook skipped the worker's row on its own hold.
			const env = setupTestEnvironment("worker-exit-join-5831-");
			cleanups.push(env.cleanup);
			const home = path.join(env.tmpDir, "home");
			fs.mkdirSync(home);
			const { registerInstance, settleRegistryWritesBeforeExit } =
				await import("../../clients/instance-registry.js");
			const { queueRegistryMutation } =
				await import("../../clients/instance-registry-tail.js");
			const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");
			// An earlier write still landing holds the tail, so the command
			// closes before its row is recorded.
			let landEarlierWrite: () => void = () => {};
			const earlierWrite = new Promise<void>((resolve) => {
				landEarlierWrite = resolve;
			});
			const previousHome = process.env.PI_LENS_HOME;
			process.env.PI_LENS_HOME = home;
			try {
				await registerInstance(env.tmpDir);
				const backlog = queueRegistryMutation(() => earlierWrite);
				await safeSpawnAsync(process.execPath, ["-e", "0"], {
					timeout: 30_000,
					resourceLabel: "worker-exit-join-5831",
				});
				const join = settleRegistryWritesBeforeExit();
				landEarlierWrite();
				const settled = await join;
				const own = registryRows(home).find((row) => row.pid === process.pid);
				await backlog;
				expect({
					settled,
					ownRow: own !== undefined,
					commandRows: own?.lspChildren.map((child) => child.serverId),
				}).toEqual({ settled: true, ownRow: true, commandRows: [] });
			} finally {
				// Before the home goes: nothing may land in it afterwards.
				landEarlierWrite();
				await settleRegistryWritesBeforeExit();
				if (previousHome === undefined) delete process.env.PI_LENS_HOME;
				else process.env.PI_LENS_HOME = previousHome;
			}
		}, 60_000);

		it("exits the fresh worker past a stalled registry write and records the abandoned join", async () => {
			// #5745 r5 F5: the worker's bounded exit join wrote only stderr when
			// the bound fired. A write that never lands, preloaded into the host
			// and the worker it forks, makes it fire. No language server runs:
			// the stall also keeps the worker's exit hook from arming.
			const env = setupTestEnvironment("worker-settle-5745-");
			cleanups.push(env.cleanup);
			const home = path.join(env.tmpDir, "home");
			const project = path.join(env.tmpDir, "proj");
			fs.mkdirSync(home);
			fs.mkdirSync(project);
			fs.writeFileSync(
				path.join(home, "lsp.json"),
				JSON.stringify({ disabledServers: ["ast-grep", "typos", "opengrep"] }),
			);
			const file = path.join(project, "notes.txt");
			fs.writeFileSync(file, "hello\n");
			const harness = new McpHarness({
				cwd: project,
				env: {
					PI_LENS_HOME: home,
					PI_LENS_TEST_MODE: "0",
					PI_LENS_DISABLE_LSP_INSTALL: "1",
					NODE_OPTIONS: `--import=${STALL_REGISTRY_TAIL.href}`,
				},
			});
			harnesses.push(harness);

			const response = await harness.request(
				56993,
				"tools/call",
				{ name: "pilens_analyze", arguments: { path: file, mode: "fresh" } },
				120_000,
			);

			// analyzeFileFresh settles on the worker's close: a worker the bound
			// did not release would end only at its 120 s kill, as a failure.
			expect(JSON.stringify(response)).not.toContain("fresh analyze failed");
			expect(settleTimeoutRows(home)).toHaveLength(1);
		}, 150_000);

		it("reaps a SIGKILLed host's server at the next MCP host's start", async () => {
			const ws = stubbornRustProject();
			const first = startHost(ws);
			const pids = await launchServer(first, ws);

			await first.kill();
			// The stated residual: no code of a SIGKILLed host runs, so its
			// server outlives it until the next host starts.
			expect(realIsPidAlive(pids.server)).toBe(true);
			expect(registryRowPids(ws.home)).toContain(pids.host);

			const second = startHost(ws);
			await second.waitForStderr("[pi-lens-mcp] ready");

			expect({
				serverSurvives: await survives(pids.server, REAP_WAIT_MS),
				deadRowLeft: await vi
					.waitFor(
						() => {
							if (registryRowPids(ws.home).includes(pids.host))
								throw new Error("dead row still listed");
						},
						{ timeout: REAP_WAIT_MS, interval: 100 },
					)
					.then(
						() => false,
						() => true,
					),
			}).toEqual({ serverSurvives: false, deadRowLeft: false });
		}, 150_000);
	},
);

// Windows has no process groups and no signal handlers: SIGTERM and SIGKILL
// are both TerminateProcess on the host, so no host code runs on either, and
// the server ends only because libuv's kill-on-close job holds it (#5694).
// Recurrence: a server launched behind cmd.exe or detached from the job
// (#5694's spaced path and npm shim) outlives the host here; the containment
// file pins that per launch route, and this block drives the real MCP host
// entry. Not proven here: a server that is not the host's direct child (the
// containment file's routes).
// lane: windows-vitest
describe.runIf(process.platform === "win32")(
	"a language server that ignores EOF ends with its MCP host on Windows (#5699)",
	() => {
		const caseTimeout = scaledTestTimeout(120_000);

		it(
			"ends the server and drops the host's row when the client closes stdin",
			async () => {
				const ws = stubbornRustProject();
				const harness = startHost(ws);
				const pids = await launchServer(harness, ws);
				expect(registryRowPids(ws.home)).toContain(pids.host);

				await harness.closeInput();

				expect({
					serverSurvives: await survives(pids.server, DEATH_WAIT_MS),
					hostRowLeft: registryRowPids(ws.home).includes(pids.host),
				}).toEqual({ serverSurvives: false, hostRowLeft: false });
			},
			caseTimeout,
		);

		for (const signal of ["SIGTERM", "SIGKILL"] as const) {
			it(
				"ends the server when the host is sent ".concat(signal),
				async () => {
					const ws = stubbornRustProject();
					const harness = startHost(ws);
					const pids = await launchServer(harness, ws);

					process.kill(pids.host, signal);
					await exited(pids.host);

					expect(await survives(pids.server, DEATH_WAIT_MS)).toBe(false);
				},
				caseTimeout,
			);
		}
	},
);
