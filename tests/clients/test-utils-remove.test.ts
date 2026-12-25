import { describe, expect, it, vi } from "vitest";

// Recurrence (#6561): a removal that stayed busy on Windows looped on a
// deadline read from a faked `Date`, so the worker could not end (the probe
// run was stopped after 2 h 49 min).
describe("removeTempDirSync gives up on a directory that stays busy", () => {
	it("ends under a faked Date", async () => {
		let calls = 0;
		vi.resetModules();
		vi.doMock("node:fs", async (importOriginal) => {
			const real = await importOriginal<typeof import("node:fs")>();
			const rmSync = () => {
				// Ends a loop that would not end by itself: not a retried code.
				const code = ++calls > 100 ? "EACCES" : "EBUSY";
				throw Object.assign(new Error(code), { code });
			};
			return { ...real, rmSync, default: { ...real, rmSync } };
		});
		const { removeTempDirSync } = await import("./test-utils.js");
		vi.useFakeTimers({ toFake: ["Date"] });
		const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		try {
			removeTempDirSync("/pi-lens-busy-dir");
			expect(calls).toBe(40);
		} finally {
			warn.mockRestore();
			vi.useRealTimers();
			vi.doUnmock("node:fs");
		}
	}, 20_000);
});
