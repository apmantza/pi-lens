// flake-shape: real-process-spawn — the subject is which processes outlive a real host process: its exit handler, a runner's real process group whose leader is gone, and the next host's start-time reaper, none of which an in-process double has.
// flake-shape: ungoverned-wait-for — the group member is no child of this process: its start is visible only as the pid file it writes and its death only as its pid leaving /proc, neither exposes an awaitable, and each poll is bounded by its own timeout.
// flake-shape: in-process-mock — #5985 L1: a pass-through around the real launchLSP resets the service once the real process is up; the reset, the stale-launch kill and the process group are real, and a real session's reset from another hook cannot be timed into that window. #5985 F4: one case makes client.js fail to load, which no real module graph does on demand, to prove the stale launch still ends its leader and records it.
/**
 * #5985 L2-L4: a runner's process group outlives its leader, and the owner
 * record must not end with the leader.
 *
 * Each case runs `tests/fixtures/owned-group-host-5985.mjs` as a real host
 * process. The host runs one runner through the built `safeSpawnAsync`; the
 * runner starts a group member that ignores SIGTERM, then its leader exits.
 *
 * - L2: the leader exits 0 and the host exits. Before the fix the leader's
 *   exit dropped the pid from the exit ledger and the member outlived the
 *   host.
 * - L3: the 300 ms timeout's SIGTERM ends the leader, the member ignores it,
 *   and the host exits inside the 1 s escalation window, which was the only
 *   owner of the group left.
 * - L4: the host is SIGKILLed with the member alive and its leader gone,
 *   before or after the kill, and a second host runs the start-time sweep.
 *   Before the fix the row was dropped on the leader's exit, or the sweep
 *   judged it by the dead leader and pruned it, so nothing reaped the member.
 *   The same holds for a language server started through `launchLSP` and
 *   `createLSPClient`, whose row left on the leader's exit.
 *
 * L2-L4 run on Linux and macOS (#5699: the macOS leg of `Install test` runs
 * this file on a push to master or a dispatch, its "POSIX case-insensitive
 * anchors" step); liveness is `/proc` on Linux and `ps` elsewhere. The cases
 * after them read `/proc` for the tag or the walk, or pin the Linux held-store
 * contract, and stay Linux only (lane: Unit tests (ubuntu)). Windows has no
 * process groups (its runner tree is #5729's).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	endHeldChildren,
	holdsChildren,
	releaseWhenGroupGone,
} from "../../clients/held-children.js";
import {
	deregisterInstance,
	registerInstance,
} from "../../clients/instance-registry.js";
import { realIsPidAlive } from "../../clients/pid-liveness.js";
import { holdOwnChildPid, safeSpawnAsync } from "../../clients/safe-spawn.js";
import { waitFor } from "./interleaving-kit.js";
import { removeTempDirSync, setupTestEnvironment } from "./test-utils.js";

/**
 * The one double in this file, and a pass-through: the real `launchLSP` runs,
 * and `afterLaunch`, when set, runs once before the launch returns. It stands
 * for a service reset that lands while a launch is in flight (#5985 L1).
 */
const launchHook = vi.hoisted(() => ({
	afterLaunch: undefined as undefined | (() => Promise<void>),
	onLaunched: undefined as
		| undefined
		| ((handle: {
				process: import("node:child_process").ChildProcess;
		  }) => void),
}));
vi.mock("../../clients/lsp/launch.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/lsp/launch.js")>();
	return {
		...actual,
		launchLSP: async (...args: Parameters<typeof actual.launchLSP>) => {
			const launched = await actual.launchLSP(...args);
			launchHook.onLaunched?.(launched);
			launchHook.onLaunched = undefined;
			const hook = launchHook.afterLaunch;
			launchHook.afterLaunch = undefined;
			await hook?.();
			return launched;
		},
	};
});

const HOST = fileURLToPath(
	new URL("../fixtures/owned-group-host-5985.mjs", import.meta.url),
);
/** A SIGKILL from the host's exit handler lands at once; the margin is a
 *  loaded box. */
const DEATH_WAIT_MS = 10_000;

const hosts: ChildProcess[] = [];
const members: number[] = [];
const dirs: string[] = [];

afterEach(() => {
	for (const host of hosts.splice(0))
		if (host.exitCode === null && host.signalCode === null)
			host.kill("SIGKILL");
	// A member that outlived its host (the defect) is no child of this
	// process, so the kill guard refuses it from here; a child issues it.
	for (const pid of members.splice(0))
		spawnSync("/bin/sh", ["-c", `kill -9 ${pid} 2>/dev/null; true`]);
	for (const dir of dirs.splice(0)) removeTempDirSync(dir);
	// The F4 case's doMock is undone here, not in the case: a timed-out case
	// would leave it for the next shuffled one (AGENTS.md).
	vi.doUnmock("../../clients/lsp/client.js");
	// The evicted-group case's PI_LENS_HOME stub, for the same reason.
	vi.unstubAllEnvs();
	vi.resetModules();
});

function workspace() {
	const env = setupTestEnvironment("pi-lens-group-ledger-5985-");
	dirs.push(env.tmpDir);
	const home = path.join(env.tmpDir, "home");
	const run = path.join(env.tmpDir, "run");
	const project = path.join(env.tmpDir, "project");
	for (const dir of [home, run, project]) fs.mkdirSync(dir);
	return { home, run, project };
}

type Workspace = ReturnType<typeof workspace>;

function startHost(ws: Workspace, mode: string): ChildProcess {
	fs.rmSync(path.join(ws.run, "ready"), { force: true });
	// A host that dies before it writes a pid says why in its stderr, which a
	// failed `readPid` quotes; macOS has no other way to see it on CI.
	const stderr = fs.openSync(path.join(ws.home, "host.stderr"), "a");
	const host = spawn(process.execPath, [HOST, mode, ws.run, ws.project], {
		stdio: ["ignore", "ignore", stderr],
		env: {
			...process.env,
			HOME: ws.home,
			PI_LENS_HOME: path.join(ws.home, ".pi-lens"),
			PILENS_DATA_DIR: path.join(ws.home, "data"),
			PI_LENS_TEST_MODE: "0",
		},
	});
	fs.closeSync(stderr);
	hosts.push(host);
	return host;
}

function exited(child: ChildProcess): Promise<void> {
	return new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) resolve();
		else child.once("exit", () => resolve());
	});
}

async function readPid(ws: Workspace, name: string): Promise<number> {
	try {
		return await vi.waitFor(
			() => {
				const pid = Number(fs.readFileSync(path.join(ws.run, name), "utf8"));
				if (!(pid > 0)) throw new Error(`${name} not written`);
				return pid;
			},
			{ timeout: 15_000, interval: 20 },
		);
	} catch (error) {
		const stderr = fs.readFileSync(path.join(ws.home, "host.stderr"), "utf8");
		throw new Error(["host stderr:", stderr || "(empty)"].join(" "), {
			cause: error,
		});
	}
}

async function ready(ws: Workspace): Promise<Record<string, unknown>> {
	return vi.waitFor(
		() => JSON.parse(fs.readFileSync(path.join(ws.run, "ready"), "utf8")),
		{ timeout: 20_000, interval: 25 },
	);
}

/** Gone, or a zombie nobody will run again. Linux reads `/proc`; macOS has
 *  none, and every pid asked here is an orphan launchd reaps or a child of a
 *  host that has exited, so a pid `kill(pid, 0)` cannot reach is gone. */
function isGone(pid: number): boolean {
	if (process.platform !== "linux") return !realIsPidAlive(pid);
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
	} catch {
		return true;
	}
}

/** Whether `pid` is still running after `waitMs`. */
async function survives(pid: number, waitMs: number): Promise<boolean> {
	try {
		await vi.waitFor(
			() => {
				if (!isGone(pid)) throw new Error(`pid ${pid} is alive`);
			},
			{ timeout: waitMs, interval: 50 },
		);
		return false;
	} catch {
		return true;
	}
}

function entryPids(ws: Workspace): number[] {
	const file = path.join(ws.home, ".pi-lens", "instances.json");
	if (!fs.existsSync(file)) return [];
	return (
		JSON.parse(fs.readFileSync(file, "utf8")) as {
			instances: Array<{ pid: number }>;
		}
	).instances.map((entry) => entry.pid);
}

/**
 * Whether the host's exit ends a group whose leader has already exited.
 * Linux reads `/proc`, so the exit kill proves the group is the host's and
 * signals it. macOS has no `/proc`: a leader that has exited may have had its
 * pid recycled, so the exit kill refuses the group signal (`isOwnLiveChild`),
 * keeps the host's row, and leaves the group to the next start, which L4
 * covers. Pinned so a change to either side shows up as a red here (#5699,
 * observed on the macOS leg of `Install test`).
 */
const EXIT_ENDS_LEADERLESS_GROUP = process.platform === "linux";

// lane: Unit tests (ubuntu), `Install test` (macOS). The group and the exit
// ledger are POSIX; Windows has no groups.
describe.skipIf(process.platform === "win32")(
	"a runner's process group stays owned after its leader exits (#5985)",
	() => {
		it("[L2] a runner that exits 0: Linux ends its member and drops the host's row when the host exits; macOS leaves both to the next start", async () => {
			const ws = workspace();
			const host = startHost(ws, "success-exit");
			const member = await readPid(ws, "member.pid");
			members.push(member);
			await exited(host);

			expect({
				result: await ready(ws),
				memberSurvives: await survives(member, DEATH_WAIT_MS),
				entryKept: entryPids(ws).includes(host.pid as number),
			}).toEqual({
				result: { host: host.pid, status: 0, failure: null },
				memberSurvives: !EXIT_ENDS_LEADERLESS_GROUP,
				entryKept: !EXIT_ENDS_LEADERLESS_GROUP,
			});
		}, 60_000);

		it("[L3] a timed-out runner's SIGTERM-hardy member: Linux ends it and drops the host's row inside the escalation window; macOS leaves both to the next start", async () => {
			const ws = workspace();
			const host = startHost(ws, "timeout-exit");
			const member = await readPid(ws, "member.pid");
			members.push(member);
			await exited(host);

			expect({
				result: await ready(ws),
				memberSurvives: await survives(member, DEATH_WAIT_MS),
				entryKept: entryPids(ws).includes(host.pid as number),
			}).toEqual({
				result: { host: host.pid, status: null, failure: "timeout" },
				memberSurvives: !EXIT_ENDS_LEADERLESS_GROUP,
				entryKept: !EXIT_ENDS_LEADERLESS_GROUP,
			});
		}, 60_000);

		for (const [mode, what] of [
			["success-wait", "runner group whose leader exited before"],
			["inflight-wait", "runner group whose leader exited after"],
			["lsp-wait", "language server group whose leader exited before"],
		] as const) {
			it(`[L4] the next start reaps a SIGKILLed host's ${what} the host died`, async () => {
				const ws = workspace();
				const first = startHost(ws, mode);
				const leader = await readPid(ws, "leader.pid");
				const member = await readPid(ws, "member.pid");
				members.push(member);
				const { host } = await ready(ws);
				first.kill("SIGKILL");
				await exited(first);
				// The leader is gone (it exited by itself), its member is not.
				await vi.waitFor(
					() => {
						if (!isGone(leader)) throw new Error("leader alive");
					},
					{ timeout: 15_000, interval: 50 },
				);
				expect(isGone(member)).toBe(false);
				expect(entryPids(ws)).toContain(host);

				const second = startHost(ws, "sweep");
				await exited(second);

				expect({
					sweepExit: second.exitCode,
					memberSurvives: await survives(member, DEATH_WAIT_MS),
					deadEntryLeft: entryPids(ws).includes(host as number),
				}).toEqual({
					sweepExit: 0,
					memberSurvives: false,
					deadEntryLeft: false,
				});
			}, 90_000);
		}
	},
);

describe.skipIf(process.platform !== "linux")(
	"a runner's process group ledger on Linux (#5985)",
	() => {
		// Recurrence: a runner whose group ended with its leader was held and
		// counted as outliving it, so every command run filled the held store
		// and the health record with groups that were already gone.
		it("holds and counts only a group that outlives its leader", async () => {
			const ws = workspace();
			resetDegradationLedger();
			const outlived = () =>
				getDegradationSummary().filter(
					(row) => row.kind === "held-group-outlived-leader",
				);
			const run = (script: string) =>
				safeSpawnAsync("/bin/sh", ["-c", script, "sh", ws.run], {
					timeout: 30_000,
					resourceLabel: "owned-group-5985",
					cooldown: false,
				});

			expect((await run("echo ok")).status).toBe(0);
			const afterClean = outlived();

			expect(
				(
					await run(
						`(trap '' TERM; exec sleep 60) </dev/null >/dev/null 2>&1 & echo $! > "$1/member.pid"`,
					)
				).status,
			).toBe(0);
			members.push(await readPid(ws, "member.pid"));

			expect({ afterClean, afterLinger: outlived() }).toMatchObject({
				afterClean: [],
				afterLinger: [{ count: 1, latestReasons: [{ subject: "safe-spawn" }] }],
			});
		});

		// Recurrence (#5985 F1): a held group that went empty kept its number,
		// and the host-exit kill SIGKILLed the foreign group that took it.
		it("[F1] the host-exit kill spares a leaderless group no member of which carries this host's tag, and keeps the host's entry", async () => {
			const ws = workspace();
			const host = startHost(ws, "untagged-exit");
			const member = await readPid(ws, "member.pid");
			members.push(member);
			await exited(host);

			expect({
				result: await ready(ws),
				memberSurvives: await survives(member, 3_000),
				entryKept: entryPids(ws).includes(host.pid as number),
			}).toEqual({
				result: { host: host.pid, status: 0, failure: null },
				memberSurvives: true,
				entryKept: true,
			});
		}, 60_000);

		// Recurrence (#5985 F6): a leader that exited beside a helper already
		// ending left a group of zombies, held and counted as a leftover.
		it("neither holds nor counts a group left with only a zombie", async () => {
			const ws = workspace();
			resetDegradationLedger();
			// The subshell starts `sleep 0` in the group, then leaves the group
			// (setsid) as a parent that never reaps it: once the leader exits,
			// the group holds only that zombie.
			const result = await safeSpawnAsync(
				"/bin/sh",
				[
					"-c",
					`(sleep 0 & exec setsid sleep 60) </dev/null >/dev/null 2>&1 & echo $! > "$1/member.pid"; sleep 0.5`,
					"sh",
					ws.run,
				],
				{ timeout: 30_000, resourceLabel: "owned-group-5985", cooldown: false },
			);
			members.push(await readPid(ws, "member.pid"));

			expect({
				status: result.status,
				outlived: getDegradationSummary().filter(
					(row) => row.kind === "held-group-outlived-leader",
				),
			}).toEqual({ status: 0, outlived: [] });
		});

		// Recurrence: a row kept for a group that outlived its leader is never
		// released once the group ends, so a live host lists a dead server for
		// the rest of its session.
		it("a live host drops the server's row once its leaderless group is gone", async () => {
			const ws = workspace();
			const host = startHost(ws, "lsp-release");
			const member = await readPid(ws, "member.pid");
			members.push(member);
			const held = await ready(ws);
			spawnSync("/bin/sh", ["-c", `kill -9 ${member}`]);
			await vi.waitFor(
				() => {
					if (!isGone(member)) throw new Error("member alive");
				},
				{ timeout: DEATH_WAIT_MS, interval: 20 },
			);
			fs.writeFileSync(path.join(ws.run, "go"), "1");
			await exited(host);

			expect({
				held: held.rowListed,
				afterGroupEnd: JSON.parse(
					fs.readFileSync(path.join(ws.run, "done"), "utf8"),
				).rowListed,
			}).toEqual({ held: true, afterGroupEnd: false });
		}, 60_000);

		// Recurrence (#6308 F5): the quit removal was queued before the child-row
		// work, so an owned command still running at quit whose leader exited
		// during the join left a held group after the row was deleted; the next
		// session's reaper had no record to read.
		it("[F5] a live owned command that exits during a pending quit join keeps the recovery row the next start reaps", async () => {
			const ws = workspace();
			const host = startHost(ws, "quit-live");
			const info = (await ready(ws)) as {
				leaderPid: number;
				memberPid: number;
			};
			members.push(info.memberPid, await readPid(ws, "helper.pid"));
			await waitFor(
				() => fs.existsSync(path.join(ws.run, "quitting")),
				Boolean,
				{ timeoutMs: 15_000 },
			);
			fs.writeFileSync(path.join(ws.run, "exit-leader"), "1");
			await waitFor(() => isGone(info.leaderPid), Boolean, {
				timeoutMs: 15_000,
			});
			fs.writeFileSync(path.join(ws.run, "lock-release"), "1");
			await exited(host);

			type Row = { pid: number; children: Array<{ pid: number }> };
			const result = JSON.parse(
				fs.readFileSync(path.join(ws.run, "result.json"), "utf8"),
			) as { holdsChildren: boolean; rows: Row[] };
			const exitCapture = JSON.parse(
				fs.readFileSync(path.join(ws.run, "exit-capture.json"), "utf8"),
			) as { holdsChildren: boolean; rows: Row[] };
			const keepsLeaderRow = (rows: Row[]) =>
				rows.some(
					(entry) =>
						entry.pid === host.pid &&
						entry.children.some((child) => child.pid === info.leaderPid),
				);

			expect({
				hostExit: host.exitCode,
				rowsAtSettleKeepLeader: keepsLeaderRow(result.rows),
				holdsAtSettle: result.holdsChildren,
				rowsAfterExitKeepLeader: keepsLeaderRow(exitCapture.rows),
				entryKeptAfterExit: exitCapture.rows.some(
					(entry) => entry.pid === host.pid,
				),
			}).toEqual({
				hostExit: 0,
				rowsAtSettleKeepLeader: true,
				holdsAtSettle: true,
				rowsAfterExitKeepLeader: true,
				entryKeptAfterExit: true,
			});

			const sweep = startHost(ws, "sweep");
			await exited(sweep);
			expect({
				sweepExit: sweep.exitCode,
				memberSurvives: await survives(info.memberPid, DEATH_WAIT_MS),
				sweepEntryLeft: entryPids(ws).includes(host.pid as number),
			}).toEqual({
				sweepExit: 0,
				memberSurvives: false,
				sweepEntryLeft: false,
			});
		}, 90_000);
	},
);

describe.skipIf(process.platform !== "linux")(
	"a launch the service retired mid-spawn ends its whole group (#5985 L1)",
	() => {
		afterEach(() => {
			launchHook.afterLaunch = undefined;
			launchHook.onLaunched = undefined;
		});

		// Recurrence: `staleLaunch` sent one SIGTERM to the leader of a process
		// returned after a reset, so a member of its group that ignores SIGTERM
		// ran on for the rest of the session.
		it("a launch returned after a reset leaves no group member alive", async () => {
			const { resolveAndLaunch, resetLspLaunchAvailabilityGeneration } =
				await import("../../clients/lsp/server-launch.js");
			const ws = workspace();
			const pidFile = path.join(ws.run, "member.pid");
			// The member writes its pid only once SIGTERM is ignored, so no
			// signal can reach it before it is hardy.
			launchHook.afterLaunch = async () => {
				members.push(await readPid(ws, "member.pid"));
				resetLspLaunchAvailabilityGeneration();
			};

			const launched = await resolveAndLaunch(
				{
					candidates: ["/bin/sh"],
					args: [
						"-c",
						`(trap '' TERM; exec /bin/sh -c 'echo $$ > "$0"; exec sleep 60' "$1") & wait`,
						"sh",
						pidFile,
					],
					cwd: ws.project,
				},
				false,
			);

			expect({
				launched,
				memberSurvives: await survives(members[0], DEATH_WAIT_MS),
			}).toEqual({ launched: undefined, memberSurvives: false });
		}, 60_000);
	},
);

// Plain declarations with an in-body skip, not `describe.skipIf`: the body
// lint reads a record back only from a declaration it can prove runs, and
// these cases read `kill-foreign-pid-refused` and
// `lsp-stale-launch-kill-failed` back (#4597).
describe("a group signal past a dead leader is refused or recorded (#5985)", () => {
	afterEach(() => {
		launchHook.afterLaunch = undefined;
		launchHook.onLaunched = undefined;
	});

	// Recurrence (#5985 F1, runner escalation): the timeout's SIGKILL a
	// second after the SIGTERM trusted the group number once its leader
	// was gone, so it reached a group no member of which is this host's.
	it("the timeout's group SIGKILL spares a leaderless group carrying no tag of this host", async (ctx) => {
		// /proc and real process groups are the evidence; Linux only.
		if (process.platform !== "linux") return ctx.skip("reads /proc");
		const ws = workspace();
		resetDegradationLedger();
		const result = await safeSpawnAsync(
			"/bin/sh",
			[
				"-c",
				`(trap '' TERM; exec env -u PI_LENS_OWNER sleep 60) </dev/null >/dev/null 2>&1 & echo $! > "$1/member.pid"; exec sleep 60`,
				"sh",
				ws.run,
			],
			{ timeout: 300, resourceLabel: "owned-group-5985", cooldown: false },
		);
		const member = await readPid(ws, "member.pid");
		members.push(member);

		expect({
			timedOut: result.status !== 0,
			memberSurvives: await survives(member, 3_000),
			refused: getDegradationSummary()
				.filter((row) => row.kind.startsWith("kill-foreign"))
				.flatMap((row) => row.latestReasons.map((r) => [row.kind, r.subject])),
		}).toEqual({
			timedOut: true,
			memberSurvives: true,
			refused: [["kill-foreign-pid-refused", "safe-spawn-escalation"]],
		});
	}, 60_000);

	// Recurrence (#5985 F4): the stale launch's ladder is loaded on use, and
	// a failed load left the leader running with no record, as an
	// unhandled rejection.
	it("a stale launch whose ladder cannot load still ends its leader and records it", async (ctx) => {
		// /proc and real process groups are the evidence; Linux only.
		if (process.platform !== "linux") return ctx.skip("reads /proc");
		vi.doMock("../../clients/lsp/client.js", () => {
			throw new Error("client.js load failure");
		});
		vi.resetModules();
		const { resolveAndLaunch, resetLspLaunchAvailabilityGeneration } =
			await import("../../clients/lsp/server-launch.js");
		const ledger = await import("../../clients/degradation-ledger.js");
		const ws = workspace();
		let leader: ChildProcess | undefined;
		launchHook.afterLaunch = async () => {
			resetLspLaunchAvailabilityGeneration();
		};
		launchHook.onLaunched = (handle) => {
			leader = handle.process;
		};

		await resolveAndLaunch(
			{
				candidates: ["/bin/sh"],
				args: ["-c", "trap '' TERM; exec sleep 60"],
				cwd: ws.project,
			},
			false,
		);
		const stale = leader as ChildProcess;
		await exited(stale);

		expect({
			signal: stale.signalCode,
			records: ledger
				.getDegradationSummary()
				.filter((row) => row.kind.startsWith("lsp-stale-launch"))
				.map((row) => [row.kind, row.count]),
		}).toEqual({
			signal: "SIGKILL",
			records: [["lsp-stale-launch-kill-failed", 1]],
		});
	}, 60_000);

	// Recurrence (#5985 r2, PRRT_kwDORt8rec7CRuIi): the group walk let a
	// failed readdirSync('/proc') (EMFILE under descriptor exhaustion) throw
	// out of the runner's exit listener, so the run never settled and the
	// host died of an uncaught exception.
	it("a runner whose group walk fails settles, holds its group unsignalled and records it once", async (ctx) => {
		// /proc and real process groups are the evidence; Linux only.
		if (process.platform !== "linux") return ctx.skip("reads /proc");
		const ws = workspace();
		const host = startHost(ws, "walk-fails-leader");
		const member = await readPid(ws, "member.pid");
		members.push(member);
		const result = await ready(ws);
		await exited(host);

		expect({
			result,
			hostExit: host.exitCode,
			memberSurvives: await survives(member, 3_000),
			entryKept: entryPids(ws).includes(host.pid as number),
		}).toEqual({
			result: {
				host: host.pid,
				status: 0,
				records: {
					"held-group-outlived-leader": 1,
					"process-group-walk-failed": 1,
				},
			},
			hostExit: 0,
			memberSurvives: true,
			entryKept: true,
		});
	}, 60_000);

	// Recurrence (#5985 r2, PRRT_kwDORt8rec7CRuIi): the same throw escaped the
	// exit and signal handlers through endHeldChildren, so the held groups
	// after it went unsignalled and the SIGTERM handler never re-raised the
	// signal.
	for (const [mode, how] of [
		["walk-fails-exit", { code: 0, signal: null }],
		["walk-fails-sigterm", { code: null, signal: "SIGTERM" }],
	] as const) {
		it(`a host whose group walk fails at ${mode.slice(11)} still ends its other groups and keeps its entry`, async (ctx) => {
			// /proc and real process groups are the evidence; Linux only.
			if (process.platform !== "linux") return ctx.skip("reads /proc");
			const ws = workspace();
			const host = startHost(ws, mode);
			const member = await readPid(ws, "member.pid");
			members.push(member);
			const server = await readPid(ws, "server.pid");
			members.push(server);
			await exited(host);

			expect({
				end: { code: host.exitCode, signal: host.signalCode },
				memberSurvives: await survives(member, 3_000),
				serverSurvives: await survives(server, DEATH_WAIT_MS),
				entryKept: entryPids(ws).includes(host.pid as number),
			}).toEqual({
				end: how,
				memberSurvives: true,
				serverSurvives: false,
				entryKept: true,
			});
		}, 60_000);
	}
});

describe.skipIf(process.platform !== "linux")(
	"a live group evicted at the held-pid cap still holds the host's exit ledger (#5699)",
	() => {
		// Recurrence (#5699 r4, PRRT_kwDORt8rec7CUGUE, greptile P1): `holds`
		// read only the held map. A live group evicted at the cap is kept in
		// `evictedGroups()` alone, so once the newer groups ended and were
		// swept, the host's `processExiting` deregister dropped its registry
		// entry before the exit kill ran, and the evicted group outlived the
		// host with nothing left to reap it.
		it("holds the host and keeps its registry entry until the exit kill runs", async () => {
			const ws = workspace();
			vi.stubEnv("PI_LENS_HOME", path.join(ws.home, ".pi-lens"));
			resetDegradationLedger();
			// A detached `sleep` leads its own group and ends with its leader.
			// The held-pid cap (`HELD_OWN_PID_SWEEP_AT`, 256 in safe-spawn.ts)
			// is not exported, so the case fills past it and reads the eviction
			// back below.
			const group = () =>
				spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
			const evicted = group();
			const newer: ChildProcess[] = [];
			try {
				expect(holdOwnChildPid(evicted, "held-cap-6038")).toBe(true);
				for (let i = 0; i < 256; i++) {
					const child = group();
					newer.push(child);
					expect(holdOwnChildPid(child, "held-cap-6038")).toBe(true);
				}
				// Precondition: the oldest live group was evicted, not dropped.
				expect(
					getDegradationSummary().find(
						(row) => row.kind === "held-own-pid-evicted",
					)?.count,
				).toBe(1);

				// The newer groups end; each owner's row release then sweeps it.
				for (const child of newer) child.kill("SIGKILL");
				await Promise.all(newer.map(exited));
				for (const child of newer)
					releaseWhenGroupGone(child.pid as number, () => {});

				await registerInstance(ws.project);
				expect(entryPids(ws)).toContain(process.pid);
				// The evicted group still runs, so the host still holds it.
				expect(holdsChildren()).toBe(true);
				deregisterInstance({ processExiting: true });
				expect(entryPids(ws)).toContain(process.pid);
				// The exit kill runs after the deregister. It cannot confirm the
				// evicted group's end, so its verdict is unclean.
				expect(endHeldChildren()).toBe(false);
				expect(isGone(evicted.pid as number)).toBe(false);
			} finally {
				for (const child of [evicted, ...newer])
					if (child.exitCode === null && child.signalCode === null)
						child.kill("SIGKILL");
				await Promise.all([evicted, ...newer].map(exited));
			}
		}, 60_000);
	},
);
