/**
 * #1500 — a transient failure classified as durable INSIDE an already-governed
 * latch.
 *
 * Migrating a memo to the shared policy makes its storage correct and says
 * nothing about its classification. A call site can hand the latch
 * `("missing", "not-found")` for something that was really transient, and the
 * resulting row is a well-formed `missing` verdict: indistinguishable from a
 * genuine absence. The class is deliberately ungated, so the fix is auditability
 * — every decision record says HOW it was classified and carries the raw facts
 * it was derived from.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEnv } from "../support/with-env.js";
import { removeTempDirSync } from "./test-utils.js";
import {
	classifyProbeFailure,
	describeProbeEvidence,
	TRANSIENT_BASE_COOLDOWN_MS,
} from "../../clients/dispatch/runners/utils/availability-policy.js";
import { createToolchainAvailability } from "../../clients/dispatch/runners/utils/toolchain-availability.js";

const { safeSpawnAsync, logLatencySpy, ensureTool, getInstallAttempt } =
	vi.hoisted(() => ({
		safeSpawnAsync: vi.fn(),
		logLatencySpy: vi.fn(),
		ensureTool: vi.fn(),
		getInstallAttempt: vi.fn(),
	}));

vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	safeSpawnAsync,
	safeSpawn: vi.fn(),
}));
vi.mock("../../clients/latency-logger.js", async (importOriginal) => ({
	...(await importOriginal()),
	logLatency: logLatencySpy,
	getLastLoggedPhase: () => undefined,
}));
vi.mock("../../clients/installer/index.js", () => ({
	ensureTool,
	getInstallAttempt,
	findManagedToolBinary: async () => undefined,
	isSpawnableCommand: async () => true,
	resetPathWalkMemo: () => {},
	getToolEnvironment: async () => ({ ...process.env }),
}));
vi.mock("../../clients/sessionstart-logger.js", () => ({
	logSessionStart: vi.fn(),
}));

import { SecurityScanClient } from "../../clients/security-scan-client.js";
import {
	createAvailabilityChecker,
	resetDispatchAvailabilityState,
} from "../../clients/dispatch/runners/utils/runner-helpers.js";

const timeoutResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: new Error("Process timed out after 5000ms"),
	failure: "timeout",
	spawnFailure: { kind: "timeout" },
};

const notFoundResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: Object.assign(new Error("spawn faketool ENOENT"), { code: "ENOENT" }),
	failure: "spawn",
	spawnFailure: { kind: "tool-not-found" },
};

const decisions = () =>
	logLatencySpy.mock.calls
		.map((call) => call[0])
		.filter((entry) => entry?.phase === "availability_decision")
		.map((entry) => entry.metadata);

const tempDirs: string[] = [];

// #5231: lazy installs and govulncheck now honour PI_LENS_DISABLE_TOOL_INSTALL,
// which vitest-setup defaults to "1"; a case that drives the install spawn
// turns the switch off for its own body.
let restoreInstallSwitch: () => void = () => {};
afterEach(async () => {
	restoreInstallSwitch();
	while (tempDirs.length > 0) removeTempDirSync(tempDirs.pop() as string);
	(await import("../../clients/project-trust.js")).resetProjectTrust();
});

class FakeScanClient extends SecurityScanClient<string[]> {
	constructor() {
		super("faketool");
	}
	protected doEnsureAvailable(): Promise<boolean> {
		return this.ensureViaInstaller(["--version"]);
	}
}

beforeEach(async () => {
	// The removed module double reported `getProjectTrustState() === "unknown"`,
	// so keep that state rather than widening every case to "trusted".
	(await import("../../clients/project-trust.js")).setProjectTrustState(
		"unknown",
	);
	restoreInstallSwitch = withEnv({ PI_LENS_DISABLE_TOOL_INSTALL: "0" });
	safeSpawnAsync.mockReset();
	logLatencySpy.mockReset();
	ensureTool.mockReset();
	getInstallAttempt.mockReset();
	resetDispatchAvailabilityState();
});

describe("probe evidence (#1500)", () => {
	it("reads the facts off a spawn result and omits what it does not carry", () => {
		expect(describeProbeEvidence(notFoundResult)).toEqual({
			status: null,
			failure: "spawn",
			spawnFailureKind: "tool-not-found",
			errno: "ENOENT",
		});
		// A plain nonzero exit carries a status and nothing else.
		expect(describeProbeEvidence({ status: 1 })).toEqual({ status: 1 });
	});

	it("comes back from classifyProbeFailure beside the verdict it produced", () => {
		const classified = classifyProbeFailure(timeoutResult);
		expect(classified.outcome).toBe("transient");
		expect(classified.evidence).toMatchObject({
			failure: "timeout",
			spawnFailureKind: "timeout",
		});
	});
});

describe("decision records say how they were classified (#1500)", () => {
	it("marks a derived verdict as probe-classified and shows the evidence", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-evidence-"));
		tempDirs.push(cwd);
		safeSpawnAsync.mockResolvedValue(timeoutResult);
		const checker = createAvailabilityChecker("faketool");

		expect(await checker.isAvailableAsync(cwd)).toBe(false);
		expect(decisions()[0]).toMatchObject({
			tool: "faketool",
			outcome: "transient",
			cause: "probe-timeout",
			classifiedBy: "probe",
			evidence: { failure: "timeout", spawnFailureKind: "timeout" },
		});
	});

	it("marks a stat-derived bad-cwd verdict as caller-asserted", async () => {
		safeSpawnAsync.mockResolvedValue(notFoundResult);
		const checker = createAvailabilityChecker("faketool");

		expect(
			await checker.isAvailableAsync(
				path.join(os.tmpdir(), "pi-lens-does-not-exist-1500"),
			),
		).toBe(false);
		expect(decisions()[0]).toMatchObject({
			cause: "bad-cwd",
			classifiedBy: "caller",
		});
		// The workspace is gone; nothing here is evidence about the tool.
		expect(decisions()[0]?.evidence).toBeUndefined();
	});
});

describe("a superseded flight's record (#5595)", () => {
	// Recurrence (#5595 B1): a trust change starts a second flight over the
	// cwd's one entry. The replaced flight wrote nothing to the latch, but its
	// row still said `latched: true`, so a reader of the log saw its failure as
	// the durable state while the newer flight's success stood.
	it("logs the replaced flight's verdict as not latched", async () => {
		const { setProjectTrustState } =
			await import("../../clients/project-trust.js");
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-superseded-"));
		tempDirs.push(cwd);
		let reached: () => void = () => {};
		const olderSpawned = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let finishOlder: (result: unknown) => void = () => {};
		safeSpawnAsync.mockImplementationOnce(() => {
			reached();
			return new Promise((resolve) => {
				finishOlder = resolve;
			});
		});
		safeSpawnAsync.mockResolvedValueOnce({
			status: 0,
			stdout: "1.0",
			stderr: "",
			error: null,
		});
		const checker = createAvailabilityChecker("faketool");

		setProjectTrustState("untrusted");
		const older = checker.isAvailableAsync(cwd);
		await olderSpawned;
		setProjectTrustState("trusted");
		expect(await checker.isAvailableAsync(cwd)).toBe(true);
		finishOlder({ status: 2, stdout: "", stderr: "bad flag", error: null });
		await older;

		expect(
			decisions().map((row) => [row?.verdict, row?.outcome, row?.latched]),
		).toEqual([
			["available", "success", true],
			["unavailable", "non-installable", false],
		]);
	});
});

describe("a failed install is a recorded assertion, not a silent latch (#1500)", () => {
	it("records the install failure beside the missing verdict", async () => {
		safeSpawnAsync.mockResolvedValue(notFoundResult);
		ensureTool.mockResolvedValue(null);
		getInstallAttempt.mockReturnValue({
			outcome: "failed",
			reason: "download timed out",
			at: Date.now(),
		});
		const client = new FakeScanClient();

		expect(await client.ensureAvailable()).toBe(false);
		expect(ensureTool).toHaveBeenCalledWith("faketool");

		// Two rows: the probe that found nothing, then the assertion that followed
		// the failed repair. Before #1500 the second one did not exist at all.
		expect(decisions()).toHaveLength(2);
		expect(decisions()[0]).toMatchObject({
			outcome: "missing",
			cause: "not-found",
			classifiedBy: "probe",
			evidence: { errno: "ENOENT", spawnFailureKind: "tool-not-found" },
		});
		expect(decisions()[1]).toMatchObject({
			outcome: "missing",
			cause: "not-found",
			latched: true,
			classifiedBy: "caller",
			evidence: { install: "failed" },
		});
	});

	it("does not claim an install failed when none was attempted", async () => {
		// `ensureTool` answers the same empty result whether it tried and failed or
		// declined to try. Writing `install: "failed"` for both fabricates an
		// attempt — the review found exactly that on the trust-denied path.
		safeSpawnAsync.mockResolvedValue(notFoundResult);
		ensureTool.mockResolvedValue(null);
		getInstallAttempt.mockReturnValue({
			outcome: "declined",
			reason: "installation disabled by PI_LENS_DISABLE_TOOL_INSTALL=1",
			at: Date.now(),
		});

		expect(await new FakeScanClient().ensureAvailable()).toBe(false);
		expect(decisions()[1]).toMatchObject({
			classifiedBy: "caller",
			evidence: { install: "not-attempted" },
		});
	});

	it("records the installer's reason when an attempt did fail", async () => {
		safeSpawnAsync.mockResolvedValue(notFoundResult);
		ensureTool.mockResolvedValue(null);
		getInstallAttempt.mockReturnValue({
			outcome: "failed",
			reason: "release asset 404 for linux-arm64",
			at: Date.now(),
		});

		expect(await new FakeScanClient().ensureAvailable()).toBe(false);
		expect(decisions()[1]).toMatchObject({
			classifiedBy: "caller",
			evidence: {
				install: "failed",
				installReason: "release asset 404 for linux-arm64",
			},
		});
	});

	it("still refuses to install — or latch — on a timed-out probe", async () => {
		safeSpawnAsync.mockResolvedValue(timeoutResult);
		const client = new FakeScanClient();

		expect(await client.ensureAvailable()).toBe(false);
		expect(ensureTool).not.toHaveBeenCalled();
		expect(decisions()).toHaveLength(1);
		expect(decisions()[0]).toMatchObject({
			outcome: "transient",
			classifiedBy: "probe",
			latched: false,
		});
	});
});

/**
 * govulncheck writes its own durable-absence arms rather than going through
 * `ensureViaInstaller`, and the review found all three untested: reverting them
 * left 43 tests green. These cover each one, and each names the command its
 * evidence describes — `go` is not govulncheck, and a row that says otherwise is
 * the misreading the `command` field exists to prevent.
 */
describe("govulncheck's own durable-absence arms (#1500)", () => {
	async function govulncheck(): Promise<{
		ensureAvailable(): Promise<boolean>;
	}> {
		const { GovulncheckClient } =
			await import("../../clients/govulncheck-client.js");
		return new GovulncheckClient();
	}

	const goMissing = Object.assign(new Error("spawn go ENOENT"), {
		code: "ENOENT",
	});

	it("records the go preflight when go is not on PATH", async () => {
		safeSpawnAsync.mockImplementation(async (cmd: string) =>
			cmd === "go"
				? {
						stdout: "",
						stderr: "",
						status: null,
						error: goMissing,
						failure: "spawn",
						spawnFailure: { kind: "tool-not-found" },
					}
				: notFoundResult,
		);

		expect(await (await govulncheck()).ensureAvailable()).toBe(false);
		const last = decisions()[decisions().length - 1];
		expect(last).toMatchObject({
			tool: "govulncheck",
			outcome: "missing",
			classifiedBy: "caller",
			evidence: {
				command: "go",
				errno: "ENOENT",
				install: "not-attempted",
			},
		});
	});

	it("records a durable `go install` failure as an attempt that failed", async () => {
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) => {
			if (cmd !== "go") return notFoundResult;
			if (args[0] === "version")
				return { stdout: "go1.22", stderr: "", status: 0 };
			// `go install` ran and refused: module not found, compile error.
			return { stdout: "", stderr: "no required module provides", status: 1 };
		});

		expect(await (await govulncheck()).ensureAvailable()).toBe(false);
		const last = decisions()[decisions().length - 1];
		expect(last).toMatchObject({
			tool: "govulncheck",
			outcome: "missing",
			latched: true,
			classifiedBy: "caller",
			evidence: { command: "go install", status: 1, install: "failed" },
		});
	});

	it("records the install-succeeded-but-unlocatable arm instead of latching silently", async () => {
		// The third silent arm: `go install` succeeded, the binary is not on PATH
		// and not in $GOBIN/$GOPATH. Durable and actionable, and until now it went
		// quiet with no record — indistinguishable from a plain absence.
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) => {
			if (cmd === "go" && args[0] === "version") {
				return { stdout: "go1.22", stderr: "", status: 0 };
			}
			if (cmd === "go" && args[0] === "install") {
				return { stdout: "", stderr: "", status: 0 };
			}
			// Both the first probe and the post-install re-probe miss.
			return notFoundResult;
		});

		expect(await (await govulncheck()).ensureAvailable()).toBe(false);
		const last = decisions()[decisions().length - 1];
		expect(last).toMatchObject({
			tool: "govulncheck",
			outcome: "missing",
			latched: true,
			classifiedBy: "caller",
			evidence: { command: "govulncheck", install: "succeeded" },
		});
		expect(last?.evidence).toMatchObject({
			installReason: expect.stringContaining("GOBIN"),
		});
	});
});

/**
 * #1606 review F1 — the sweep that produced the `ensureViaInstaller` fix
 * grepped for `ensureTool(` call sites and missed govulncheck entirely: it
 * recovers via `go install`, not the shared installer, so it never showed up
 * in that grep. Its own success arms (reprobe-on-PATH after `go install`, and
 * the canonical $GOBIN/$GOPATH walk) set `available = true` after the initial
 * probe already latched an `unavailable` row — the identical one-sided-logging
 * shape, missed by enumerating call sites instead of known probeVersion
 * consumers.
 */
describe("govulncheck's compensating available rows (#1606)", () => {
	async function govulncheck(): Promise<{
		ensureAvailable(): Promise<boolean>;
	}> {
		const { GovulncheckClient } =
			await import("../../clients/govulncheck-client.js");
		return new GovulncheckClient();
	}

	it("emits a compensating row when the post-install reprobe finds it on PATH", async () => {
		let govulncheckCalls = 0;
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) => {
			if (cmd === "go" && args[0] === "version") {
				return { stdout: "go1.22", stderr: "", status: 0 };
			}
			if (cmd === "go" && args[0] === "install") {
				return { stdout: "", stderr: "", status: 0 };
			}
			if (cmd === "govulncheck") {
				govulncheckCalls += 1;
				// First call is the initial PATH probe (misses); the second is the
				// post-install reprobe (hits, now that `go install` put it on PATH).
				return govulncheckCalls === 1
					? notFoundResult
					: { stdout: "govulncheck v1.1.0", stderr: "", status: 0 };
			}
			return notFoundResult;
		});

		expect(await (await govulncheck()).ensureAvailable()).toBe(true);
		const rows = decisions();
		// Pre-fix: exactly one row (the initial probe's latched unavailable).
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			tool: "govulncheck",
			verdict: "unavailable",
			outcome: "missing",
			classifiedBy: "probe",
		});
		expect(rows[1]).toMatchObject({
			tool: "govulncheck",
			verdict: "available",
			outcome: "success",
			cause: "ok",
			classifiedBy: "caller",
			evidence: {
				install: "succeeded",
				binary: "govulncheck",
				source: "go-install",
			},
		});
	});

	it("emits a compensating row when the binary is found in $GOBIN", async () => {
		const gobin = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-gobin-"));
		const ext = process.platform === "win32" ? ".exe" : "";
		const binaryPath = path.join(gobin, `govulncheck${ext}`);
		const prevGobin = process.env.GOBIN;
		process.env.GOBIN = gobin;
		// The copy's folder is judged, and no answer is a refusal (#6533).
		(await import("../../clients/project-trust.js")).setProjectTrustState(
			"trusted",
		);
		try {
			safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) => {
				if (cmd === "go" && args[0] === "version") {
					return { stdout: "go1.22", stderr: "", status: 0 };
				}
				if (cmd === "go" && args[0] === "install") {
					fs.writeFileSync(binaryPath, "");
					return { stdout: "", stderr: "", status: 0 };
				}
				// Both the initial probe and the post-install reprobe miss on PATH;
				// only the $GOBIN filesystem walk finds it.
				return notFoundResult;
			});

			expect(await (await govulncheck()).ensureAvailable()).toBe(true);
			const rows = decisions();
			// Pre-fix: exactly one row (the initial probe's latched unavailable).
			expect(rows).toHaveLength(2);
			expect(rows[0]).toMatchObject({
				tool: "govulncheck",
				verdict: "unavailable",
				outcome: "missing",
				classifiedBy: "probe",
			});
			expect(rows[1]).toMatchObject({
				tool: "govulncheck",
				verdict: "available",
				outcome: "success",
				cause: "ok",
				classifiedBy: "caller",
				evidence: {
					install: "succeeded",
					binary: `govulncheck${ext}`,
					source: "go-install",
				},
			});
		} finally {
			process.env.GOBIN = prevGobin;
			fs.rmSync(gobin, { recursive: true, force: true });
		}
	});
});

/**
 * #6118 — the first-use probe budget: a cold first `--version` spawn gets a
 * stated larger budget than the warm 5 s one.
 *
 * Recurrence (run 48778726118, tool-smoke-windows-notify-inputs): the cold
 * first `helm version --short` spawn took 5268 ms and read
 * `availability_decision outcome=transient cause=probe-timeout
 * durationMs=5268 budgetMs=5000`, so helm-lint read
 * `failed(unavailable: helm unavailable (transient))` on the first edit; the
 * same command took 1.6 s then 0.2 s by hand. A fixed budget sized for a warm
 * host decided a cold first use.
 *
 * The first-use signal is the availability latch itself: `getOutcome() ===
 * null` at flight start — the latch has never recorded. An explicit caller
 * `probeTimeout` is never clobbered, a transient verdict's cooldown retries
 * keep the warm budget, and a typed ENOENT still reads `missing` at once.
 */

/**
 * #6118: the stated first-use probe budget. The observed cold floor is 5268 ms
 * (helm, run 48778726118); 8 s is ~1.5x it, paid once per (cwd, tool), and
 * only when the latch has never recorded. The ceiling stays below the 10 s
 * blocking edit wall (`HOOK_WALL_BUDGET_MS.tool_result_edit`): a probe that
 * outlives the wall is abandoned before its verdict renders, so the host
 * reads the bare write result instead of an honest skip (the real-harness
 * hang test reds above it). Pinned here as a literal so moving the constant
 * re-arms this test.
 */
const FIRST_USE_PROBE_BUDGET_MS = 8_000;
const WARM_PROBE_BUDGET_MS = 5_000;

const successResult = { stdout: "v3.14.0", stderr: "", status: 0 };

/** The `timeout` option the production code handed the probe spawn. */
const probeTimeoutArg = (callIndex = 0): number | undefined => {
	const call = safeSpawnAsync.mock.calls[callIndex];
	return call?.[2]?.timeout;
};

describe("first-use probe budget (#6118)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("gives a never-probed tool the first-use budget, in the spawn and the record", async () => {
		// #6130 R2: the enforced timeout is `deadlineAt - Date.now()` across two
		// Date.now() calls, so a real-clock millisecond tick between them makes
		// the correct value 7999 (CI job 151038894473 hit it at this head).
		// Freeze Date as the neighbouring deadline tests do: both draws then
		// read the same constant and the exact assertion cannot race.
		vi.useFakeTimers({ toFake: ["Date"] });
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-first-use-"));
		tempDirs.push(cwd);
		safeSpawnAsync.mockResolvedValue(successResult);
		const checker = createAvailabilityChecker("faketool");

		expect(await checker.isAvailableAsync(cwd)).toBe(true);
		// The budget is what the spawn layer enforces, so the captured spawn
		// option is the observable: on the warm-sized 5 s budget the cold helm
		// spawn (5268 ms) could never finish inside it.
		expect(probeTimeoutArg()).toBe(FIRST_USE_PROBE_BUDGET_MS);
		expect(decisions()[0]).toMatchObject({
			tool: "faketool",
			outcome: "success",
			budgetMs: FIRST_USE_PROBE_BUDGET_MS,
		});
	});

	it("keeps the warm budget on a cooldown retry after a transient timeout", async () => {
		vi.useFakeTimers();
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-first-use-"));
		tempDirs.push(cwd);
		safeSpawnAsync.mockResolvedValueOnce(timeoutResult);
		const checker = createAvailabilityChecker("faketool");

		expect(await checker.isAvailableAsync(cwd)).toBe(false);
		expect(decisions()[0]).toMatchObject({
			outcome: "transient",
			cause: "probe-timeout",
		});
		// The first flight carries the first-use budget even though it timed
		// out: the retry ladder, not the budget, owns what happens next.
		expect(probeTimeoutArg(0)).toBe(FIRST_USE_PROBE_BUDGET_MS);

		// Past the stated cooldown, the retry is not a first use: the latch
		// holds `transient`, so the probe keeps the warm budget.
		const retryAfterMs = decisions()[0]?.retryAfterMs as number;
		expect(retryAfterMs).toBeGreaterThan(0);
		await vi.advanceTimersByTimeAsync(retryAfterMs + 1);
		safeSpawnAsync.mockResolvedValue(successResult);

		expect(await checker.isAvailableAsync(cwd)).toBe(true);
		expect(probeTimeoutArg(1)).toBe(WARM_PROBE_BUDGET_MS);
	});

	it("does not clobber an explicit caller probe budget on first use", async () => {
		// #6130 R2: same real-clock race as the first-use test above; freeze Date.
		vi.useFakeTimers({ toFake: ["Date"] });
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-first-use-"));
		tempDirs.push(cwd);
		safeSpawnAsync.mockResolvedValue(successResult);
		const checker = createAvailabilityChecker("faketool", "", ["--version"], {
			probeTimeout: 2500,
		});

		expect(await checker.isAvailableAsync(cwd)).toBe(true);
		expect(probeTimeoutArg()).toBe(2500);
		expect(decisions()[0]).toMatchObject({ budgetMs: 2500 });
	});

	it("reads a typed ENOENT as missing at once on first use", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-first-use-"));
		tempDirs.push(cwd);
		safeSpawnAsync.mockResolvedValue(notFoundResult);
		const checker = createAvailabilityChecker("faketool");

		expect(await checker.isAvailableAsync(cwd)).toBe(false);
		// Missing stays a latching verdict with no cooldown ladder: the budget
		// is a ceiling on a slow spawn, and an ENOENT spawn spends none of it.
		expect(decisions()[0]).toMatchObject({
			outcome: "missing",
			cause: "not-found",
		});
		expect(decisions()[0]?.retryAfterMs).toBeUndefined();
		expect(checker.getOutcome(cwd)).toBe("missing");
	});

	it("draws checker fallback rungs down from one outer deadline", async () => {
		// Recurrence #6130 F3/Da4mA: the checker ladder must not give a
		// second rung another full first-use allowance.
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const cwd = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-checker-deadline-"),
			);
			tempDirs.push(cwd);
			const localBin = path.join(cwd, "node_modules", ".bin");
			fs.mkdirSync(localBin, { recursive: true });
			fs.writeFileSync(path.join(localBin, "fallback-tool"), "#!/bin/sh\n");
			(await import("../../clients/project-trust.js")).setProjectTrustState(
				"trusted",
			);
			safeSpawnAsync.mockImplementation(async () => {
				if (safeSpawnAsync.mock.calls.length === 1) {
					vi.setSystemTime(new Date(Date.now() + 3_000));
				}
				return notFoundResult;
			});
			const checker = createAvailabilityChecker(
				"fallback-tool",
				"",
				["--version"],
				{ projectBinDirs: ["node_modules/.bin"] },
			);

			expect(await checker.isAvailableAsync(cwd)).toBe(false);
			expect(safeSpawnAsync.mock.calls.map((call) => call[2]?.timeout)).toEqual(
				[FIRST_USE_PROBE_BUDGET_MS, 5_000],
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("the joining checker records the flight-owned budget, not its own", async () => {
		// Recurrence #6130 F1: the shared version-probe flight is keyed without
		// the selected budget, so a joiner used to record the budget IT selected
		// while the flight enforced the owner's. The flight owns its budget: the
		// joiner's record names what the flight enforced.
		// #6130 R2: the spawn-timeout assertion below spans two Date.now() calls;
		// freeze Date so a real-clock tick between them cannot shift the value.
		vi.useFakeTimers({ toFake: ["Date"] });
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-flight-budget-"),
		);
		tempDirs.push(cwd);
		let releaseSpawn!: (value: typeof successResult) => void;
		let admitSpawn!: () => void;
		let bAtSeam!: () => void;
		const spawnAdmitted = new Promise<void>((resolve) => {
			admitSpawn = resolve;
		});
		const bAtProbeSeam = new Promise<void>((resolve) => {
			bAtSeam = resolve;
		});
		safeSpawnAsync.mockImplementation(async () => {
			admitSpawn();
			return new Promise((resolve) => {
				releaseSpawn = resolve;
			});
		});
		const owner = createAvailabilityChecker("faketool");
		const joiner = createAvailabilityChecker("faketool", "", ["--version"], {
			probeTimeout: 2500,
			// The production seam's own pre-probe await: it parks the joiner's
			// chain at a point this test can observe, so the release order below
			// is event-driven, never a turn count.
			environment: async () => {
				bAtSeam();
				return {};
			},
		});

		const ownerAnswer = owner.isAvailableAsync(cwd);
		await spawnAdmitted; // The owner's flight is open; its spawn holds it.
		const joinerAnswer = joiner.isAvailableAsync(cwd);
		await bAtProbeSeam; // The joiner passed resolution; it is at the seam.
		// Drain the joiner's join microtasks: with the flight still held, the
		// joiner reaches the shared flight and parks on it. A key divergence
		// would spawn a second probe instead.
		await new Promise((resolve) => setImmediate(resolve));
		expect(safeSpawnAsync).toHaveBeenCalledTimes(1);
		releaseSpawn(successResult);
		expect(await ownerAnswer).toBe(true);
		expect(await joinerAnswer).toBe(true);
		// One flight, one spawn: the fix makes the flight own its budget, it
		// does not fragment the sharing.
		expect(safeSpawnAsync).toHaveBeenCalledTimes(1);
		expect(probeTimeoutArg(0)).toBe(FIRST_USE_PROBE_BUDGET_MS);
		const rows = decisions();
		expect(rows).toHaveLength(2);
		// Both records carry the budget the flight enforced: the owner's first-use
		// 8 s for the owner AND the joiner — not the joiner's own 2.5 s selection.
		expect(
			rows
				.map((row) => [row?.classifiedBy, row?.budgetMs])
				.sort(([a], [b]) => (a as string).localeCompare(b as string)),
		).toEqual([
			["joined", FIRST_USE_PROBE_BUDGET_MS],
			["probe", FIRST_USE_PROBE_BUDGET_MS],
		]);
	});
});

/**
 * #6118 round 2: the toolchain PATH sweep (the Go/Rust toolchain resolution)
 * carried the same cold-vs-warm defect as the version probe — every candidate
 * probe ran under the client's fixed warm budget (3 s in go-client and
 * rust-client). The first-use ceiling is wall-bound for the same reason as
 * the version-probe budget: the sweep runs inside the 10 s blocking edit
 * wall, and a budget that outlives the wall is abandoned before any verdict
 * renders, so the host reads the bare write result with no skip reason.
 * Pinned as a literal so moving the constant re-arms these cases.
 */
const FIRST_USE_TOOLCHAIN_BUDGET_MS = 8_000;

describe("first-use toolchain probe budget (#6118)", () => {
	const toolchainConfig = (tool: string) => ({
		tool,
		label: tool,
		windowsPaths: [`${tool}-bare`],
		unixPaths: [`${tool}-bare`],
		probeArgs: ["version"],
		budgetMs: 3_000,
		log: () => {},
	});

	const successResult = {
		stdout: "v1.2.3",
		stderr: "",
		status: 0,
		error: undefined,
	};

	it("gives a never-probed toolchain the first-use budget, in the spawn and the record", async () => {
		// #6130 R2: the enforced timeout is `deadlineAt - Date.now()` across two
		// Date.now() calls in the sweep; freeze Date as the neighbouring deadline
		// tests do so a real-clock millisecond tick cannot shift the value.
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			safeSpawnAsync.mockResolvedValue(successResult);
			const availability = createToolchainAvailability(
				toolchainConfig("faketoolchain-first-use"),
			);

			expect(await availability.isAvailable()).toBe(true);
			expect(safeSpawnAsync.mock.calls[0]?.[2]?.timeout).toBe(
				FIRST_USE_TOOLCHAIN_BUDGET_MS,
			);
			expect(decisions()[0]).toMatchObject({
				tool: "faketoolchain-first-use",
				outcome: "success",
				budgetMs: FIRST_USE_TOOLCHAIN_BUDGET_MS,
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the warm budget on a retry after a transient timeout", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			safeSpawnAsync.mockResolvedValueOnce(timeoutResult);
			const availability = createToolchainAvailability(
				toolchainConfig("faketoolchain-retry"),
			);
			expect(await availability.isAvailable()).toBe(false);
			expect(safeSpawnAsync.mock.calls[0]?.[2]?.timeout).toBe(
				FIRST_USE_TOOLCHAIN_BUDGET_MS,
			);
			expect(decisions()[0]).toMatchObject({
				outcome: "transient",
				cause: "probe-timeout",
			});

			// Past the stated cooldown the retry is not a first use: the latch
			// holds `transient`, so the sweep keeps the client's warm budget.
			vi.setSystemTime(new Date(Date.now() + TRANSIENT_BASE_COOLDOWN_MS + 1));
			safeSpawnAsync.mockResolvedValue(successResult);

			expect(await availability.isAvailable()).toBe(true);
			expect(safeSpawnAsync.mock.calls[1]?.[2]?.timeout).toBe(3_000);
			expect(decisions()[1]).toMatchObject({
				outcome: "success",
				budgetMs: 3_000,
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("reads a genuinely absent toolchain as missing at once on first use", async () => {
		safeSpawnAsync.mockResolvedValue(notFoundResult);
		const availability = createToolchainAvailability(
			toolchainConfig("faketoolchain-missing"),
		);

		expect(await availability.isAvailable()).toBe(false);
		// The budget is a ceiling on a slow spawn; an ENOENT spends none of it.
		expect(decisions()[0]).toMatchObject({
			outcome: "missing",
			cause: "not-found",
			budgetMs: FIRST_USE_TOOLCHAIN_BUDGET_MS,
		});
	});

	it("does not re-probe a memoized toolchain path", async () => {
		safeSpawnAsync.mockResolvedValue(successResult);
		const availability = createToolchainAvailability(
			toolchainConfig("faketoolchain-memo"),
		);

		expect(await availability.isAvailable()).toBe(true);
		expect(await availability.findPath()).toBe("faketoolchain-memo-bare");
		// The memo answers the second call; the budget is a ceiling on the
		// spawn, not a per-call wait.
		expect(safeSpawnAsync).toHaveBeenCalledTimes(1);
	});

	it("records the enforced first-use budget when isAvailable follows a memoized findPath", async () => {
		// Recurrence #6130 R1: the production order (go-vet, then the session
		// summary) is findPath()-then-isAvailable(). The second call answers from
		// the memo and probes nothing, but its decision record must still name
		// the budget the ESTABLISHING sweep enforced — the 8 s first-use
		// ceiling — not the warm config default no sweep ever ran under.
		safeSpawnAsync.mockResolvedValue(successResult);
		const availability = createToolchainAvailability(
			toolchainConfig("faketoolchain-memo-record"),
		);

		expect(await availability.findPath()).toBe(
			"faketoolchain-memo-record-bare",
		);
		expect(await availability.isAvailable()).toBe(true);
		// One sweep, one record: the memo answers the second call.
		expect(safeSpawnAsync).toHaveBeenCalledTimes(1);
		expect(decisions()[0]).toMatchObject({
			tool: "faketoolchain-memo-record",
			outcome: "success",
			budgetMs: FIRST_USE_TOOLCHAIN_BUDGET_MS,
		});
	});

	it("records the enforced first-use budget after a reset", async () => {
		// Recurrence #6130 F2: a superseded first-use sweep still reports the
		// budget it enforced, rather than the warm config default.
		let release!: (value: typeof successResult) => void;
		safeSpawnAsync.mockReturnValueOnce(
			new Promise((resolve) => {
				release = resolve;
			}),
		);
		const availability = createToolchainAvailability(
			toolchainConfig("faketoolchain-reset-budget"),
		);
		const inFlight = availability.isAvailable();
		availability.reset();
		release(successResult);
		await expect(inFlight).resolves.toBe(true);
		expect(decisions()[0]).toMatchObject({
			tool: "faketoolchain-reset-budget",
			budgetMs: FIRST_USE_TOOLCHAIN_BUDGET_MS,
		});
	});

	it("draws fallback probes down from one first-use deadline", async () => {
		// Recurrence #6130 F3/Da4mA: a fallback candidate must not receive a
		// fresh full allowance after the first candidate consumes part of it.
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			safeSpawnAsync.mockImplementation(async () => {
				if (safeSpawnAsync.mock.calls.length === 1) {
					vi.setSystemTime(new Date(Date.now() + 3_000));
				}
				return timeoutResult;
			});
			const availability = createToolchainAvailability({
				...toolchainConfig("faketoolchain-fallback-budget"),
				unixPaths: ["first-candidate", "second-candidate"],
				windowsPaths: ["first-candidate", "second-candidate"],
			});

			expect(await availability.isAvailable()).toBe(false);
			expect(safeSpawnAsync.mock.calls[0]?.[2]?.timeout).toBe(
				FIRST_USE_TOOLCHAIN_BUDGET_MS,
			);
			expect(safeSpawnAsync.mock.calls[1]?.[2]?.timeout).toBe(5_000);
		} finally {
			vi.useRealTimers();
		}
	});
});

/**
 * #6533 — a `govulncheck` that `go install` had written to `~/go/bin`, off
 * `PATH`, was installed again by every process, and lost when offline.
 */
describe("govulncheck reuses a copy in Go's install dirs (#6533)", () => {
	const ext = process.platform === "win32" ? ".exe" : "";
	const ok = { stdout: "govulncheck v1.1.0", stderr: "", status: 0 };
	let gobin: string;
	let gopathBin: string;
	let restoreEnv: () => void;

	beforeEach(async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-go-reuse-"));
		tempDirs.push(root);
		gobin = path.join(root, "gobin");
		gopathBin = path.join(root, "gopath", "bin");
		fs.mkdirSync(gobin);
		fs.mkdirSync(gopathBin, { recursive: true });
		restoreEnv = withEnv({
			GOBIN: undefined,
			GOPATH: path.join(root, "gopath"),
			PI_CODING_AGENT_DIR: path.join(root, "agent"),
		});
		// A copy starts only where pi lets its folder run code: pi's own store
		// and settings answer, and the fixture says no folder has pi resources.
		const trust = await import("../../clients/project-trust.js");
		trust.setProjectTrustState("trusted");
		trust.setHostProjectTrustLoader(async () => ({
			...((await import("@earendil-works/pi-coding-agent")) as object),
			hasTrustRequiringProjectResources: () => false,
		}));
	});
	afterEach(async () => {
		restoreEnv();
		(await import("../../clients/project-trust.js")).setHostProjectTrustLoader(
			undefined,
		);
	});

	const plant = (dir: string): string => {
		const copy = path.join(dir, `govulncheck${ext}`);
		fs.writeFileSync(copy, "");
		return copy;
	};
	/** PATH has no govulncheck; `copies` maps a file to what running it says. */
	const host = (copies: Record<string, unknown>) =>
		safeSpawnAsync.mockImplementation(async (cmd: string) => {
			if (cmd === "go") return { stdout: "", stderr: "", status: 0 };
			return copies[cmd] ?? notFoundResult;
		});
	const installs = () =>
		safeSpawnAsync.mock.calls.filter((c) => c[1]?.[0] === "install").length;
	const client = async () =>
		new (
			await import("../../clients/govulncheck-client.js")
		).GovulncheckClient();

	it.each([
		["kill switch", "1", "trusted"],
		["untrusted project", "0", "untrusted"],
		["neither", "0", "trusted"],
	] as const)(
		"runs the copy without installing (%s)",
		async (_name, disabled, trust) => {
			const { setProjectTrustState } =
				await import("../../clients/project-trust.js");
			setProjectTrustState(trust);
			const restore = withEnv({ PI_LENS_DISABLE_TOOL_INSTALL: disabled });
			const copy = plant(gopathBin);
			host({ [copy]: ok });
			try {
				expect(await (await client()).ensureAvailable()).toBe(true);
			} finally {
				restore();
			}
			expect(installs()).toBe(0);
			expect(safeSpawnAsync.mock.calls.map((c) => c[0])).toEqual([
				"govulncheck",
				copy,
			]);
			expect(decisions().at(-1)).toMatchObject({
				tool: "govulncheck",
				verdict: "available",
				evidence: { source: "go-install" },
			});
		},
	);

	it("treats a timed-out copy as unknown, not absent", async () => {
		host({ [plant(gopathBin)]: timeoutResult });

		const c = await client();
		expect(await c.ensureAvailable()).toBe(false);
		expect(installs()).toBe(0);
		expect(c.getAvailabilityVerdict().outcome).toBe("transient");
	});

	it("reinstalls over a copy that does not run", async () => {
		const copy = plant(gopathBin);
		host({ [copy]: { stdout: "", stderr: "exec format error", status: 126 } });

		await (await client()).ensureAvailable();
		expect(installs()).toBe(1);
	});

	it("installs nothing extra when no copy exists", async () => {
		host({});

		await (await client()).ensureAvailable();
		expect(safeSpawnAsync.mock.calls.map((c) => c[0])).toEqual([
			"govulncheck",
			"go",
			"go",
			"govulncheck",
		]);
	});

	// The lookup's first candidate is the bare name, which `existsSync` reads
	// against the working directory.
	it("does not take a file in the working directory for an installed copy", async () => {
		plant(gobin);
		const previous = process.cwd();
		process.chdir(gobin);
		host({});
		try {
			expect(await (await client()).ensureAvailable()).toBe(false);
		} finally {
			process.chdir(previous);
		}
	});

	it("prefers $GOBIN over $GOPATH/bin", async () => {
		const restore = withEnv({ GOBIN: gobin });
		const first = plant(gobin);
		host({ [first]: ok, [plant(gopathBin)]: ok });
		try {
			expect(await (await client()).ensureAvailable()).toBe(true);
		} finally {
			restore();
		}
		expect(safeSpawnAsync.mock.calls.map((c) => c[0])).toEqual([
			"govulncheck",
			first,
		]);
	});

	// Recurrence: one slow copy in $GOBIN hid a working one in $GOPATH/bin for
	// the whole cooldown (#6533).
	it.each([
		["runs a working copy behind a slow one", true],
		["does not install after a slow copy and a broken one", false],
	] as const)("%s", async (_name, works) => {
		const restore = withEnv({
			GOBIN: gobin,
			PI_LENS_DISABLE_TOOL_INSTALL: "0",
		});
		const slow = plant(gobin);
		const second = plant(gopathBin);
		host({ [slow]: timeoutResult, ...(works && { [second]: ok }) });
		const probed = await client();
		try {
			expect(await probed.ensureAvailable()).toBe(works);
		} finally {
			restore();
		}
		expect(safeSpawnAsync.mock.calls.map((c) => c[0])).toEqual([
			"govulncheck",
			slow,
			second,
		]);
		// The slow copy's retry stands: a broken copy is not a durable absence.
		if (!works)
			expect(probed.getAvailabilityVerdict().outcome).toBe("transient");
	});

	it("does not join a copy's probe to another client's PATH probe", async () => {
		const copy = plant(gopathBin);
		const gate = () => {
			let open: (value?: unknown) => void = () => {};
			const wait = new Promise((resolve) => {
				open = resolve;
			});
			return { open, wait };
		};
		const copyProbed = gate();
		const secondPathProbe = gate();
		const answer = gate();
		let pathProbes = 0;
		safeSpawnAsync.mockImplementation(async (cmd: string) => {
			if (cmd === copy) {
				copyProbed.open();
				return answer.wait;
			}
			if (++pathProbes === 2) secondPathProbe.open();
			return notFoundResult;
		});
		const first = (await client()).ensureAvailable();
		await copyProbed.wait;
		const second = (await client()).ensureAvailable();
		// A second client joining the copy's flight never spawns this probe.
		await secondPathProbe.wait;
		answer.open(ok);
		expect(await Promise.all([first, second])).toEqual([true, true]);
	});
});
