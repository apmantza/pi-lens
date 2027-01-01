/**
 * #1467 — the four spawn-probed clients that shared the latching shape all
 * inherit the new semantics: knip and madge through
 * `createAvailabilityChecker`, govulncheck through `SecurityScanClient`, and
 * vulture through the shared availability latch. Each is asserted only for its
 * WIRING to the seam; the policy itself is proved once in
 * `dispatch/runners/availability-latching.test.ts`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEnv } from "../support/with-env.js";
import {
	INSTALL_TRANSIENT_BASE_COOLDOWN_MS,
	TRANSIENT_BASE_COOLDOWN_MS,
} from "../../clients/dispatch/runners/utils/availability-policy.js";
import { resetDispatchAvailabilityState } from "../../clients/dispatch/runners/utils/runner-helpers.js";
import { removeTempDirSync } from "./test-utils.js";

vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	safeSpawn: vi.fn(() => ({ stdout: "", stderr: "", status: 1 })),
	safeSpawnAsync: vi.fn(async () => ({ stdout: "", stderr: "", status: 1 })),
}));

vi.mock("../../clients/installer/index.js", async (importOriginal) => ({
	// #5410 D9: `shouldAutoInstallTool` reads the opt-in off the real `TOOLS`.
	TOOLS: (
		await importOriginal<typeof import("../../clients/installer/index.js")>()
	).TOOLS,
	ensureTool: vi.fn(async () => null),
	findManagedToolBinary: vi.fn(async () => undefined),
	isSpawnableCommand: vi.fn(async () => true),
	resetPathWalkMemo: vi.fn(),
	// Read by the registry ladder when it names where a managed binary came from.
	getToolInstallStrategy: vi.fn(() => undefined),
	// Read after an install, which the first-install cases below drive.
	getInstallAttempt: vi.fn(() => undefined),
	getLastEnsureResolutionSource: vi.fn(() => undefined),
	getToolEnvironment: vi.fn(async () => ({ ...process.env })),
}));

vi.mock("../../clients/sessionstart-logger.js", () => ({
	logSessionStart: vi.fn(),
}));

const timeoutResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: new Error("Process timed out after 5000ms"),
	failure: "timeout",
	spawnFailure: { kind: "timeout" },
};

const missingResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: Object.assign(new Error("spawn missing ENOENT"), { code: "ENOENT" }),
	failure: "spawn",
	spawnFailure: { kind: "tool-not-found" },
};

const abortedResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: new Error("Process aborted"),
	failure: "aborted",
	spawnFailure: { kind: "aborted" },
};

const versionOk = { stdout: "6.4.1", stderr: "", status: 0 };

let tmpHome = "";
let previousHome: string | undefined;

async function spawnMock() {
	const mod = await import("../../clients/safe-spawn.js");
	return vi.mocked(mod.safeSpawnAsync);
}

// #5231: lazy installs and govulncheck now honour PI_LENS_DISABLE_TOOL_INSTALL,
// which vitest-setup defaults to "1"; a case that drives the install spawn
// turns the switch off for its own body.
let restoreInstallSwitch: () => void = () => {};
beforeEach(async () => {
	restoreInstallSwitch = withEnv({ PI_LENS_DISABLE_TOOL_INSTALL: "0" });
	tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-1467-home-"));
	// `PI_LENS_HOME` is the knob `getGlobalPiLensDir` reads, so the managed
	// tools dir resolves under `tmpHome` as in production.
	previousHome = process.env.PI_LENS_HOME;
	process.env.PI_LENS_HOME = tmpHome;
	(await spawnMock()).mockReset();
	resetDispatchAvailabilityState();
	vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
	restoreInstallSwitch();
	vi.useRealTimers();
	if (previousHome === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = previousHome;
	removeTempDirSync(tmpHome);
});

/** How `call` ended without another turn of the event loop. */
function endedAtOnce(call: Promise<unknown>): Promise<unknown> {
	return Promise.race([
		call.then(
			() => "answered",
			(error: Error) => error.name,
		),
		new Promise((resolve) => setImmediate(() => resolve("still waiting"))),
	]);
}

function advancePastCooldown(): void {
	vi.setSystemTime(new Date(Date.now() + TRANSIENT_BASE_COOLDOWN_MS + 1));
}

describe("knip availability (#1467)", () => {
	// #5410: knip's private checker answered a managed shim from its fast path
	// with no spawn; the registry ladder proves the shim it resolved with one
	// version probe, as every runner does, so the answer costs one spawn of the
	// managed path and nothing else.
	it("resolves the managed binary with one version probe of the shim", async () => {
		const binDir = path.join(tmpHome, "tools", "node_modules", ".bin");
		fs.mkdirSync(binDir, { recursive: true });
		const binName = process.platform === "win32" ? "knip.cmd" : "knip";
		const shim = path.join(binDir, binName);
		fs.writeFileSync(shim, "");
		const spawn = await spawnMock();
		spawn.mockResolvedValue(versionOk as never);

		const { KnipClient } = await import("../../clients/knip-client.js");
		const client = new KnipClient(false);

		expect(await client.ensureAvailable(process.cwd())).toBe(true);
		expect(spawn.mock.calls.map(([cmd]) => cmd)).toEqual([shim]);
	});

	it("reports a probe timeout as a timeout, and recovers without a restart", async () => {
		const spawn = await spawnMock();
		spawn.mockResolvedValue(timeoutResult as never);

		const { KnipClient } = await import("../../clients/knip-client.js");
		const client = new KnipClient(false);
		const projectDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-1467-proj-"),
		);
		try {
			fs.writeFileSync(path.join(projectDir, "package.json"), '{"name":"d"}');

			const failed = await client.analyze(projectDir);
			expect(failed.success).toBe(false);
			expect(failed.failureKind).toBe("unavailable-transient");
			expect(failed.summary).toContain("timed out");
			expect(failed.summary).not.toContain("Install with");

			// Later in the SAME process the probe answers. Pre-fix, `knipAvailable`
			// held `false` for the life of the client and knip stayed dead.
			advancePastCooldown();
			spawn.mockImplementation(async (_cmd, args) =>
				(args as string[]).includes("--version")
					? (versionOk as never)
					: ({ stdout: "", stderr: "", status: 0 } as never),
			);
			expect(await client.ensureAvailable(process.cwd())).toBe(true);
		} finally {
			removeTempDirSync(projectDir);
		}
	});

	// The timeout test above proves the WORDING, not the wiring: it never
	// asserts a duration, so dropping `elapsedMs` on the way from the probe to
	// the message leaves it green. That figure is the whole forensic value of
	// the record — "probe timed out" without it cannot distinguish a tool that
	// answered slowly from a host that never gave it the loop, which is the
	// distinction #1467 turned on. So make the probe cost real time and assert
	// the message reports it.
	it("reports how long the probe actually took, not just that it timed out", async () => {
		const spawn = await spawnMock();
		// `Date` is faked suite-wide, so a real setTimeout would still measure
		// zero. Advance the clock the probe reads, which is both deterministic
		// and closer to what a 5s budget expiring actually looks like.
		spawn.mockImplementation(async () => {
			vi.setSystemTime(new Date(Date.now() + 4800));
			return timeoutResult as never;
		});

		const { KnipClient } = await import("../../clients/knip-client.js");
		const client = new KnipClient(false);
		const projectDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-1467-elapsed-"),
		);
		try {
			fs.writeFileSync(path.join(projectDir, "package.json"), '{"name":"d"}');

			const failed = await client.analyze(projectDir);
			expect(failed.failureKind).toBe("unavailable-transient");

			const elapsed = failed.summary.match(/after (\d+)ms/);
			expect(elapsed).not.toBeNull();
			expect(Number(elapsed?.[1])).toBe(4800);
		} finally {
			removeTempDirSync(projectDir);
		}
	});

	it("still tells the user to install a genuinely missing knip", async () => {
		(await spawnMock()).mockResolvedValue(missingResult as never);

		const { KnipClient } = await import("../../clients/knip-client.js");
		const client = new KnipClient(false);
		const projectDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-1467-miss-"),
		);
		try {
			fs.writeFileSync(path.join(projectDir, "package.json"), '{"name":"d"}');
			const result = await client.analyze(projectDir);
			expect(result.failureKind).toBe("unavailable-missing");
			expect(result.summary).toBe(
				"Knip not available. Install with: npm install -D knip",
			);
		} finally {
			removeTempDirSync(projectDir);
		}
	});
});

describe("madge availability (#1467)", () => {
	it("re-probes after a transient failure instead of skipping for the session", async () => {
		const spawn = await spawnMock();
		spawn.mockResolvedValue(timeoutResult as never);

		const { DependencyChecker } =
			await import("../../clients/dependency-checker.js");
		const checker = new DependencyChecker(false);
		expect(await checker.ensureAvailable(process.cwd())).toBe(false);

		advancePastCooldown();
		spawn.mockResolvedValue(versionOk as never);
		expect(await checker.ensureAvailable(process.cwd())).toBe(true);
	});
});

describe("jscpd availability (#6475)", () => {
	// The client's verdict dropped the probe's output, so a jscpd that refused
	// to run was reported without its own error (review F1 on #6864).
	it("hands on what a jscpd that refused its version check printed", async () => {
		const spawn = await spawnMock();
		spawn.mockResolvedValue({
			stdout: "",
			stderr: "Error: needs a newer node",
			status: 1,
		} as never);
		const { JscpdClient } = await import("../../clients/jscpd-client.js");
		const client = new JscpdClient();
		await expect(client.ensureAvailable(tmpHome)).resolves.toBe(false);
		expect(client.getAvailabilityVerdict()).toMatchObject({
			cause: "probe-rejected",
			rejectedOutput: "Error: needs a newer node",
		});
	});
});

describe("a probe shared by a tool call that is aborted (#5097)", () => {
	const clients = {
		knip: async () =>
			new (await import("../../clients/knip-client.js")).KnipClient(false),
		madge: async () =>
			new (
				await import("../../clients/dependency-checker.js")
			).DependencyChecker(false),
		vulture: async () =>
			new (
				await import("../../clients/dead-code-client.js")
			).PythonDeadCodeClient(false),
	};

	it.each(Object.keys(clients) as Array<keyof typeof clients>)(
		"%s still answers the caller that joined it",
		async (tool) => {
			const { spawnAbortScope } =
				await import("../../clients/spawn-abort-scope.js");
			const esc = new AbortController();
			let release: () => void = () => {};
			const started = new Promise<void>((resolveStarted) => {
				const gate = new Promise<void>((resolveGate) => {
					release = resolveGate;
				});
				void spawnMock().then((spawn) =>
					spawn.mockImplementation(async () => {
						const signal = spawnAbortScope.getStore();
						resolveStarted();
						await gate;
						return (signal?.aborted ? abortedResult : versionOk) as never;
					}),
				);
			});
			const client = await clients[tool]();

			const toolCall = spawnAbortScope.run(esc.signal, () =>
				client.ensureAvailable(process.cwd()),
			);
			await started;
			const sessionStart = client.ensureAvailable(process.cwd());
			esc.abort();
			// The cancelled call ends now, with the probe still running.
			expect(await endedAtOnce(toolCall)).toBe("AbortError");
			release();

			expect(await sessionStart).toBe(true);
			// The aborted call must not leave the tool unavailable for the cooldown.
			expect(await client.ensureAvailable(process.cwd())).toBe(true);
		},
	);
});

// #5097: an Esc during a tool's FIRST install killed the installer's discovery
// and verify spawns, so every caller that had joined was told the tool was
// missing for the rest of the session.
describe("a first install shared with an aborted tool call (#5097)", () => {
	const clients = {
		knip: async () =>
			new (await import("../../clients/knip-client.js")).KnipClient(false),
		madge: async () =>
			new (
				await import("../../clients/dependency-checker.js")
			).DependencyChecker(false),
		jscpd: async () =>
			new (await import("../../clients/jscpd-client.js")).JscpdClient(false),
	};

	it.each(Object.keys(clients) as Array<keyof typeof clients>)(
		"%s installs for the joined caller and lets the cancelled one go at once",
		async (tool) => {
			const { spawnAbortScope } =
				await import("../../clients/spawn-abort-scope.js");
			const installer = await import("../../clients/installer/index.js");
			(await spawnMock()).mockResolvedValue(missingResult as never);
			const esc = new AbortController();
			let release: () => void = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered: () => void = () => {};
			const started = new Promise<string>((resolve) => {
				entered = () => resolve("install");
			});
			vi.mocked(installer.ensureTool).mockReset();
			vi.mocked(installer.ensureTool).mockImplementation(async () => {
				const signal = spawnAbortScope.getStore();
				entered();
				await gate;
				return signal?.aborted ? undefined : "/opt/tool";
			});
			const client = await clients[tool]();

			const toolCall = spawnAbortScope.run(esc.signal, () =>
				client.ensureAvailable(process.cwd()),
			);
			expect(await Promise.race([started, toolCall])).toBe("install");
			const sessionStart = client.ensureAvailable(process.cwd());
			esc.abort();
			expect(await endedAtOnce(toolCall)).toBe("AbortError");
			release();

			expect(await sessionStart).toBe(true);
			expect(installer.ensureTool).toHaveBeenCalledTimes(1);
		},
	);
});

// #5097 round 3: `analyze()` and `scan()` promise results, not rejections. The
// released probe wait must come back as a cancelled failure, never "not
// installed" and never a clean scan.
describe("a scan whose tool call is aborted during the availability probe (#5097)", () => {
	const scans = {
		knip: async () => {
			const client = new (
				await import("../../clients/knip-client.js")
			).KnipClient(false);
			return (dir: string) => client.analyze(dir);
		},
		jscpd: async () => {
			const client = new (
				await import("../../clients/jscpd-client.js")
			).JscpdClient(false);
			return (dir: string) => client.scan(dir);
		},
		vulture: async () => {
			const client = new (
				await import("../../clients/dead-code-client.js")
			).PythonDeadCodeClient(false);
			return (dir: string) => client.analyze(dir);
		},
	};

	it.each(Object.keys(scans) as Array<keyof typeof scans>)(
		"%s answers cancelled, and the joined scan still gets its answer",
		async (tool) => {
			const { spawnAbortScope } =
				await import("../../clients/spawn-abort-scope.js");
			const installer = await import("../../clients/installer/index.js");
			vi.mocked(installer.ensureTool).mockReset();
			vi.mocked(installer.ensureTool).mockResolvedValue(undefined);
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-5097-"));
			fs.writeFileSync(path.join(dir, "package.json"), '{"name":"d"}');
			fs.writeFileSync(path.join(dir, "pyproject.toml"), "");
			fs.writeFileSync(path.join(dir, "a.js"), "export const a = 1;\n");
			let release: () => void = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered: () => void = () => {};
			const started = new Promise<void>((resolve) => {
				entered = resolve;
			});
			(await spawnMock()).mockImplementation(async () => {
				entered();
				await gate;
				return missingResult as never;
			});
			try {
				const scan = await scans[tool]();
				const esc = new AbortController();
				const toolCall = spawnAbortScope.run(esc.signal, () => scan(dir));
				await started;
				const joined = scan(dir);
				esc.abort();

				const cancelled = await toolCall;
				expect(cancelled.success).toBe(false);
				expect(cancelled.summary).toContain("cancelled");
				expect("failureKind" in cancelled).toBe(false);
				release();
				expect((await joined).summary ?? "").not.toContain("cancelled");
			} finally {
				release();
				removeTempDirSync(dir);
			}
		},
	);

	it("lets a rejection that is not this caller's release through", async () => {
		const { spawnAbortScope } =
			await import("../../clients/spawn-abort-scope.js");
		const { unlessReleased } = await import("../../clients/single-flight.js");
		const esc = new AbortController();
		esc.abort();
		await expect(
			spawnAbortScope.run(esc.signal, () =>
				unlessReleased(Promise.reject(new Error("broke"))),
			),
		).rejects.toThrow("broke");
	});
});

describe("govulncheck availability (#1467)", () => {
	it("does not latch — and does not `go install` — on a timed-out probe", async () => {
		const spawn = await spawnMock();
		spawn.mockResolvedValue(timeoutResult as never);

		const { GovulncheckClient } =
			await import("../../clients/govulncheck-client.js");
		const client = new GovulncheckClient(false);
		expect(await client.ensureAvailable()).toBe(false);
		// One probe only: the install path must not be entered on a host hiccup.
		expect(spawn).toHaveBeenCalledTimes(1);

		advancePastCooldown();
		spawn.mockResolvedValue(versionOk as never);
		expect(await client.ensureAvailable()).toBe(true);
	});

	it("stops re-running a repeatedly timing-out `go install` after the ceiling (#1497)", async () => {
		const spawn = await spawnMock();
		// govulncheck missing on PATH; the Go toolchain answers; every
		// `go install` eats its 60s budget without producing the binary.
		spawn.mockImplementation(async (cmd, args) => {
			const argv = Array.isArray(args) ? args.join(" ") : "";
			if (String(cmd) === "go" && argv.startsWith("version"))
				return { stdout: "go1.22.0", stderr: "", status: 0 } as never;
			if (String(cmd) === "go" && argv.startsWith("install"))
				return timeoutResult as never;
			return missingResult as never;
		});
		const installCount = () =>
			spawn.mock.calls.filter(
				([cmd, args]) =>
					String(cmd) === "go" && Array.isArray(args) && args[0] === "install",
			).length;

		const { GovulncheckClient } =
			await import("../../clients/govulncheck-client.js");
		const client = new GovulncheckClient(false);

		// Each attempt is a fresh 60s compile; the install-class schedule spaces
		// them 5/10 minutes apart, and the third timeout is terminal.
		expect(await client.ensureAvailable()).toBe(false);
		expect(installCount()).toBe(1);

		vi.setSystemTime(
			new Date(Date.now() + INSTALL_TRANSIENT_BASE_COOLDOWN_MS + 1),
		);
		expect(await client.ensureAvailable()).toBe(false);
		expect(installCount()).toBe(2);

		vi.setSystemTime(
			new Date(Date.now() + INSTALL_TRANSIENT_BASE_COOLDOWN_MS * 2 + 1),
		);
		expect(await client.ensureAvailable()).toBe(false);
		expect(installCount()).toBe(3);

		// Ceiling reached: no fourth compile, no matter how much time passes.
		vi.setSystemTime(new Date(Date.now() + 3_600_000));
		expect(await client.ensureAvailable()).toBe(false);
		expect(installCount()).toBe(3);
	});
});

describe("vulture availability (#1467)", () => {
	it("re-probes after a transient failure, but latches a real absence", async () => {
		const spawn = await spawnMock();
		spawn.mockResolvedValue(timeoutResult as never);

		const { PythonDeadCodeClient } =
			await import("../../clients/dead-code-client.js");
		const client = new PythonDeadCodeClient(false);
		expect(await client.ensureAvailable(process.cwd())).toBe(false);
		const probesAfterTransient = spawn.mock.calls.length;

		advancePastCooldown();
		spawn.mockResolvedValue(versionOk as never);
		expect(await client.ensureAvailable(process.cwd())).toBe(true);
		expect(spawn.mock.calls.length).toBeGreaterThan(probesAfterTransient);

		const absent = new PythonDeadCodeClient(false);
		spawn.mockResolvedValue(missingResult as never);
		expect(await absent.ensureAvailable(process.cwd())).toBe(false);
		const probesAfterMissing = spawn.mock.calls.length;
		vi.setSystemTime(new Date(Date.now() + 10 * TRANSIENT_BASE_COOLDOWN_MS));
		expect(await absent.ensureAvailable(process.cwd())).toBe(false);
		expect(spawn.mock.calls.length).toBe(probesAfterMissing);
	});
});
