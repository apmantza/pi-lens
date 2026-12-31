// flake-shape: real-process-spawn — the subject is which processes outlive a real pi process when it quits or crashes: pi's own quit path (session_shutdown, then process.exit), the extension's exit listeners, a language server in its own process group, and the next session's start-time reaper, none of which an in-process tier runs.
// flake-shape: ungoverned-wait-for — the server is pi's child and, once pi is gone, nobody's; its start shows only as the pid file it writes, its death only as its pid going away, the settle's heartbeat only as the row it rewrites, the next session's vanished marker only as a sessionstart.log line, and the stall hold only as the events file the fixture writes, none of which exposes an awaitable, and each poll is bounded by its own timeout.
/**
 * #5699: a language server that ignores stdin EOF and SIGTERM must be gone
 * after a pi quit, and a quit that cannot confirm the death must leave the
 * host's `instances.json` row for the next session to reap.
 *
 * Before the fix the quit's `session_shutdown` removed the row
 * (`deregisterInstance`) before anything killed the server, then sent the
 * server's group SIGTERM and put the SIGKILL on an unref'd timer that never
 * fires before pi exits. A server ignoring SIGTERM outlived pi in no record,
 * and the next session's reaper could not find it (audit A2, probe B2).
 *
 * Each case runs the real pi CLI in RPC mode with the built extension, whose
 * `rust` server is overridden (user `lsp.json` under the pinned
 * `PI_LENS_HOME`) to `tests/fixtures/stubborn-lsp-server.mjs`, and one
 * scripted `lens_diagnostics` call launches it through the production path.
 *
 * - quit: closing RPC stdin runs pi's own shutdown (`session_shutdown`
 *   reason "quit", then `process.exit(0)`). The server is gone, and pi's row
 *   is gone with it, also while a heartbeat holds the registry lock across
 *   the quit (#6081), inside the 500 ms quit budget or past it (r3).
 * - quit that cannot confirm: an extension loaded after pi-lens SIGKILLs pi
 *   inside `session_shutdown`, after pi-lens's teardown ran and before any
 *   `exit` listener. The server survives that pi (the stated residual), and
 *   the next pi session's start reaps it from the row the quit kept.
 * - crash: an uncaught exception before any language server starts (#5733
 *   r4). pi's row stays, and the next session logs it as vanished.
 * - crash after the server started (#5744): the LSP crash guard is
 *   installed, and exits 1 through the exit listeners, so the server is gone
 *   and pi's row stays. Before #5744 the guard rethrew: Node exited 7, ran no
 *   exit listener, and the server outlived pi.
 *
 * POSIX (Linux and macOS) runs all four cases; liveness is
 * `process.kill(pid, 0)` and the kill guard's `/proc` adoption of the server
 * for cleanup is Linux only and inert elsewhere. Windows runs the quit and
 * crash cases in its own block: its pi dies by TerminateProcess, and the
 * kernel's kill-on-close job ends the direct child (#5694). The unconfirmed
 * quit and the vanished marker are POSIX residual and registry cases. The
 * macOS leg of `Install test` runs this file on a push to master or a
 * dispatch (`.github/workflows/ci.yml`, the "POSIX case-insensitive anchors" step).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { realIsPidAlive } from "../../clients/pid-liveness.js";
import {
	claimScratchDir,
	SCRATCH_DIR_ROOT,
} from "../../scripts/lib/scratch-dir.mjs";
import { removeTempDirSync } from "../clients/test-utils.js";
import { adoptProcessTree } from "../support/kill-guard.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { scaledTestTimeout } from "../support/test-timeout-scale.js";
import {
	createRealPiProject,
	realHarnessFixtureRoot,
	withRealPi,
} from "../support/real-pi-harness.js";

const FIXTURE = "lsp-host-exit";
const STUBBORN_SERVER = fileURLToPath(
	new URL("../fixtures/stubborn-lsp-server.mjs", import.meta.url),
);
const KILL_ON_SHUTDOWN = path.join(
	realHarnessFixtureRoot,
	FIXTURE,
	"kill-on-shutdown-extension.mjs",
);
const CRASH = path.join(realHarnessFixtureRoot, FIXTURE, "crash-extension.mjs");
const DEATH_WAIT_MS = scaledTestTimeout(10_000);
const REAP_WAIT_MS = scaledTestTimeout(30_000);

const servers: number[] = [];
const dirs: string[] = [];

afterEach(() => {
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
	for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});

/** A pinned home whose `rust` server is the stubborn fixture, and a project
 *  both sessions of a case share. */
function stubbornHome() {
	const home = claimScratchDir(SCRATCH_DIR_ROOT, "lsp-host-exit-home");
	dirs.push(home);
	const pidFile = path.join(home, "server.pid");
	fs.writeFileSync(
		path.join(home, "lsp.json"),
		JSON.stringify({
			serverOverrides: {
				rust: { command: [process.execPath, STUBBORN_SERVER, pidFile] },
			},
			disabledServers: ["ast-grep", "typos", "opengrep"],
		}),
	);
	const project = createRealPiProject(FIXTURE, home);
	return { home, project, pidFile };
}

/** pi trusts the project (`--approve`): the override is a project-code
 *  server, which an untrusted project refuses to spawn. */
const ARGS = ["--approve"];
const ENV = {
	PI_LENS_TEST_MODE: "0",
	PI_LENS_DISABLE_LSP_INSTALL: "1",
	PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS: "1000",
};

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

/** Prompt the scripted `lens_diagnostics` call, then the server's pid and its
 *  host's, adopted for cleanup while the host is alive. */
async function launchServer(
	pi: Parameters<Parameters<typeof withRealPi>[1]>[0],
	pidFile: string,
): Promise<{ server: number; host: number }> {
	await pi.prompt("check the file");
	await pi.awaitToolResult("lens_diagnostics");
	const pids = await vi.waitFor(
		() => {
			const read = readPids(pidFile);
			if (!read) throw new Error("still waiting for the server pid");
			return read;
		},
		{ timeout: 30_000, interval: 50 },
	);
	adoptProcessTree(pids.host, [pids.server]);
	servers.push(pids.server);
	// The settle's heartbeat writes the row under the registry lock. Quit only
	// once it landed: a quit while this process's own async registry write
	// holds the lock cannot remove the row by any route (the sync removal
	// refuses to wait on its own process), and that race is not the subject.
	await pi.events("agent_end");
	await vi.waitFor(
		() => {
			const row = registryRows(path.dirname(pidFile)).find(
				(entry) => entry.pid === pids.host,
			);
			if (!row || row.heartbeatAt === row.startedAt)
				throw new Error("still waiting for the settle's heartbeat");
		},
		{ timeout: 30_000, interval: 100 },
	);
	return pids;
}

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

interface RegistryRow {
	pid: number;
	startedAt: string;
	heartbeatAt: string;
	lspChildren: Array<{ pid: number }>;
}

function registryRows(home: string): RegistryRow[] {
	try {
		return (
			JSON.parse(
				fs.readFileSync(path.join(home, "instances.json"), "utf-8"),
			) as {
				instances: RegistryRow[];
			}
		).instances;
	} catch {
		return [];
	}
}

/** #6132 F3: the stall fixture's recorded hold/quit/release events. The
 *  `*Ns` fields are monotonic process-clock tokens (ns) from the pi process;
 *  the `*At` fields are wall-clock, for reading a red run. */
interface StallEvents {
	holdEnteredAt: number;
	holdEnteredNs: string;
	quitStartedAt: number;
	quitStartedNs: string;
	/** Absent when pi exited while the hold was still active. */
	releasedAt?: number;
	releasedNs?: string;
	releaseCause?: string;
}

function stallEventsFile(home: string): string {
	return path.join(home, "stall-registry-events.json");
}

function readStallEvents(home: string): StallEvents {
	return JSON.parse(
		fs.readFileSync(stallEventsFile(home), "utf-8"),
	) as StallEvents;
}

/** #6081 r3: the registry's ledger rows from pi's run, so a red names the
 *  path that kept the row (deadline, lock, identity or write). */
function registryRecords(home: string): string[] {
	return readNdjsonRows<{ metadata?: { kind?: string; cause?: string } }>(
		path.join(home, "latency.log"),
	)
		.rows.map((row) => row.metadata)
		.filter(
			(meta) =>
				meta?.kind?.startsWith("instance-registry") === true ||
				meta?.kind === "hook-await-exceeded",
		)
		.map((meta) => JSON.stringify(meta));
}

/** pi quits: the server is gone and pi's row is gone with it. With
 *  `stallHoldMs`, a heartbeat holds the registry lock from before the quit
 *  until that long after it. */
async function quitOutcome(stallHoldMs?: number) {
	const stallRegistry = stallHoldMs !== undefined;
	const ws = stubbornHome();
	const pids = await withRealPi(
		{
			fixture: FIXTURE,
			script: "script.json",
			home: ws.home,
			project: ws.project,
			env: ENV,
			args: ARGS,
			extensions: stallRegistry
				? [
						path.join(
							realHarnessFixtureRoot,
							FIXTURE,
							"stall-registry-extension.mjs",
						),
					]
				: [],
		},
		async (pi) => {
			const launched = await launchServer(pi, ws.pidFile);
			if (stallRegistry) {
				await pi.prompt(`/real-harness-stall-registry ${stallHoldMs}`);
				// #6132 F3: the prompt response is prompt preflight, not the
				// command handler's completion. Wait for the fixture's recorded
				// hold before quitting, so the quit trigger lands inside the
				// hold instead of racing it.
				await vi.waitFor(
					() => {
						if (!fs.existsSync(stallEventsFile(ws.home)))
							throw new Error("the stall hold has not been recorded yet");
						const recorded = JSON.parse(
							fs.readFileSync(stallEventsFile(ws.home), "utf-8"),
						) as Partial<StallEvents>;
						if (recorded.holdEnteredNs === undefined)
							throw new Error("the stall hold has not been recorded yet");
					},
					{ timeout: 30_000, interval: 25 },
				);
			}
			await pi.quit();
			return launched;
		},
	);
	return {
		serverSurvives: await survives(pids.server, DEATH_WAIT_MS),
		hostRowLeft: registryRows(ws.home).some((row) => row.pid === pids.host),
		stallEvents: stallRegistry ? readStallEvents(ws.home) : undefined,
		records: registryRecords(ws.home),
	};
}

/** The server is gone and so is pi's row; a red shows the registry's ledger
 *  rows, or that there are none (#4909). */
function expectQuitDroppedRow(
	outcome: Awaited<ReturnType<typeof quitOutcome>>,
): void {
	expect(outcome.serverSurvives).toBe(false);
	expect(
		outcome.hostRowLeft,
		outcome.records.join("\n") ||
			"the row is left and latency.log has no instance-registry or hook-await-exceeded record",
	).toBe(false);
}

/** #6081: a hold that releases inside the 500 ms quit budget. */
const IN_BUDGET_HOLD_MS = 150;
/** #6081 r3: a hold past that budget, so pi exits while its own heartbeat
 *  still holds the registry lock (the Windows red: run 49832077960). */
const PAST_BUDGET_HOLD_MS = 2_000;

/** pi quits while a heartbeat holds the registry lock: the server is gone
 *  and so is pi's row. #6132 F3: the hold covers the quit trigger every run;
 *  the orderings are strict on the fixture's monotonic process clock. */
async function expectRowDroppedAfterHeldQuit(holdMs: number) {
	const outcome = await quitOutcome(holdMs);
	expectQuitDroppedRow(outcome);
	const events = outcome.stallEvents as StallEvents;
	expect(BigInt(events.holdEnteredNs)).toBeLessThan(
		BigInt(events.quitStartedNs),
	);
	if (holdMs === PAST_BUDGET_HOLD_MS) {
		// pi exited inside the hold: the exit removal ran under this
		// process's own lock hold, not after its release.
		expect(events.releaseCause).toBeUndefined();
		return;
	}
	expect(events.releaseCause).toBe("quit-start");
	expect(BigInt(events.quitStartedNs)).toBeLessThan(
		BigInt(events.releasedNs as string),
	);
}

/** pi crashes after the server started: the server is gone, pi's row stays
 *  and pi exits 1. */
async function crashOutcome() {
	const ws = stubbornHome();
	const outcome = await withRealPi(
		{
			fixture: FIXTURE,
			script: "script.json",
			home: ws.home,
			project: ws.project,
			env: ENV,
			args: ARGS,
			extensions: [CRASH],
		},
		async (pi) => {
			const launched = await launchServer(pi, ws.pidFile);
			// Nothing emits this event: the wait ends when pi exits, and
			// rejects with pi's exit code. No request may follow the crash,
			// since a write to a dead pi's stdin fails EPIPE.
			const exitCode = pi.events("lsp-host-exit-never-emitted").then(
				() => "pi did not exit",
				(error: { code?: number | null }) => error.code,
			);
			// The command returns before its timer throws, so pi answers.
			await pi.prompt("/real-harness-crash");
			return { launched, exitCode: await exitCode };
		},
	);
	return {
		exitCode: outcome.exitCode,
		serverSurvives: await survives(outcome.launched.server, DEATH_WAIT_MS),
		hostRowKept: registryRows(ws.home).some(
			(row) => row.pid === outcome.launched.host,
		),
	};
}

// lane: real-harness (Linux), `Install test` (macOS).
describe.runIf(process.platform !== "win32")(
	"a language server that ignores EOF and SIGTERM ends with a pi quit (#5699)",
	() => {
		it("ends the server and drops pi's row when pi quits", async () => {
			expectQuitDroppedRow(await quitOutcome());
		}, 180_000);

		it("drops pi's row when a heartbeat holds the lock at quit (#6081)", async () => {
			await expectRowDroppedAfterHeldQuit(IN_BUDGET_HOLD_MS);
		}, 180_000);

		it("drops pi's row when its heartbeat holds the lock past the quit deadline (#6081)", async () => {
			await expectRowDroppedAfterHeldQuit(PAST_BUDGET_HOLD_MS);
		}, 180_000);

		it("keeps an unconfirmed quit's row for the next session to reap", async () => {
			const ws = stubbornHome();
			const pids = await withRealPi(
				{
					fixture: FIXTURE,
					script: "script.json",
					home: ws.home,
					project: ws.project,
					env: ENV,
					args: ARGS,
					extensions: [KILL_ON_SHUTDOWN],
				},
				async (pi) => {
					const launched = await launchServer(pi, ws.pidFile);
					await pi.quit();
					return launched;
				},
			);
			// The stated residual: pi died before its exit listeners, so the
			// server outlives it until the next session starts.
			expect(realIsPidAlive(pids.server)).toBe(true);
			expect(
				registryRows(ws.home)
					.find((row) => row.pid === pids.host)
					?.lspChildren.map((child) => child.pid),
			).toEqual([pids.server]);

			await withRealPi(
				{
					fixture: FIXTURE,
					script: "script.json",
					home: ws.home,
					project: ws.project,
					env: ENV,
					args: ARGS,
				},
				async () => {
					expect(await survives(pids.server, REAP_WAIT_MS)).toBe(false);
				},
			);
		}, 240_000);

		it("ends the server and keeps a crashed pi's row after LSP start", async () => {
			expect(await crashOutcome()).toEqual({
				exitCode: 1,
				serverSurvives: false,
				hostRowKept: true,
			});
		}, 180_000);

		// #5733 r4 F2: the exit hook also ran after an uncaught exception and
		// removed the crashed pi's row, so the next session had no dead row to
		// report as vanished. The crash comes before any language server starts:
		// the LSP client's crash guard is not installed yet, so Node's default
		// handler runs the exit listeners with code 1, as pi's interactive crash
		// handler does with its process.exit(1).
		it("keeps a crashed pi's row for the next session's vanished marker", async () => {
			const ws = stubbornHome();
			const host = await withRealPi(
				{
					fixture: FIXTURE,
					script: "script.json",
					home: ws.home,
					project: ws.project,
					env: ENV,
					args: ARGS,
					extensions: [CRASH],
				},
				async (pi) => {
					// session_start registers pi without awaiting the write.
					const registered = await vi.waitFor(
						() => {
							const [row] = registryRows(ws.home);
							if (!row) throw new Error("pi's row is not written yet");
							return row.pid;
						},
						{ timeout: 30_000, interval: 50 },
					);
					// The command returns before its timer throws, so pi answers.
					await pi.prompt("/real-harness-crash");
					expect(await survives(registered, DEATH_WAIT_MS)).toBe(false);
					return registered;
				},
			);
			expect(registryRows(ws.home).map((row) => row.pid)).toEqual([host]);

			const log = path.join(ws.home, "sessionstart.log");
			const marker = () =>
				(fs.existsSync(log) ? fs.readFileSync(log, "utf-8") : "")
					.split("\n")
					.find((line) => line.includes(`previous instance pid ${host} `));
			await withRealPi(
				{
					fixture: FIXTURE,
					script: "script.json",
					home: ws.home,
					project: ws.project,
					env: ENV,
					args: ARGS,
				},
				async () => {
					await vi.waitFor(
						() => {
							if (!marker()) throw new Error("no vanished marker yet");
						},
						{ timeout: REAP_WAIT_MS, interval: 100 },
					);
				},
			);
			expect(marker()).toMatch(/exited without shutdown$/);
		}, 240_000);
	},
);

// Windows pi runs its quit teardown and exits, or exits 1 through its exit
// listeners on a crash; the server, the host's direct child, ends with it, by
// the ledger or by the kill-on-close job (#5694). Not proven here: a server
// behind cmd.exe or an npm shim (the containment file's routes), and the
// POSIX-only unconfirmed quit.
// lane: windows-vitest
describe.runIf(process.platform === "win32")(
	"a language server that ignores EOF ends with a pi quit on Windows (#5699)",
	() => {
		it(
			"ends the server and drops pi's row when pi quits",
			async () => {
				expectQuitDroppedRow(await quitOutcome());
			},
			scaledTestTimeout(180_000),
		);

		it(
			"drops pi's row when a heartbeat holds the lock at quit (#6081)",
			async () => {
				await expectRowDroppedAfterHeldQuit(IN_BUDGET_HOLD_MS);
			},
			scaledTestTimeout(180_000),
		);

		it(
			"drops pi's row when its heartbeat holds the lock past the quit deadline (#6081)",
			async () => {
				await expectRowDroppedAfterHeldQuit(PAST_BUDGET_HOLD_MS);
			},
			scaledTestTimeout(180_000),
		);

		it(
			"ends the server and keeps a crashed pi's row after LSP start",
			async () => {
				expect(await crashOutcome()).toEqual({
					exitCode: 1,
					serverSurvives: false,
					hostRowKept: true,
				});
			},
			scaledTestTimeout(180_000),
		);
	},
);
