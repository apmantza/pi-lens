/**
 * #5703 on macOS: the owner start is known only after a `ps` query answers, so
 * `safeSpawnAsync` started an early runner with no `PI_LENS_OWNER` and no
 * record of it. Each case here names that recurrence. The only double is the
 * process boundary (`node:child_process`): the start query is a held `ps`.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { makeFakeChild, type FakeChild } from "../support/fake-child.js";
import { setPlatform } from "../support/platform-stub.js";
import { waitFor } from "./interleaving-kit.js";
import { setupTestEnvironment } from "./test-utils.js";

interface Spawned {
	command: string;
	env: NodeJS.ProcessEnv;
	child: FakeChild;
}
const spawned = vi.hoisted(() => [] as unknown[]);
const proc = vi.hoisted(() => ({ unreadable: false, noPid: false }));
// Above the kernel's pid range: a signal to it, or to its group, finds nothing.
const FAKE_PID = vi.hoisted(() => 2_000_000_000);

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
		const target = String(args[0]);
		if (proc.unreadable && target === "/proc/sys/kernel/random/boot_id")
			throw new Error("EACCES");
		// Linux's /proc files, so the Linux branch runs on a Windows host too.
		if (target === "/proc/sys/kernel/random/boot_id")
			return "12345678-1234-1234-1234-123456789abc";
		if (/^\/proc\/\d+\/stat$/.test(target))
			return "1234 (node) S 1 1234 1234 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 462 0";
		if (target === "/proc/self/timens_offsets") {
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		}
		return actual.readFileSync(...args);
	}) as typeof actual.readFileSync;
	// The one Windows executable that exists on this Linux filesystem.
	const statSync = ((...args: Parameters<typeof actual.statSync>) =>
		args[0] === "C:\\owner\\tool.exe"
			? { isFile: () => true }
			: actual.statSync(...args)) as typeof actual.statSync;
	const fs = { ...actual, readFileSync, statSync };
	return { ...fs, default: fs };
});

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: (command: string, _args: string[], options: { env?: unknown }) => {
		const child = makeFakeChild() as FakeChild & {
			unref: () => void;
			pid?: number;
		};
		if (!proc.noPid && !command.endsWith("ps")) child.pid = FAKE_PID;
		child.unref = () => {};
		Object.assign(child.stdout, { unref: () => {} });
		spawned.push({ command, env: options.env, child });
		return child;
	},
	spawnSync: (command: string, _args: string[], options: { env?: unknown }) => {
		spawned.push({ command, env: options.env, child: undefined });
		return { pid: FAKE_PID, status: 0, stdout: "", stderr: "" };
	},
}));
vi.unmock("../../clients/process-snapshot.js");

const { safeSpawn, safeSpawnAsync } =
	await import("../../clients/safe-spawn.js");
const { __resetProcessSnapshotForTests, ownProcessStart } =
	await import("../../clients/process-snapshot.js");

const { withUnadmittedRootSpawns } =
	await import("../../clients/session-repository.js");

const { isInSpawnTimeoutCooldown, resetSpawnTimeoutCooldowns } =
	await import("../../clients/spawn-timeout-cooldown.js");

const KIND = "safe-spawn-owner-tag-unavailable";
const TAG = String(process.pid).concat(":2026-09-26T09:26:02.000Z");
const realPlatform = process.platform;

const all = () => spawned as Spawned[];
const queries = () => all().filter((s) => path.basename(s.command) === "ps");
const runners = () => all().filter((s) => s.command === process.execPath);
const records = () => getDegradationSummary().filter((g) => g.kind === KIND);
const run = (options?: Parameters<typeof safeSpawnAsync>[2]) =>
	safeSpawnAsync(process.execPath, ["-e", "0"], options);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function exit(entry: Spawned, code: number, stdout = ""): void {
	if (stdout) entry.child.stdout.emit("data", Buffer.from(stdout));
	entry.child.emit("exit", code, null);
	entry.child.emit("close", code, null);
}
const answer = (entry: Spawned): void =>
	exit(
		entry,
		0,
		String(process.pid).concat(" Sat Sep 26 09:26:02 2026 node host\n"),
	);

// waitFor's default yield is a timer, so this stays on real timers only.
const until = (done: () => boolean) => waitFor(done, (ready) => ready);

beforeEach(() => {
	resetDegradationLedger();
	__resetProcessSnapshotForTests();
	spawned.length = 0;
	proc.unreadable = false;
	proc.noPid = false;
	resetSpawnTimeoutCooldowns();
	setPlatform("darwin");
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	__resetProcessSnapshotForTests();
	setPlatform(realPlatform);
});

describe("safeSpawnAsync owner tag where the start is not yet known (#5703)", () => {
	it("waits for a held start query and tags the child", async () => {
		const result = run();
		await until(() => queries().length === 1);
		await tick();
		expect(runners()).toHaveLength(0);
		answer(queries()[0]);
		await until(() => runners().length === 1);
		expect(runners()[0].env.PI_LENS_OWNER).toBe(TAG);
		exit(runners()[0], 0);
		expect((await result).status).toBe(0);
		expect(records()).toEqual([]);
	});

	it("spawns in the same tick once the start is known", async () => {
		const primed = ownProcessStart({ timeoutMs: 5_000 });
		await until(() => queries().length === 1);
		answer(queries()[0]);
		await primed;
		const result = run();
		expect(runners()).toHaveLength(1);
		expect(runners()[0].env.PI_LENS_OWNER).toBe(TAG);
		exit(runners()[0], 0);
		await result;
	});

	it("spawns nothing when the caller aborts during the wait", async () => {
		// Fake timers that never advance: only the abort can end the wait.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const controller = new AbortController();
		let failure: string | undefined;
		void run({ signal: controller.signal }).then((r) => {
			failure = r.failure;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(queries()).toHaveLength(1);
		controller.abort();
		await vi.advanceTimersByTimeAsync(0);
		expect(failure).toBe("aborted");
		expect(runners()).toHaveLength(0);
		expect(records()).toEqual([]);
	});

	it.each([
		["already aborted", { signal: AbortSignal.abort() }, "aborted"],
		["out of budget", { timeout: 0 }, "timeout"],
	])("asks nothing for a spawn that is %s", async (_name, options, failure) => {
		expect((await run(options)).failure).toBe(failure);
		expect(all()).toHaveLength(0);
	});

	it("runs the child untagged and records once when the start cannot be read", async () => {
		for (let i = 0; i < 2; i++) {
			const result = run();
			if (i === 0) {
				await until(() => queries().length === 1);
				exit(queries()[0], 1);
			}
			await until(() => runners().length === i + 1);
			expect(runners()[i].env.PI_LENS_OWNER).toBeUndefined();
			exit(runners()[i], 0);
			expect((await result).status).toBe(0);
		}
		expect(records()).toEqual([expect.objectContaining({ count: 1 })]);
	});

	it.each([
		["timeout", () => ({ timeout: 800 })],
		["deadlineAt", () => ({ deadlineAt: Date.now() + 800 })],
	])(
		"gives a short %s only a quarter of itself to the lookup",
		async (_name, options) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			const result = run(options());
			await vi.advanceTimersByTimeAsync(199);
			expect(runners()).toHaveLength(0);
			await vi.advanceTimersByTimeAsync(1);
			expect(runners()).toHaveLength(1);
			expect(runners()[0].env.PI_LENS_OWNER).toBeUndefined();
			// The wait is charged to the caller: 600 ms are left for the child.
			await vi.advanceTimersByTimeAsync(600);
			exit(runners()[0], 0);
			expect((await result).error?.message).toContain("after 600ms");
			expect(records()).toHaveLength(1);
		},
	);

	it("never waits longer than two seconds on a long budget", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const result = run({ timeout: 60_000 });
		await vi.advanceTimersByTimeAsync(2_000);
		expect(runners()).toHaveLength(1);
		exit(runners()[0], 0);
		await result;
	});

	it("leaves Linux as it was: same tick, tagged, no query", async () => {
		setPlatform("linux");
		const result = run();
		expect(runners()).toHaveLength(1);
		expect(runners()[0].env.PI_LENS_OWNER).toMatch(
			new RegExp("^".concat(String(process.pid), ":\\d+@[0-9a-f-]{36}$")),
		);
		expect(queries()).toHaveLength(0);
		exit(runners()[0], 0);
		await result;
	});

	it("does not wait on Linux when /proc cannot be read, and records it", async () => {
		setPlatform("linux");
		proc.unreadable = true;
		const result = run();
		expect(runners()).toHaveLength(1);
		expect(runners()[0].env.PI_LENS_OWNER).toBeUndefined();
		expect(records()).toHaveLength(1);
		exit(runners()[0], 0);
		await result;
	});

	it("spawns on Windows in the same tick, and asks and records nothing", async () => {
		setPlatform("win32");
		const tool = "C:\\owner\\tool.exe";
		vi.stubEnv("PI_LENS_OWNER", "4242:parent");
		const result = safeSpawnAsync(tool, []);
		const child = all().find((s) => s.command === tool);
		expect(child?.env.PI_LENS_OWNER).toBe("4242:parent");
		exit(child as Spawned, 0);
		await result;
		safeSpawn(tool, []);
		expect(all().at(-1)?.env.PI_LENS_OWNER).toBe("4242:parent");
		expect(queries()).toHaveLength(0);
		expect(records()).toEqual([]);
	});

	it("arms the spawn-timeout cooldown for a child that waited", async () => {
		// The timeout kills the child: a pid-less fake is signalled nowhere.
		proc.noPid = true;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const result = run({
			timeout: 1_000,
			cooldown: {
				tool: "tool-5703",
				subject: process.execPath,
				phase: "lint",
			},
		});
		// The query takes 50 ms to fail, so the wait is charged to the budget.
		await vi.advanceTimersByTimeAsync(50);
		exit(queries()[0], 1);
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(1_000);
		exit(runners()[0], 1);
		await vi.advanceTimersByTimeAsync(5_000);
		expect((await result).failure).toBe("timeout");
		expect(isInSpawnTimeoutCooldown(process.execPath)).toBe(true);
	});

	// The wait can outlast the budget on a stalled loop or a clock jump; arming
	// the cooldown then skips, next time, a tool that never ran.
	it("arms no cooldown when the wait used up the budget", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const result = run({
			timeout: 1_000,
			cooldown: {
				tool: "tool-5703",
				subject: process.execPath,
				phase: "lint",
			},
		});
		await vi.advanceTimersByTimeAsync(0);
		vi.setSystemTime(Date.now() + 2_000);
		exit(queries()[0], 1);
		await vi.advanceTimersByTimeAsync(0);
		expect((await result).failure).toBe("timeout");
		expect(runners()).toHaveLength(0);
		expect(isInSpawnTimeoutCooldown(process.execPath)).toBe(false);
	});

	// A refused command starts no child, so it must not use the one wait that
	// tags the next admitted runner.
	it("spends no wait on a command admission refuses", async () => {
		const env = setupTestEnvironment("pi-lens-5703-refused-");
		try {
			const tool = path.join(env.tmpDir, "tool-5703");
			writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			const refused = withUnadmittedRootSpawns(env.tmpDir, () =>
				safeSpawnAsync("tool-5703", [], { env: { PATH: env.tmpDir } }),
			);
			await vi.advanceTimersByTimeAsync(2_000);
			expect((await refused).error?.message).toContain("Refusing to run");
			expect(queries()).toHaveLength(0);
			const result = run();
			await vi.advanceTimersByTimeAsync(0);
			expect(runners()).toHaveLength(0);
			answer(queries()[0]);
			await vi.advanceTimersByTimeAsync(0);
			expect(runners()[0].env.PI_LENS_OWNER).toBe(TAG);
			exit(runners()[0], 0);
			await result;
		} finally {
			env.cleanup();
		}
	});

	it("waits once in total for 8 sequential spawns under a hung query", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const first = run({ timeout: 60_000 });
		await vi.advanceTimersByTimeAsync(2_000);
		exit(runners()[0], 0);
		await first;
		for (let i = 1; i < 8; i++) {
			const result = run({ timeout: 60_000 });
			expect(runners()).toHaveLength(i + 1);
			exit(runners()[i], 0);
			await result;
		}
		expect(queries()).toHaveLength(1);
		// The shared query lands late: the next spawn is tagged, still no wait.
		answer(queries()[0]);
		await vi.advanceTimersByTimeAsync(0);
		const tagged = run();
		expect(runners()[8].env.PI_LENS_OWNER).toBe(TAG);
		exit(runners()[8], 0);
		await tagged;
	});

	it("bounds a concurrent burst by one wait on one query", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const burst = Array.from({ length: 8 }, () => run({ timeout: 60_000 }));
		await vi.advanceTimersByTimeAsync(2_000);
		expect(runners()).toHaveLength(8);
		expect(queries()).toHaveLength(1);
		for (const child of runners()) exit(child, 0);
		await Promise.all(burst);
	});

	it("still waits after a caller aborted an earlier wait", async () => {
		const controller = new AbortController();
		const aborted = run({ signal: controller.signal });
		await until(() => queries().length === 1);
		controller.abort();
		await aborted;
		const result = run();
		await tick();
		expect(runners()).toHaveLength(0);
		answer(queries()[0]);
		await until(() => runners().length === 1);
		exit(runners()[0], 0);
		await result;
	});

	it("records nothing when no child came to exist", async () => {
		proc.noPid = true;
		const result = run();
		await until(() => queries().length === 1);
		exit(queries()[0], 1);
		await until(() => runners().length === 1);
		exit(runners()[0], 1);
		await result;
		expect(records()).toEqual([]);
	});

	it.each([
		["options.env", () => ({ env: { PI_LENS_OWNER: "7:stale" } })],
		["the parent environment", () => ({})],
	])(
		"drops an owner inherited from %s when its own is unknown",
		async (_name, options) => {
			vi.stubEnv("PI_LENS_OWNER", "4242:parent");
			const result = run(options());
			await until(() => queries().length === 1);
			exit(queries()[0], 1);
			await until(() => runners().length === 1);
			expect(runners()[0].env).not.toHaveProperty("PI_LENS_OWNER");
			exit(runners()[0], 0);
			await result;
			safeSpawn(process.execPath, [], options());
			expect(all().at(-1)?.env).not.toHaveProperty("PI_LENS_OWNER");
			expect(records()).toHaveLength(1);
		},
	);

	it("tags a synchronous child once the start is known, and records none", async () => {
		const primed = ownProcessStart({ timeoutMs: 5_000 });
		await until(() => queries().length === 1);
		answer(queries()[0]);
		await primed;
		vi.stubEnv("PI_LENS_OWNER", "4242:parent");
		safeSpawn(process.execPath, []);
		expect(all().at(-1)?.env.PI_LENS_OWNER).toBe(TAG);
		expect(records()).toEqual([]);
	});

	it("records a synchronous child that carries no tag", () => {
		safeSpawn(process.execPath, []);
		expect(records()).toHaveLength(1);
		expect(queries()).toHaveLength(0);
	});
});
