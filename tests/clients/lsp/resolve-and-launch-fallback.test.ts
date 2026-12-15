import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock the launch primitive and the latency logger so we can drive the
// candidate fallback chain and inspect what gets logged.
const { launchLSP } = vi.hoisted(() => ({ launchLSP: vi.fn() }));
const { logLatency } = vi.hoisted(() => ({ logLatency: vi.fn() }));
vi.mock("../../../clients/lsp/launch.js", () => ({
	launchLSP,
	launchViaNode: vi.fn(),
	admitProjectSuppliedTsserver: (tsserverPath: string) => tsserverPath,
	// The launcher double admits project code, as its tsserver admission does.
	isLspProjectCodeAdmitted: () => true,
	refuseUntrustedLspExecution: () => undefined,
}));
vi.mock("../../../clients/latency-logger.js", async (importActual) => ({
	...(await importActual<
		typeof import("../../../clients/latency-logger.js")
	>()),
	logLatency,
}));
const { ensureTool } = vi.hoisted(() => ({
	ensureTool: vi.fn(
		async (
			_toolId?: string,
			_options?: { forceReinstall?: boolean },
		): Promise<string | null> => null,
	),
}));
vi.mock("../../../clients/installer/index.js", () => ({
	ensureTool,
	getToolEnvironment: () => ({}),
	findManagedToolBinary: vi.fn(async () => undefined),
}));

import {
	RustServer,
	resolveAndLaunch,
	resetDirectLspCommandAvailability,
} from "../../../clients/lsp/server.js";
import { getLspLaunchNotFound } from "../../../clients/lsp/server-launch.js";
import { SpawnFailureError } from "../../../clients/safe-spawn.js";

const fakeProc = { stdout: {}, stderr: {} } as never;
const toolNotFound = (message: string) =>
	Object.assign(new Error(message), { kind: "tool-not-found" as const });
const failedPhases = () =>
	logLatency.mock.calls.filter(
		(c) => c[0]?.phase === "lsp_launch_candidate_failed",
	);

// #(bash-noise): a candidate that fails while a LATER candidate succeeds is just
// fallback — it must NOT be logged as a failure (that flooded the logs and read
// as an lsp-availability smell). Failures are surfaced only when ALL candidates fail.
describe("resolveAndLaunch — fallback failures are deferred", () => {
	beforeEach(() => {
		launchLSP.mockReset();
		logLatency.mockReset();
	});

	it("does NOT log candidate-failed when a later candidate succeeds", async () => {
		launchLSP
			.mockRejectedValueOnce(new Error("npm .cmd shim failed")) // idx 0
			.mockRejectedValueOnce(new Error("binary not found")) // idx 1
			.mockResolvedValueOnce(fakeProc); // idx 2 succeeds

		const result = await resolveAndLaunch(
			{ candidates: ["x.cmd", "x.exe", "x"], args: [], cwd: "/tmp/p" },
			false,
		);

		expect(result?.source).toBe("direct");
		expect(failedPhases()).toHaveLength(0); // the two fallbacks are NOT logged as failures
	});

	it("logs every candidate failure when ALL candidates fail", async () => {
		launchLSP
			.mockRejectedValueOnce(toolNotFound("fail a"))
			.mockRejectedValueOnce(toolNotFound("fail b"));

		const result = await resolveAndLaunch(
			{ candidates: ["a", "b"], args: [], cwd: "/tmp/p" }, // no managedToolId
			false,
		);

		expect(result).toBeUndefined();
		expect(failedPhases()).toHaveLength(2);
	});

	it("does not install when a present tool fails because cwd is unresolvable", async () => {
		const cause = Object.assign(new Error("spawn node ENOENT"), {
			code: "ENOENT",
		});
		launchLSP.mockRejectedValue(
			new SpawnFailureError(
				"cwd-unresolvable",
				"working directory missing",
				cause,
			),
		);

		await expect(
			resolveAndLaunch(
				{
					candidates: [process.execPath],
					args: ["--version"],
					cwd: "/definitely/missing/pi-lens-cwd",
					managedToolId: "typescript-language-server",
				},
				true,
			),
		).rejects.toMatchObject({ kind: "cwd-unresolvable" });

		expect(ensureTool).not.toHaveBeenCalled();
	});
});

// Recurrence guarded (#6051 F9): a binary that was installed and then failed to
// run (here EACCES on the force-reinstalled copy) was only logged, so the
// launch returned undefined with the original candidates and the report said
// "was not found" for a tool that exists.
describe("a force-reinstalled binary that fails to launch", () => {
	beforeEach(() => {
		launchLSP.mockReset();
		ensureTool.mockReset();
		resetDirectLspCommandAvailability();
	});

	it("throws its launch failure and leaves no not-found record", async () => {
		const denied = Object.assign(new Error("permission denied"), {
			kind: "permission-denied" as const,
		});
		// Every direct candidate and the PATH-resolved bare name ensureTool
		// returns are absent; the reinstalled managed copy is present but not
		// executable.
		launchLSP.mockImplementation(async (command: string) => {
			throw command === "/managed/bin/rust-analyzer"
				? denied
				: toolNotFound(command);
		});
		ensureTool
			.mockResolvedValueOnce("rust-analyzer-bare")
			.mockResolvedValueOnce("/managed/bin/rust-analyzer");

		await expect(
			RustServer.spawn("/tmp/p", { allowInstall: true }),
		).rejects.toBe(denied);

		expect(ensureTool).toHaveBeenLastCalledWith("rust-analyzer", {
			forceReinstall: true,
		});
		expect(getLspLaunchNotFound("rust")).toBeUndefined();
	});
});
