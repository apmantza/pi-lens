/**
 * #2042 — the suite's own SIGKILL.
 *
 * `tests/clients/lsp/launch.test.ts` mocked `node:child_process` with a fake
 * child whose pid was the literal `2468`. The PRODUCTION path
 * (`launchLSP` -> `package-manager.isAvailable` -> `probeToolAsync` ->
 * `safeSpawnAsync("which")`) registered that invented pid in the real
 * `lifetimeState.pids`; the fake never emitted `close`, so `finalize()` never
 * removed it, and at fork teardown `installLifetimeCleanup()`'s `exit`
 * handler ran `process.kill(-2468, "SIGKILL")` then
 * `process.kill(2468, "SIGKILL")`. On ~10 % of GitHub runners pid 2468 was
 * one of the job's own long-lived processes: `Killed npm test`, exit 137, no
 * failing assertion, no kernel record — five weeks of "infra kill" reruns.
 *
 * Every case below drives the REAL seam (`safeSpawnAsync`, `killProcessTree`)
 * with a child_process double, never a hand-fed pid list, and the foreign pid
 * is `process.ppid`: a process that provably exists and provably is not our
 * child, so the assertions are deterministic on any Linux host rather than
 * depending on whether an invented number happens to be live.
 *
 * `process.kill` is mocked in every case that could reach it, so a regression
 * here can never deliver a real signal to the runner.
 */
// flake-shape: ungoverned-wait-for — where /proc is absent the owned-child row's start read is a process-table query on the child_process double, and its settle exposes no awaitable; the wait ends on the degradation row the case asserts, bounded by vi.waitFor's timeout (#5745 r4)
// flake-shape: real-process-spawn — the kill-ownership cases need a real live child of this process: the ownership guard reads its /proc ppid, which no double carries; the mock beside it on the same module would otherwise hide that spawn (#5064)
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	_resetProcessSingletonsForTests,
	_seedProcessSingletonCellForTests,
	getProcessSingleton,
	getProcessSingletonResets,
} from "../../clients/process-singletons.js";
import { _settleRegistryMutationsForTests } from "../../clients/instance-registry-tail.js";
import { isOwnLiveChild } from "../../clients/safe-spawn.js";
import { removeTempDirSync } from "./test-utils.js";

/** The registry `clients/safe-spawn.ts` shares across module instances. */
function lifetimeState(): { pids: Set<number>; installed: boolean } {
	return getProcessSingleton("safe-spawn-lifetime", 1, () => ({
		pids: new Set<number>(),
		installed: false,
	}));
}

function lifetimePids(): Set<number> {
	return lifetimeState().pids;
}

/** A real live child of this process (the ownership guard reads its /proc ppid). */
async function spawnOwnedFixtureChild() {
	const { spawn: realSpawn } =
		await vi.importActual<typeof import("node:child_process")>(
			"node:child_process",
		);
	return realSpawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
		stdio: "ignore",
	});
}

class FakeStream extends EventEmitter {
	write() {
		return true;
	}
	end() {}
	setEncoding() {}
}

/** A child_process double that never terminates — exactly the #2042 fake. */
class FakeChild extends EventEmitter {
	stdin = new FakeStream();
	stdout = new FakeStream();
	stderr = new FakeStream();
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	killed = false;
	kill = vi.fn(() => {
		this.killed = true;
		return true;
	});
	unref() {}
	constructor(public pid: number) {
		super();
	}
}

describe("lifetime signal cleanup (#3239)", () => {
	it("cleans tracked children without re-raising unsupported Windows SIGHUP", async () => {
		// Regression for #3239: Windows emits SIGHUP when its console closes, but
		// libuv cannot self-send SIGHUP and throws ENOSYS. Drive the real
		// safeSpawnAsync admission and installLifetimeCleanup listener so cleanup
		// remains independently observable from the guarded self-signal.
		const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const signalNames = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
		const listenersBefore = new Map(
			signalNames.map((signal) => [signal, process.listeners(signal)]),
		);
		const state = lifetimeState();
		state.pids.clear();
		state.installed = false;
		vi.resetModules();
		const ownedChild = await spawnOwnedFixtureChild();
		const ownedPid = ownedChild.pid;
		if (ownedPid === undefined)
			throw new Error("fixture child did not get a pid");
		const child = new FakeChild(ownedPid);
		const taskkill = vi.fn();
		const selfKill = vi.spyOn(process, "kill").mockImplementation(((
			pid: number,
			signal?: NodeJS.Signals | 0,
		) => {
			if (
				process.platform === "win32" &&
				pid === process.pid &&
				signal === "SIGHUP"
			) {
				throw Object.assign(new Error("kill ENOSYS"), { code: "ENOSYS" });
			}
			return true;
		}) as typeof process.kill);
		Object.defineProperty(process, "platform", {
			value: "win32",
			configurable: true,
		});
		vi.doMock("node:child_process", () => ({
			spawn: vi.fn(() => child),
			spawnSync: taskkill,
			execSync: vi.fn(() => ""),
			execFileSync: vi.fn(() => ""),
		}));
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>();
			return {
				...actual,
				default: actual,
				statSync: (file: unknown, ...rest: unknown[]) => {
					if (file === "C:\\fixture\\node.exe") return { isFile: () => true };
					return (actual.statSync as (...args: unknown[]) => unknown)(
						file,
						...rest,
					);
				},
			};
		});
		try {
			const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");
			// #4530: this host's path judgment reads the Windows-shaped PATH below as a
			// relative directory under the session cwd, so the session's trust is
			// adopted; the Windows trust cells run on the Windows lane.
			const { setProjectTrustState } =
				await import("../../clients/project-trust.js");
			setProjectTrustState("trusted");
			const {
				getDegradationSummary: freshSummary,
				resetDegradationLedger: freshReset,
			} = await import("../../clients/degradation-ledger.js");
			freshReset();
			const pending = safeSpawnAsync("node.exe", [], {
				lifetimeCoupled: true,
				timeout: 50_000,
				env: { PATH: "C:\\fixture", PATHEXT: ".EXE" },
			});

			expect([...lifetimePids()]).toContain(ownedPid);
			const cleanupListeners = new Map(
				signalNames.map((signal) => [
					signal,
					process
						.listeners(signal)
						.find(
							(listener) => !listenersBefore.get(signal)?.includes(listener),
						) as (() => void) | undefined,
				]),
			);
			for (const [platform, signal] of [
				["win32", "SIGINT"],
				["win32", "SIGTERM"],
				["linux", "SIGINT"],
				["linux", "SIGTERM"],
				["linux", "SIGHUP"],
			] as const) {
				Object.defineProperty(process, "platform", {
					value: platform,
					configurable: true,
				});
				selfKill.mockClear();
				taskkill.mockClear();
				cleanupListeners.get(signal)?.();
				expect(selfKill).toHaveBeenLastCalledWith(process.pid, signal);
				if (platform === "win32") {
					expect(taskkill).toHaveBeenCalledTimes(1);
				} else {
					expect(selfKill).toHaveBeenNthCalledWith(2, process.pid, signal);
				}
			}
			Object.defineProperty(process, "platform", {
				value: "win32",
				configurable: true,
			});
			selfKill.mockClear();
			taskkill.mockClear();
			expect(() => process.emit("SIGHUP")).not.toThrow();
			expect(taskkill).toHaveBeenCalledWith(
				`${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`,
				["/F", "/T", "/PID", String(ownedPid)],
				{ shell: false, windowsHide: true, stdio: "ignore" },
			);
			expect(selfKill).not.toHaveBeenCalledWith(process.pid, "SIGHUP");
			const record = freshSummary().find(
				(entry) => entry.kind === "safe-spawn-signal-reraise-unsupported",
			);
			expect(record?.count).toBe(1);
			expect(record?.latestReasons[0]?.subject).toContain("SIGHUP");
			expect(record?.latestReasons[0]?.reason).toContain("win32");
			cleanupListeners.get("SIGHUP")?.();
			expect(
				freshSummary().find(
					(entry) => entry.kind === "safe-spawn-signal-reraise-unsupported",
				)?.count,
			).toBe(1);

			// #3383: the re-raise the OS REFUSES, as opposed to the Windows SIGHUP
			// case declined in advance above. `process.kill` throwing here used to
			// be an uncaughtException raised inside a `process.once(signal)`
			// handler, during shutdown, where nothing can catch it; the same ledger
			// kind now carries `reason: "refused"`.
			Object.defineProperty(process, "platform", {
				value: "linux",
				configurable: true,
			});
			freshReset();
			selfKill.mockClear();
			selfKill.mockImplementation(((pid: number) => {
				if (pid === process.pid)
					throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
				return true;
			}) as typeof process.kill);
			expect(() => cleanupListeners.get("SIGTERM")?.()).not.toThrow();
			expect(selfKill).toHaveBeenCalledWith(process.pid, "SIGTERM");
			const refused = freshSummary().find(
				(entry) => entry.kind === "safe-spawn-signal-reraise-unsupported",
			);
			expect(refused?.count).toBe(1);
			expect(refused?.latestReasons[0]?.subject).toBe("linux:SIGTERM");
			expect(refused?.latestReasons[0]?.reason).toContain("refused (EPERM)");

			child.emit("close", 0, null);
			await pending;
		} finally {
			for (const signal of signalNames) {
				for (const listener of process.listeners(signal)) {
					if (!listenersBefore.get(signal)?.includes(listener))
						process.off(signal, listener);
				}
			}
			state?.pids.clear();
			if (state) state.installed = false;
			vi.doUnmock("node:child_process");
			vi.doUnmock("node:fs");
			vi.restoreAllMocks();
			try {
				ownedChild.kill("SIGKILL");
			} catch {
				// The fixture may already have exited.
			}
			vi.resetModules();
			if (realPlatform)
				Object.defineProperty(process, "platform", realPlatform);
		}
	});
});

describe("kill-by-pid ownership (#2042)", () => {
	let exitListenersBefore: ReadonlyArray<unknown> = [];

	beforeEach(() => {
		resetDegradationLedger();
		exitListenersBefore = process.listeners("exit");
	});

	afterEach(() => {
		// Remove anything production installed during the case, so a leaked
		// exit handler cannot fire against a later file's state.
		for (const listener of process.listeners("exit")) {
			if (!exitListenersBefore.includes(listener))
				process.off("exit", listener as () => void);
		}
		vi.restoreAllMocks();
		vi.doUnmock("node:child_process");
		// node:fs is mocked by the /proc-unreadable case; a leaked fs mock makes
		// every later ownership read fail, which is silently INDISTINGUISHABLE
		// from the fix working (defect shape 7).
		vi.doUnmock("node:fs");
		vi.resetModules();
	});

	/**
	 * Shape 25 (#2146): the lifetime registry lives in a process singleton, so a
	 * second module evaluation shares the first one's pids and exit listeners and
	 * a cell an older build shaped differently is discarded with one record,
	 * where the hand-rolled `Symbol.for` slot it replaced threw `reading 'add'`
	 * on the first lifetime-coupled spawn. The child is real (the ownership guard
	 * reads its /proc ppid); the `child_process` double carries only its handle.
	 */
	describe("the lifetime registry is a process singleton (shape 25)", () => {
		async function spawnCoupled(
			ownedPid: number,
		): Promise<() => Promise<void>> {
			const child = new FakeChild(ownedPid);
			let spawned!: () => void;
			const hasSpawned = new Promise<void>((resolve) => {
				spawned = resolve;
			});
			vi.doMock("node:child_process", () => ({
				spawn: vi.fn(() => {
					queueMicrotask(spawned);
					return child;
				}),
				spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
				execSync: vi.fn(() => ""),
				execFileSync: vi.fn(() => ""),
			}));
			vi.resetModules();
			const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");
			const pending = safeSpawnAsync("which", ["node"], {
				lifetimeCoupled: true,
				timeout: 50_000,
			});
			await hasSpawned;
			return async () => {
				child.emit("close", 0, null);
				await pending;
			};
		}

		async function withOwnedChild(
			run: (ownedPid: number) => Promise<void>,
		): Promise<void> {
			const owned = await spawnOwnedFixtureChild();
			if (owned.pid === undefined)
				throw new Error("fixture child did not get a pid");
			try {
				await run(owned.pid);
			} finally {
				owned.kill("SIGKILL");
				lifetimeState().pids.clear();
				// The owned child's registry row (#5703) is written and removed on
				// the shared mutation tail. Join it before the reset drops the
				// tail, or a fresh tail's write meets the old one's lock in a later
				// case and probes the holder with `process.kill(pid, 0)` while that
				// case's spy is watching (#5745 r4, F4).
				await _settleRegistryMutationsForTests();
				_resetProcessSingletonsForTests();
			}
		}

		it("a second module evaluation shares the pids and the one exit listener", async () => {
			await withOwnedChild(async (ownedPid) => {
				const settleFirst = await spawnCoupled(ownedPid);
				expect([...lifetimePids()]).toContain(ownedPid);
				const listenersAfterFirst = process.listeners("exit").length;
				const settleSecond = await spawnCoupled(ownedPid);
				expect(process.listeners("exit")).toHaveLength(listenersAfterFirst);
				expect(lifetimeState().installed).toBe(true);
				await settleSecond();
				await settleFirst();
			});
		});

		it("discards a cell of an older version and registers the pid in a fresh one", async () => {
			await withOwnedChild(async (ownedPid) => {
				_seedProcessSingletonCellForTests("safe-spawn-lifetime", {
					schema: "pi-lens.process-singletons",
					version: 0,
					value: { shapedByAnOlderBuild: true },
				});
				const settle = await spawnCoupled(ownedPid);
				expect([...lifetimePids()]).toContain(ownedPid);
				expect(
					getProcessSingletonResets().filter(
						(entry) => entry.family === "safe-spawn-lifetime",
					),
				).toHaveLength(1);
				await settle();
			});
		});

		// Recurrence (#5985 B4, verify V2): the held-children cell gained
		// `releaseWhenGroupGone` without a version bump, so a graph adopting an
		// older build's cell called a three-method ledger and threw a TypeError
		// on the next row release.
		it("discards an older build's held-children cell instead of calling its ledger", async () => {
			const held = await import("../../clients/held-children.js");
			const cells = (globalThis as Record<symbol, unknown>)[
				Symbol.for("pi-lens.process-singletons.v1")
			] as Map<string, { schema: string; version: number; value: unknown }>;
			const current = cells.get("held-children.ledger");
			const older = {
				holds: vi.fn(() => true),
				end: vi.fn(() => true),
				settleOwnedRows: vi.fn(async () => undefined),
			};
			_seedProcessSingletonCellForTests("held-children.ledger", {
				schema: "pi-lens.process-singletons",
				version: 1,
				value: { ledger: older, owned: undefined },
			});
			const released: string[] = [];
			try {
				held.releaseWhenGroupGone(2_147_483_000, () => released.push("row"));
				expect({
					released,
					olderCalled:
						older.holds.mock.calls.length +
						older.end.mock.calls.length +
						older.settleOwnedRows.mock.calls.length,
				}).toEqual({ released: ["row"], olderCalled: 0 });
			} finally {
				if (current)
					_seedProcessSingletonCellForTests("held-children.ledger", current);
			}
		});
	});

	it("refuses a malformed pid at every site", () => {
		expect(isOwnLiveChild(0, "test")).toBe(false);
		expect(isOwnLiveChild(-1, "test")).toBe(false);
		expect(isOwnLiveChild(undefined, "test")).toBe(false);
		expect(isOwnLiveChild(Number.NaN, "test")).toBe(false);
	});

	/**
	 * The handle arm is the ONLY ownership evidence a platform without `/proc`
	 * has — `lsp/launch.ts#killWindowsTree`'s recycled-pid protection (a
	 * `taskkill /F /T` on a dead pid destroys whatever process inherited the
	 * number, and once took out a vitest worker fork) now lives in this
	 * predicate. `/proc` availability is probed once at MODULE LOAD (#3091 F4),
	 * so this drives a fresh import with the platform already stubbed rather
	 * than a Windows-only lane — AGENTS.md shape 30, and the platform rule's
	 * preferred cross-platform variant: the divergence is a `/proc` artifact,
	 * not real Windows behaviour, so the ubuntu lane runs it.
	 */
	it("on a platform without /proc, only the handle can refuse a pid", async () => {
		const real = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", {
			value: "win32",
			configurable: true,
		});
		try {
			vi.resetModules();
			const { isOwnLiveChild: fresh } =
				await import("../../clients/safe-spawn.js");
			const { getDegradationSummary: freshSummary } =
				await import("../../clients/degradation-ledger.js");
			// Best-effort stays best-effort where ownership is unverifiable...
			expect(fresh(process.ppid, "test")).toBe(true);
			// ...and it is NOT a degradation here: a platform that never had
			// /proc is the expected case, so the fallback row must stay silent
			// rather than fire on every Windows and macOS spawn. That row exists
			// for a LINUX host whose /proc cannot answer (#3091 F4).
			expect(
				freshSummary().some(
					(entry) => entry.kind === "kill-ownership-unverifiable",
				),
			).toBe(false);
			// ...but a handle that already reported exit is proof it is dead, and
			// it overrides everything, including the memo.
			expect(fresh(process.ppid, "test", { exitCode: 0 })).toBe(false);
			expect(fresh(process.ppid, "test", { signalCode: "SIGTERM" })).toBe(
				false,
			);
		} finally {
			if (real) Object.defineProperty(process, "platform", real);
		}
	});

	// #5745 r3 F1: a rejected ledger write once escaped as an unhandled
	// rejection and killed the host. Both rejections now land in one
	// degradation row per session, and the spawn still settles.
	it("a rejecting owned-child ledger records one degradation and the spawn settles", async () => {
		const owned = await spawnOwnedFixtureChild();
		if (owned.pid === undefined)
			throw new Error("fixture child did not get a pid");
		const child = new FakeChild(owned.pid);
		vi.doMock("node:child_process", () => ({
			spawn: vi.fn(() => child),
			spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
			execSync: vi.fn(() => ""),
			execFileSync: vi.fn(() => ""),
		}));
		const held = await import("../../clients/held-children.js");
		const registry = await import("../../clients/instance-registry.js");
		const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");
		const { getDegradationSummary: freshSummary } =
			await import("../../clients/degradation-ledger.js");
		held.provideOwnedChildLedger({
			write: async () => {
				throw new Error("REGISTRY_WRITE_FAILED");
			},
			remove: async () => {
				throw new Error("REGISTRY_REMOVE_FAILED");
			},
		});
		try {
			const pending = safeSpawnAsync(process.execPath, ["-e", "0"], {
				timeout: 50_000,
			});
			await new Promise<void>((resolve) => setImmediate(resolve));
			child.emit("close", 0, null);
			await pending;
			// Where `/proc` is absent the start read is a process-table query on
			// the same double, which the close above also settles.
			const group = await vi.waitFor(() => {
				const found = freshSummary().find((entry) =>
					entry.latestReasons.some(
						(reason) => reason.subject === "owned-child-registry",
					),
				);
				if (!found) throw new Error("no owned-child registry record yet");
				return found;
			});
			expect(group?.kind).toBe("safe-spawn-owned-child-registry-failed");
			expect(group?.count).toBe(1);
			expect(group?.latestReasons.map((entry) => entry.reason)).toEqual([
				"record failed: Error: REGISTRY_WRITE_FAILED",
			]);
		} finally {
			held.provideOwnedChildLedger({
				write: registry.recordLspChild,
				remove: registry.removeLspChild,
			});
			owned.kill("SIGKILL");
			lifetimeState().pids.clear();
		}
	});

	// #5745 r6 (CodeRabbit): `close` queued the row's removal while the row's
	// record was still pending behind the start read (a `ps` query on macOS).
	// The removal found nothing, the record then wrote the finished child's
	// row, and the spent removal never ran again. Probed on the old head with
	// the start read held until after `close`: the row stayed in instances.json.
	it("removes an owned child's row only after its record settles", async () => {
		const owned = await spawnOwnedFixtureChild();
		if (owned.pid === undefined)
			throw new Error("fixture child did not get a pid");
		const child = new FakeChild(owned.pid);
		vi.resetModules();
		vi.doMock("node:child_process", () => ({
			spawn: vi.fn(() => child),
			spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
			execSync: vi.fn(() => ""),
			execFileSync: vi.fn(() => ""),
		}));
		const held = await import("../../clients/held-children.js");
		const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");
		const events: string[] = [];
		let releaseWrite: () => void = () => {};
		let writeCalled: () => void = () => {};
		const writeStarted = new Promise<void>((resolve) => {
			writeCalled = resolve;
		});
		held.provideOwnedChildLedger({
			write: (entry) => {
				events.push(`write ${entry.pid}`);
				writeCalled();
				return new Promise<void>((resolve) => {
					releaseWrite = () => {
						events.push(`write landed ${entry.pid}`);
						resolve();
					};
				});
			},
			remove: async (pid) => {
				events.push(`remove ${pid}`);
			},
		});
		try {
			const pending = safeSpawnAsync(process.execPath, ["-e", "0"], {
				timeout: 50_000,
			});
			await writeStarted;
			child.emit("close", 0, null);
			await pending;
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(events).toEqual([`write ${owned.pid}`]);

			releaseWrite();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(events).toEqual([
				`write ${owned.pid}`,
				`write landed ${owned.pid}`,
				`remove ${owned.pid}`,
			]);
		} finally {
			releaseWrite();
			// The ledger cell is a process singleton: a fresh registry module
			// provides the production ledger again.
			vi.resetModules();
			await import("../../clients/instance-registry.js");
			owned.kill("SIGKILL");
			lifetimeState().pids.clear();
		}
	});

	// #5745 r7 (CI shard 5, pi-session-teardown): a row write still waiting on
	// its child's start read was in no drain. It landed after the session's
	// teardown removed the fixture root, and its registration-missing ledger
	// row re-created the root. The harness's drain pass must wait for it.
	it("the background-write drain waits for an owned child's ledger work", async () => {
		const owned = await spawnOwnedFixtureChild();
		if (owned.pid === undefined)
			throw new Error("fixture child did not get a pid");
		const child = new FakeChild(owned.pid);
		vi.resetModules();
		vi.doMock("node:child_process", () => ({
			spawn: vi.fn(() => child),
			spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
			execSync: vi.fn(() => ""),
			execFileSync: vi.fn(() => ""),
		}));
		const held = await import("../../clients/held-children.js");
		const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");
		const { drainRegisteredBackgroundWritesForTests } =
			await import("../support/background-write-drains.js");
		const events: string[] = [];
		let releaseWrite: () => void = () => {};
		let releaseRemove: () => void = () => {};
		let writeCalled: () => void = () => {};
		const writeStarted = new Promise<void>((resolve) => {
			writeCalled = resolve;
		});
		held.provideOwnedChildLedger({
			write: () => {
				events.push("write");
				writeCalled();
				return new Promise<void>((resolve) => {
					releaseWrite = () => {
						events.push("write landed");
						resolve();
					};
				});
			},
			remove: () => {
				events.push("remove");
				return new Promise<void>((resolve) => {
					releaseRemove = () => {
						events.push("remove landed");
						resolve();
					};
				});
			},
		});
		try {
			const pending = safeSpawnAsync(process.execPath, ["-e", "0"], {
				timeout: 50_000,
			});
			await writeStarted;
			child.emit("close", 0, null);
			await pending;

			let drained = false;
			const drain = drainRegisteredBackgroundWritesForTests().then(() => {
				drained = true;
			});
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(drained).toBe(false);

			// The write landed; the removal chained after it is still in flight.
			releaseWrite();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(events).toEqual(["write", "write landed", "remove"]);
			expect(drained).toBe(false);

			releaseRemove();
			await drain;
			expect(events).toEqual([
				"write",
				"write landed",
				"remove",
				"remove landed",
			]);
		} finally {
			releaseWrite();
			releaseRemove();
			// The ledger cell is a process singleton: a fresh registry module
			// provides the production ledger again.
			vi.resetModules();
			await import("../../clients/instance-registry.js");
			owned.kill("SIGKILL");
			lifetimeState().pids.clear();
		}
	});

	// #5745 r10: the ledger drain is one call per pass of the runner. While it
	// waited on one child's row write, a second spawn added another; a drain
	// that returned after the first write (`while` read as `if`) left the second
	// to land after it, and a row write kept out of the tracked set was not
	// waited for at all. Linux: the start read is a /proc read of the real
	// fixture children, not a process-table query on the spawn double.
	it.skipIf(process.platform !== "linux")(
		"the ledger drain joins a row write added while it waits on another",
		async () => {
			const firstOwned = await spawnOwnedFixtureChild();
			const secondOwned = await spawnOwnedFixtureChild();
			if (firstOwned.pid === undefined || secondOwned.pid === undefined)
				throw new Error("fixture child did not get a pid");
			const children = [
				new FakeChild(firstOwned.pid),
				new FakeChild(secondOwned.pid),
			];
			const spawned = [...children];
			vi.resetModules();
			vi.doMock("node:child_process", () => ({
				spawn: vi.fn(() => children.shift()),
				spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
				execSync: vi.fn(() => ""),
				execFileSync: vi.fn(() => ""),
			}));
			const held = await import("../../clients/held-children.js");
			const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");
			const { registeredBackgroundWriteDrainsForTests } =
				await import("../../clients/background-write-drains.js");
			const writes = new Map<
				number,
				{ called: Promise<void>; markCalled: () => void; release: () => void }
			>();
			const writeFor = (pid: number) => {
				let entry = writes.get(pid);
				if (!entry) {
					let markCalled: () => void = () => {};
					const called = new Promise<void>((resolve) => {
						markCalled = resolve;
					});
					entry = { called, markCalled, release: () => {} };
					writes.set(pid, entry);
				}
				return entry;
			};
			held.provideOwnedChildLedger({
				write: (row) =>
					new Promise<void>((resolve) => {
						const entry = writeFor(row.pid);
						entry.release = resolve;
						entry.markCalled();
					}),
				remove: async () => {},
			});
			const pendingWrites: Promise<unknown>[] = [];
			try {
				pendingWrites.push(
					safeSpawnAsync(process.execPath, ["-e", "0"], { timeout: 50_000 }),
				);
				await writeFor(firstOwned.pid).called;
				// This copy's drain: the last one of that name registered.
				const ledger = registeredBackgroundWriteDrainsForTests()
					.filter(({ drain }) => drain.name === "settleOwnedChildLedger")
					.at(-1);
				if (!ledger) throw new Error("safe-spawn registers no ledger drain");
				let drained = false;
				const drain = ledger.drain().then(() => {
					drained = true;
				});
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(drained).toBe(false);

				pendingWrites.push(
					safeSpawnAsync(process.execPath, ["-e", "0"], { timeout: 50_000 }),
				);
				await writeFor(secondOwned.pid).called;
				writeFor(firstOwned.pid).release();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(drained).toBe(false);
				expect(ledger.pending()).toBe(true);

				writeFor(secondOwned.pid).release();
				await drain;
				expect(ledger.pending()).toBe(false);
			} finally {
				for (const entry of writes.values()) entry.release();
				for (const child of spawned) child.emit("close", 0, null);
				await Promise.all(pendingWrites);
				// The ledger cell is a process singleton: a fresh registry module
				// provides the production ledger again.
				vi.resetModules();
				await import("../../clients/instance-registry.js");
				firstOwned.kill("SIGKILL");
				secondOwned.kill("SIGKILL");
				lifetimeState().pids.clear();
			}
		},
	);

	// Everything below reads `/proc`, which only Linux has. The Windows and
	// macOS arms of the same predicate are covered above WITHOUT a lane, by the
	// fresh-import case that stubs the platform before module load.
	// lane: ubuntu Unit tests.
	describe.skipIf(process.platform !== "linux")(
		"on Linux, where /proc answers",
		() => {
			/**
			 * #3091 F4: `process.platform === "linux"` is not the same question as "can
			 * I read /proc". A Linux host with `/proc` unmounted made every per-pid read
			 * fail exactly the way a dead pid does, so nothing was ever registered and
			 * the host-exit tree kill silently stopped working.
			 */
			it("falls back to best-effort, with a record, when /proc is unreadable on Linux", async () => {
				vi.resetModules();
				vi.doMock("node:fs", async (importOriginal) => {
					const actual = await importOriginal<typeof import("node:fs")>();
					return {
						...actual,
						default: actual,
						readFileSync: (file: unknown, ...rest: unknown[]) => {
							if (typeof file === "string" && file.startsWith("/proc/"))
								throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
							return (actual.readFileSync as (...args: unknown[]) => unknown)(
								file,
								...rest,
							);
						},
					};
				});
				const { isOwnLiveChild: fresh } =
					await import("../../clients/safe-spawn.js");
				// The ledger must be the instance the FRESH safe-spawn writes to —
				// `vi.resetModules()` gives it a new one, and reading the statically
				// imported twin would report an empty ledger (defect shape 14).
				const { getDegradationSummary: freshSummary } =
					await import("../../clients/degradation-ledger.js");

				// Best-effort, exactly as on a platform that never had /proc — NOT a
				// silent refusal that disables every kill (defect shape 10).
				expect(fresh(process.ppid, "proc-unreadable-site")).toBe(true);
				fresh(process.ppid, "proc-unreadable-site");

				const group = freshSummary().find(
					(entry) => entry.kind === "kill-ownership-unverifiable",
				);
				expect(group?.latestReasons.map((entry) => entry.subject)).toEqual([
					"proc-unreadable-site",
				]);
				// Once per session, not once per call.
				expect(group?.count).toBe(1);
			});

			it("refuses a live pid belonging to another parent, and records it once per site", () => {
				expect(isOwnLiveChild(process.ppid, "test-site")).toBe(false);
				const group = getDegradationSummary().find(
					(entry) => entry.kind === "kill-foreign-pid-refused",
				);
				expect(group?.latestReasons.map((entry) => entry.subject)).toEqual([
					"test-site",
				]);
				expect(group?.latestReasons[0]?.reason).toContain(
					`pid ${process.ppid} has parent`,
				);
				// Bounded: the subject is the SITE, so a second refusal of a
				// different pid raises the count and never the entry list.
				isOwnLiveChild(process.ppid, "test-site");
				const after = getDegradationSummary().find(
					(entry) => entry.kind === "kill-foreign-pid-refused",
				);
				expect(after?.count).toBe(2);
				expect(after?.latestReasons).toHaveLength(1);
			});

			// #5745 r4: the owned-child row is what the next session's reaper kills
			// by. A fabricated pid that got one would hand the reaper a live
			// foreign process (here the vitest parent) with its real start bound.
			it("a fabricated child pid gets no owned-child row in instances.json", async () => {
				const foreignPid = process.ppid;
				const child = new FakeChild(foreignPid);
				vi.doMock("node:child_process", () => ({
					spawn: vi.fn(() => child),
					spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
					execSync: vi.fn(() => ""),
					execFileSync: vi.fn(() => ""),
				}));
				// This case writes the real registry: pin it to its own home.
				const home = fs.mkdtempSync(
					path.join(os.tmpdir(), "pi-lens-owned-child-row-"),
				);
				const previousHome = process.env.PI_LENS_HOME;
				process.env.PI_LENS_HOME = home;
				const registry = await import("../../clients/instance-registry.js");
				const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");
				try {
					await registry.registerInstance(process.cwd());
					const pending = safeSpawnAsync("which", ["node"], {
						timeout: 50_000,
					});
					// The row write is queued behind the spawn-time start read; one
					// macrotask drains it onto the registry tail, which the settle joins.
					await new Promise<void>((resolve) => setImmediate(resolve));
					await _settleRegistryMutationsForTests();
					const own = (await registry.readInstanceRegistry()).find(
						(entry) => entry.pid === process.pid,
					);
					expect(own).toBeDefined();
					expect(own?.lspChildren.map((row) => row.pid)).not.toContain(
						foreignPid,
					);
					child.emit("close", 0, null);
					await pending;
				} finally {
					registry.deregisterInstance();
					await _settleRegistryMutationsForTests();
					if (previousHome === undefined) delete process.env.PI_LENS_HOME;
					else process.env.PI_LENS_HOME = previousHome;
					removeTempDirSync(home);
				}
			});

			it("a fabricated child pid never enters the lifetime registry, so host exit never signals it", async () => {
				const foreignPid = process.ppid;
				const child = new FakeChild(foreignPid);
				// Resolved by the double the instant production spawns: registration
				// is the next synchronous statement, so one microtask later the
				// registry has seen everything this call will ever add to it. No
				// wall-clock wait.
				let spawned!: () => void;
				const hasSpawned = new Promise<void>((resolve) => {
					spawned = resolve;
				});
				vi.doMock("node:child_process", () => ({
					spawn: vi.fn(() => {
						queueMicrotask(spawned);
						return child;
					}),
					spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
					execSync: vi.fn(() => ""),
					execFileSync: vi.fn(() => ""),
				}));
				const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");

				const pending = safeSpawnAsync("which", ["node"], { timeout: 50_000 });
				await hasSpawned;

				expect([...lifetimePids()]).not.toContain(foreignPid);

				// Fire whatever exit handlers production installed during the call —
				// the seam that shipped `process.kill(-2468, "SIGKILL")`.
				const killSpy = vi
					.spyOn(process, "kill")
					.mockImplementation(() => true as never);
				for (const listener of process.listeners("exit")) {
					if (!exitListenersBefore.includes(listener))
						(listener as (code: number) => void)(0);
				}
				expect(killSpy).not.toHaveBeenCalled();

				child.emit("close", 0, null);
				await pending;
			});

			it("a timeout kill on a fabricated child pid signals the handle, never the process group", async () => {
				const foreignPid = process.ppid;
				const child = new FakeChild(foreignPid);
				// The double terminates the way a real child does — on whichever
				// kill production actually chooses — so the call settles without a
				// wall-clock wait, and the assertions below read which one it was.
				const settle = () => {
					queueMicrotask(() => child.emit("close", null, "SIGTERM"));
					return true as never;
				};
				child.kill.mockImplementation(settle);
				vi.doMock("node:child_process", () => ({
					spawn: vi.fn(() => child),
					spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
					execSync: vi.fn(() => ""),
					execFileSync: vi.fn(() => ""),
				}));
				const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");
				const killSpy = vi.spyOn(process, "kill").mockImplementation(settle);

				await safeSpawnAsync("which", ["node"], { timeout: 10 });

				expect(killSpy).not.toHaveBeenCalled();
				expect(child.kill).toHaveBeenCalledWith("SIGTERM");
			});

			it("killProcessTree's POSIX group kill refuses a pid the process does not own", async () => {
				const foreignPid = process.ppid;
				const proc = new FakeChild(foreignPid);
				const killSpy = vi
					.spyOn(process, "kill")
					.mockImplementation(() => true as never);
				const { killProcessTree } = await import("../../clients/lsp/client.js");

				await killProcessTree(proc as never, foreignPid, { fast: true });

				expect(killSpy).not.toHaveBeenCalled();
				// The handle-based fallback still runs: an unowned pid must not turn
				// shutdown into a no-op (defect shape 10, silencing as fixing).
				expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
			});
		},
	);
});
