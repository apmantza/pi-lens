import { describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

const { spawnCollectStdoutResult } =
	await import("../../clients/child-unref.js");

function fakeChild() {
	const stdout = { on: vi.fn(), unref: vi.fn() };
	const handlers = new Map<string, (...args: unknown[]) => void>();
	const child = {
		stdout,
		stderr: null,
		stdin: null,
		pid: 4242,
		unref: vi.fn(),
		kill: vi.fn(),
		once: (event: string, callback: (...args: unknown[]) => void) => {
			handlers.set(event, callback);
		},
	};
	return { child, handlers };
}

describe("spawnCollectStdoutResult", () => {
	it("reports a non-zero close as exit-error and discards partial stdout", async () => {
		const fake = fakeChild();
		spawnMock.mockReturnValueOnce(fake.child);
		const resultPromise = spawnCollectStdoutResult("tool", [], {});
		fake.handlers.get("close")?.(1, null);

		expect(await resultPromise).toMatchObject({
			stdout: "",
			status: "exit-error",
			exitCode: 1,
			exitSignal: null,
		});
	});

	it("settles a timeout only after the injected kill hook resolves", async () => {
		const fake = fakeChild();
		spawnMock.mockReturnValueOnce(fake.child);
		let release!: (outcome: "gone") => void;
		const resultPromise = spawnCollectStdoutResult(
			"tool",
			[],
			{},
			{
				timeoutMs: 1,
				onTimeout: () =>
					new Promise<"gone">((resolve) => {
						release = resolve;
					}),
			},
		);
		let settled = false;
		void resultPromise.then(() => {
			settled = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(settled).toBe(false);
		release("gone");
		expect(await resultPromise).toMatchObject({
			status: "timeout",
			timeoutKill: "gone",
		});
	});

	it("settles spawn-error when the child errors before its deadline", async () => {
		const fake = fakeChild();
		spawnMock.mockReturnValueOnce(fake.child);
		const resultPromise = spawnCollectStdoutResult(
			"tool",
			[],
			{},
			{
				timeoutMs: 50,
			},
		);
		fake.handlers.get("error")?.(new Error("spawn failed"));

		expect(await resultPromise).toMatchObject({
			stdout: "",
			status: "spawn-error",
		});
	});

	it("defers a kill error during teardown to the teardown verdict", async () => {
		// #6405 B11: Node's ChildProcess.kill() emits 'error'
		// synchronously for a kill errno other than ESRCH/EINVAL/ENOSYS,
		// so a failing kill can race the terminator's verify step. The
		// teardown verdict owns the settle (same deferral as `close`,
		// #6405 B10): the error must not settle `spawn-error` or drop the
		// kill verdict before the teardown reports.
		const fake = fakeChild();
		fake.child.kill = vi.fn(() => {
			const error = Object.assign(new Error("kill EPERM"), {
				code: "EPERM",
				errno: -1,
				syscall: "kill",
			});
			fake.handlers.get("error")?.(error);
		});
		spawnMock.mockReturnValueOnce(fake.child);
		const resultPromise = spawnCollectStdoutResult(
			"tool",
			[],
			{},
			{
				timeoutMs: 1,
				onTimeout: async (child) => {
					child.kill();
					return "gone";
				},
			},
		);

		expect(await resultPromise).toMatchObject({
			status: "timeout",
			timeoutKill: "gone",
		});
	});
});
