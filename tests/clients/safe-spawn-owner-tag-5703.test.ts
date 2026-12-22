/**
 * #5703 on macOS: the owner start is known only after a `ps` query answers, so
 * `safeSpawnAsync` started an early runner with no `PI_LENS_OWNER` and no
 * record of it. Each case here names that recurrence. The only double is the
 * process boundary (`node:child_process`): the start query is a held `ps`.
 */
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { makeFakeChild, type FakeChild } from "../support/fake-child.js";
import { setPlatform } from "../support/platform-stub.js";
import { waitFor } from "./interleaving-kit.js";

interface Spawned {
	command: string;
	env: NodeJS.ProcessEnv;
	child: FakeChild;
}
const spawned = vi.hoisted(() => [] as unknown[]);
const proc = vi.hoisted(() => ({ unreadable: false }));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
		if (proc.unreadable && args[0] === "/proc/sys/kernel/random/boot_id")
			throw new Error("EACCES");
		return actual.readFileSync(...args);
	}) as typeof actual.readFileSync;
	return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: (command: string, _args: string[], options: { env?: unknown }) => {
		const child = makeFakeChild() as FakeChild & {
			unref: () => void;
		};
		child.unref = () => {};
		Object.assign(child.stdout, { unref: () => {} });
		spawned.push({ command, env: options.env, child });
		return child;
	},
}));
vi.unmock("../../clients/process-snapshot.js");

const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");
const { __resetProcessSnapshotForTests, ownProcessStart } =
	await import("../../clients/process-snapshot.js");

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
	setPlatform("darwin");
});
afterEach(() => {
	vi.useRealTimers();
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
			await until(() => queries().length === i + 1);
			exit(queries()[i], 1);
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

	it("does not wait, ask or record on Windows, which has no tag", async () => {
		setPlatform("win32");
		const controller = new AbortController();
		const result = run({ signal: controller.signal });
		// Too late to stop a spawn that waited for nothing.
		controller.abort();
		for (const entry of all()) exit(entry, 0);
		expect((await result).failure).not.toBe("aborted");
		expect(queries()).toHaveLength(0);
		expect(records()).toEqual([]);
	});
});
