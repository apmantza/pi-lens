/**
 * #5410: one tool-binary resolver. Two audit probes, run through the real
 * dispatch entry (`dispatchForFile`) and the real runners, the real checker,
 * the real trust seam and the real latency sink. Only the child process
 * (`safe-spawn`) is doubled; installs stay off through the suite's
 * `PI_LENS_DISABLE_TOOL_INSTALL` default.
 *
 * Recurrences pinned:
 * - run-e: yamllint asked its checker, then probed again through
 *   `resolveToolCommandWithInstallFallback`, which kept no memo, so three
 *   dispatches of a yamllint whose `--version` exits 1 spawned the probe 4
 *   times behind 1 decision row.
 * - run-b: the checker cached "missing" per cwd and ignored trust, so a
 *   project venv ruff refused while the project was untrusted stayed skipped
 *   for the rest of the session after pi trusted the project.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	RunnerRegistry,
	clearCoverageNoticeState,
	clearLatencyReports,
	createDispatchContext,
	dispatchForFile,
} from "../../../clients/dispatch/dispatcher.js";
import { registeredBackgroundWriteDrainsForTests } from "../../../clients/background-write-drains.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import {
	createAvailabilityChecker,
	resetDispatchAvailabilityState,
	resolveToolCommandWithInstallFallback,
} from "../../../clients/dispatch/runners/utils/runner-helpers.js";
import {
	noteSpawnTimeout,
	resetSpawnTimeoutCooldowns,
} from "../../../clients/spawn-timeout-cooldown.js";
import { getVerifiedToolPath } from "../../../clients/verified-tool-path.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../../../clients/latency-logger.js";
import {
	findLocalBinAt,
	findLocalBinUpwards,
	findNodeToolBinary,
} from "../../../clients/package-manager.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { setupTestEnvironment } from "../test-utils.js";

const { safeSpawnAsync, spawnCalls } = vi.hoisted(() => {
	const spawnCalls: Array<{ cmd: string; args: readonly string[] }> = [];
	const safeSpawnAsync = vi.fn(
		async (cmd: string, args: readonly string[] = []) => {
			spawnCalls.push({ cmd: String(cmd), args });
			const fs = await import("node:fs");
			const path = await import("node:path");
			const exts =
				process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
			const base = path.basename(cmd).replace(/\.(?:exe|cmd|bat)$/i, "");
			const onDisk = path.isAbsolute(cmd)
				? fs.existsSync(cmd)
				: (process.env.PATH ?? "")
						.split(path.delimiter)
						.some(
							(dir) =>
								dir &&
								exts.some((ext) =>
									fs.existsSync(path.join(dir, String(cmd) + ext)),
								),
						);
			if (!onDisk) {
				return {
					error: new Error(`spawn ${cmd} ENOENT`),
					status: null,
					stdout: "",
					stderr: "",
					spawnFailure: { kind: "tool-not-found" },
				};
			}
			// A project venv mypy whose interpreter is gone (exit 126, as a
			// stale `.venv` shebang gives) beside a working PATH mypy.
			if (base === "mypy" && cmd.includes(`${path.sep}.venv${path.sep}`)) {
				if (process.env.PI_LENS_5410_VENV_TIMEOUT === "1") {
					return {
						error: new Error("timed out"),
						status: null,
						stdout: "",
						stderr: "",
						failure: "timeout",
						spawnFailure: { kind: "timeout" },
					};
				}
				return {
					error: null,
					status: 126,
					stdout: "",
					stderr: "bad interpreter\n",
				};
			}
			// A yamllint whose interpreter is broken: present, rejects `--version`.
			if (base === "yamllint") {
				return { error: null, status: 1, stdout: "", stderr: "Traceback\n" };
			}
			if (args.includes("--version")) {
				return { error: null, status: 0, stdout: "ruff 0.6.0\n", stderr: "" };
			}
			return { error: null, status: 0, stdout: "[]", stderr: "" };
		},
	);
	return { safeSpawnAsync, spawnCalls };
});
vi.mock("../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/safe-spawn.js")>()),
	safeSpawnAsync,
}));
function makeCtx(file: string, root: string) {
	return createDispatchContext(
		file,
		root,
		{ getFlag: () => false },
		new FactStore(),
	);
}

async function decisionRows(tool: string) {
	await flushLatencyLog();
	const logPath = getLatencyLogPath();
	if (!fs.existsSync(logPath)) return [];
	return fs
		.readFileSync(logPath, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.filter(
			(row) =>
				row.phase === "availability_decision" && row.metadata?.tool === tool,
		);
}

const toolFilePath = (dir: string, name: string): string =>
	path.join(dir, process.platform === "win32" ? `${name}.exe` : name);
const toolBaseName = (cmd: string): string =>
	path.basename(cmd).replace(/\.(?:exe|cmd|bat)$/i, "");

describe("#5410 one tool-binary resolver through the real dispatcher", () => {
	let pathEnv: ReturnType<typeof setupTestEnvironment>;
	let project: ReturnType<typeof setupTestEnvironment>;
	beforeEach(() => {
		pathEnv = setupTestEnvironment("pi-lens-5410-path-");
		project = setupTestEnvironment("pi-lens-5410-app-");
		vi.stubEnv("PATH", pathEnv.tmpDir);
		resetDispatchAvailabilityState();
		resetSpawnTimeoutCooldowns();
		spawnCalls.length = 0;
		safeSpawnAsync.mockClear();
		clearCoverageNoticeState();
		clearLatencyReports();
	});
	afterEach(() => {
		pathEnv.cleanup();
		project.cleanup();
		resetProjectTrust();
		resetDispatchAvailabilityState();
		resetSpawnTimeoutCooldowns();
		vi.unstubAllEnvs();
	});

	// #6670: the installer verified this PATH command once; the runner takes
	// that verdict and does not probe the same binary a second time.
	it("takes the installer's verified PATH verdict instead of probing helm twice", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const helm = toolFilePath(pathEnv.tmpDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		const installer = await import("../../../clients/installer/index.js");
		installer.resetResolvedPathCache();
		try {
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const installerProbes = spawnCalls.filter(
				(call) =>
					toolBaseName(call.cmd) === "helm" && call.args.includes("version"),
			);
			expect(installerProbes).toHaveLength(1);
			// The installer probes the exact file the spawn resolves, not the
			// bare name through a second resolver.
			expect(installerProbes[0].cmd).toBe(helm);

			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBe("helm");
			expect(
				spawnCalls.filter(
					(call) =>
						toolBaseName(call.cmd) === "helm" && call.args.includes("version"),
				),
			).toHaveLength(1);
		} finally {
			installer.resetResolvedPathCache();
		}
	});

	it("probes a PATH candidate whose installer check timed out once, as before (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const helm = toolFilePath(pathEnv.tmpDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		const installer = await import("../../../clients/installer/index.js");
		installer.resetResolvedPathCache();
		safeSpawnAsync.mockResolvedValueOnce({
			error: new Error("timed out"),
			status: null,
			stdout: "",
			stderr: "",
			failure: "timeout",
			spawnFailure: { kind: "timeout" },
		} as never);
		try {
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBe("helm");
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure + 1);
		} finally {
			installer.resetResolvedPathCache();
		}
	});

	it("probes PATH again when PATH changes behind an unchanged bare name (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const helm = toolFilePath(pathEnv.tmpDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		const extra = path.join(pathEnv.tmpDir, "empty-bin");
		fs.mkdirSync(extra);
		const installer = await import("../../../clients/installer/index.js");
		installer.resetResolvedPathCache();
		try {
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			vi.stubEnv("PATH", `${pathEnv.tmpDir}${path.delimiter}${extra}`);
			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBe("helm");
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure + 1);
		} finally {
			installer.resetResolvedPathCache();
		}
	});

	it("probes PATH again when project trust changes after the verdict (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const helm = toolFilePath(pathEnv.tmpDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		const installer = await import("../../../clients/installer/index.js");
		installer.resetResolvedPathCache();
		setProjectTrustState("trusted");
		try {
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			setProjectTrustState("untrusted");
			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBe("helm");
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure + 1);
		} finally {
			installer.resetResolvedPathCache();
		}
	});

	it("probes PATH again when the verified file is replaced on an unchanged PATH (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const helm = toolFilePath(pathEnv.tmpDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		const installer = await import("../../../clients/installer/index.js");
		installer.resetResolvedPathCache();
		try {
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n# replaced\n");
			fs.chmodSync(helm, 0o755);
			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBe("helm");
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure + 1);
		} finally {
			installer.resetResolvedPathCache();
		}
	});

	it("probes PATH again when an earlier PATH file starts shadowing the verified one (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const shadowDir = path.join(pathEnv.tmpDir, "shadow");
		const realDir = path.join(pathEnv.tmpDir, "real");
		fs.mkdirSync(shadowDir);
		fs.mkdirSync(realDir);
		const helm = toolFilePath(realDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		vi.stubEnv("PATH", `${shadowDir}${path.delimiter}${realDir}`);
		const installer = await import("../../../clients/installer/index.js");
		installer.resetResolvedPathCache();
		try {
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			fs.writeFileSync(toolFilePath(shadowDir, "helm"), "#!/bin/sh\nexit 0\n");
			fs.chmodSync(toolFilePath(shadowDir, "helm"), 0o755);
			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBe("helm");
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure + 1);
		} finally {
			installer.resetResolvedPathCache();
		}
	});

	// #6670 round 4: a probe-cache hit is a remembered path, not a passed
	// check. A stalled installer probe leaves a transient entry; the next
	// ensure served from that entry must not publish a verdict, so the runner
	// still probes once and reports a broken tool unavailable, as master does.
	it("probes a broken PATH tool after a stalled probe is served from the disk cache (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const helm = toolFilePath(pathEnv.tmpDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		const decoy = setupTestEnvironment("pi-lens-5410-decoy-");
		fs.writeFileSync(path.join(decoy.tmpDir, "helm"), "#!/bin/sh\nexit 0\n");
		const originalCwd = process.cwd();
		process.chdir(decoy.tmpDir);
		const installer = await import("../../../clients/installer/index.js");
		const original = safeSpawnAsync.getMockImplementation();
		installer.resetProbeCacheStateForTesting();
		try {
			let helmProbes = 0;
			safeSpawnAsync.mockImplementation(
				async (cmd: string, args: readonly string[] = []) => {
					if (toolBaseName(String(cmd)) === "helm") {
						helmProbes += 1;
						if (helmProbes === 1) {
							return {
								error: new Error("timed out"),
								status: null,
								stdout: "",
								stderr: "",
								failure: "timeout",
								spawnFailure: { kind: "timeout" },
							} as never;
						}
						return {
							error: null,
							status: 1,
							stdout: "",
							stderr: "broken\n",
						} as never;
					}
					return original!(cmd, args);
				},
			);
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const settle = registeredBackgroundWriteDrainsForTests().find(
				({ drain }) => drain.name === "settleProbeCacheForTests",
			);
			expect(settle).toBeDefined();
			if (!settle) throw new Error("installer probe-cache drain missing");
			expect(await settle.drain()).toBeUndefined();
			// Drop the in-memory layer so the second ensure reads the entry on disk.
			installer.resetProbeCacheStateForTesting();
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBeNull();
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure + 1);
		} finally {
			if (original) safeSpawnAsync.mockImplementation(original);
			process.chdir(originalCwd);
			decoy.cleanup();
			installer.resetProbeCacheStateForTesting();
			installer.resetResolvedPathCache();
		}
	});

	// #6670 round 3 A: a reused verdict never outranks a refusal the checker
	// would have given. A command cooling down after a runtime timeout is
	// refused before any probe, so it must be refused before reuse too.
	it("refuses a reused PATH verdict while the command is in spawn-timeout cooldown (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const helm = toolFilePath(pathEnv.tmpDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		const installer = await import("../../../clients/installer/index.js");
		installer.resetResolvedPathCache();
		resetSpawnTimeoutCooldowns();
		try {
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			noteSpawnTimeout({
				tool: "helm",
				command: "helm",
				phase: "availability",
			});
			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBeNull();
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure);
		} finally {
			resetSpawnTimeoutCooldowns();
			installer.resetResolvedPathCache();
		}
	});

	// #6670 round 3 A: the probe environment is part of the launch context. A
	// reused verdict must not skip an environment whose PATH resolves another
	// file, so the environment is consulted before reuse.
	it("probes when the checker environment resolves another PATH file (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const helm = toolFilePath(pathEnv.tmpDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		const emptyDir = path.join(pathEnv.tmpDir, "empty-env-path");
		fs.mkdirSync(emptyDir);
		const installer = await import("../../../clients/installer/index.js");
		installer.resetResolvedPathCache();
		try {
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			let environmentCalls = 0;
			const checker = createAvailabilityChecker(
				"helm",
				"",
				["version", "--short"],
				{
					verifiedPathCommand: (cwd, env) =>
						getVerifiedToolPath("helm", cwd, env),
					environment: async () => {
						environmentCalls += 1;
						return { PATH: emptyDir };
					},
				},
			);
			expect(await checker.isAvailableAsync(project.tmpDir)).toBe(true);
			expect(environmentCalls).toBe(1);
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure + 1);
		} finally {
			installer.resetResolvedPathCache();
		}
	});

	// #6670 round 3 B: evidence read after the probe can name a file the probe
	// never ran. The replacement during the check is not the verified file, so
	// the checker probes it once.
	it("probes PATH again when the verified file is replaced during the installer check (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const helm = toolFilePath(pathEnv.tmpDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		const installer = await import("../../../clients/installer/index.js");
		const original = safeSpawnAsync.getMockImplementation();
		installer.resetResolvedPathCache();
		try {
			let swapped = false;
			safeSpawnAsync.mockImplementation(
				async (cmd: string, args: readonly string[] = []) => {
					if (!swapped && toolBaseName(String(cmd)) === "helm") {
						swapped = true;
						fs.writeFileSync(
							helm,
							"#!/bin/sh\nexit 0\n# replaced during the check\n",
						);
						fs.chmodSync(helm, 0o755);
					}
					return original!(cmd, args);
				},
			);
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBe("helm");
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure + 1);
		} finally {
			if (original) safeSpawnAsync.mockImplementation(original);
			installer.resetResolvedPathCache();
		}
	});

	// #6670 round 3 B: publishing is refused when an input changed during the
	// check, even if the input is restored before the checker consults, so a
	// verdict earned under another launch context cannot be stored at all.
	it("does not publish a PATH verdict whose PATH changed during the check (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const dirA = path.join(pathEnv.tmpDir, "context-a");
		const dirB = path.join(pathEnv.tmpDir, "context-b");
		fs.mkdirSync(dirA);
		fs.mkdirSync(dirB);
		for (const dir of [dirA, dirB]) {
			const helm = toolFilePath(dir, "helm");
			fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
			fs.chmodSync(helm, 0o755);
		}
		vi.stubEnv("PATH", dirA);
		const installer = await import("../../../clients/installer/index.js");
		const original = safeSpawnAsync.getMockImplementation();
		installer.resetResolvedPathCache();
		try {
			let changed = false;
			safeSpawnAsync.mockImplementation(
				async (cmd: string, args: readonly string[] = []) => {
					if (!changed && toolBaseName(String(cmd)) === "helm") {
						changed = true;
						vi.stubEnv("PATH", dirB);
					}
					return original!(cmd, args);
				},
			);
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			vi.stubEnv("PATH", dirA);
			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBe("helm");
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure + 1);
		} finally {
			if (original) safeSpawnAsync.mockImplementation(original);
			installer.resetResolvedPathCache();
		}
	});

	it("probes PATH again when PATH changes during the installer check (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const helm = toolFilePath(pathEnv.tmpDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		const extra = path.join(pathEnv.tmpDir, "extra-during-check");
		fs.mkdirSync(extra);
		const installer = await import("../../../clients/installer/index.js");
		const original = safeSpawnAsync.getMockImplementation();
		installer.resetResolvedPathCache();
		try {
			let changed = false;
			safeSpawnAsync.mockImplementation(
				async (cmd: string, args: readonly string[] = []) => {
					if (!changed && toolBaseName(String(cmd)) === "helm") {
						changed = true;
						vi.stubEnv("PATH", `${pathEnv.tmpDir}${path.delimiter}${extra}`);
					}
					return original!(cmd, args);
				},
			);
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBe("helm");
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure + 1);
		} finally {
			if (original) safeSpawnAsync.mockImplementation(original);
			installer.resetResolvedPathCache();
		}
	});

	it("probes PATH again when a session reset lands during the installer check (#6670)", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const helm = toolFilePath(pathEnv.tmpDir, "helm");
		fs.writeFileSync(helm, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(helm, 0o755);
		const installer = await import("../../../clients/installer/index.js");
		const original = safeSpawnAsync.getMockImplementation();
		installer.resetResolvedPathCache();
		resetDegradationLedger();
		try {
			let reset = false;
			safeSpawnAsync.mockImplementation(
				async (cmd: string, args: readonly string[] = []) => {
					if (!reset && toolBaseName(String(cmd)) === "helm") {
						reset = true;
						installer.resetResolvedPathCache();
					}
					return original!(cmd, args);
				},
			);
			expect(await installer.ensureTool("helm", { allowInstall: false })).toBe(
				"helm",
			);
			const afterEnsure = safeSpawnAsync.mock.calls.length;
			expect(
				await resolveToolCommandWithInstallFallback(project.tmpDir, "helm"),
			).toBe("helm");
			expect(safeSpawnAsync.mock.calls.length).toBe(afterEnsure + 1);
			const dropped = getDegradationSummary().find(
				(entry) => entry.kind === "generation-guard-stale-write",
			);
			expect(dropped?.latestReasons?.[0]?.subject).toContain(
				"verified-tool-path:helm:helm",
			);
		} finally {
			if (original) safeSpawnAsync.mockImplementation(original);
			installer.resetResolvedPathCache();
		}
	});

	// run-e: a present yamllint that rejects its probe is asked once per
	// session, not once per dispatch plus once more through a memo-less path.
	it("probes a rejected yamllint once over three dispatches, behind one decision row", async () => {
		// The latency sink skips its file write in test mode; the row is read
		// back from the real file.
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const bin = toolFilePath(pathEnv.tmpDir, "yamllint");
		fs.writeFileSync(bin, "#!/bin/sh\nexit 1\n");
		fs.chmodSync(bin, 0o755);
		const file = path.join(project.tmpDir, "config.yaml");
		fs.writeFileSync(file, "key: value\n");
		const registry = new RunnerRegistry();
		registry.register(
			(await import("../../../clients/dispatch/runners/yamllint.js")).default,
		);
		const rowsBefore = (await decisionRows("yamllint")).length;
		for (let i = 0; i < 3; i++) {
			await dispatchForFile(
				makeCtx(file, project.tmpDir),
				[{ mode: "all", runnerIds: ["yamllint"] }],
				registry,
			);
		}
		const probes = spawnCalls.filter(
			(call) =>
				toolBaseName(call.cmd) === "yamllint" &&
				call.args.includes("--version"),
		);
		expect(probes).toHaveLength(1);
		const rows = (await decisionRows("yamllint")).slice(rowsBefore);
		expect(rows.map((row) => row.metadata.verdict)).toEqual(["unavailable"]);
	});

	// run-b: trust granted mid-session reaches the checker's next read.
	it("spawns the project venv ruff once pi trusts the project mid-session", async () => {
		const venvBin = path.join(project.tmpDir, ".venv", "bin");
		fs.mkdirSync(venvBin, { recursive: true });
		const venvRuff = path.join(
			venvBin,
			process.platform === "win32" ? "ruff.exe" : "ruff",
		);
		fs.writeFileSync(venvRuff, "#!/bin/sh\n");
		fs.chmodSync(venvRuff, 0o755);
		fs.writeFileSync(
			path.join(project.tmpDir, "pyproject.toml"),
			"[tool.ruff]\n",
		);
		const file = path.join(project.tmpDir, "main.py");
		fs.writeFileSync(file, "x = 1\n");
		const registry = new RunnerRegistry();
		registry.register(
			(await import("../../../clients/dispatch/runners/ruff.js")).default,
		);
		const dispatch = () =>
			dispatchForFile(
				makeCtx(file, project.tmpDir),
				[{ mode: "all", runnerIds: ["ruff-lint"] }],
				registry,
			);

		setProjectTrustState("untrusted");
		await dispatch();
		expect(spawnCalls.some((call) => call.cmd === venvRuff)).toBe(false);

		setProjectTrustState("trusted");
		await dispatch();
		expect(
			spawnCalls.filter((call) => call.cmd === venvRuff).map((c) => c.args[0]),
		).toEqual(["--version", "check"]);
	});
	// The memo-less fallback the double probe used to run looked for an npm
	// tool's shim in the project's own `node_modules/.bin`; the resolver keeps
	// that rung (trusted, the runner cwd up to the trusted root) so folding the pair onto one
	// probe does not drop a project-installed stylelint.
	it("runs a trusted project's node_modules stylelint through the one resolver", async () => {
		setProjectTrustState("trusted");
		const shimDir = path.join(project.tmpDir, "node_modules", ".bin");
		fs.mkdirSync(shimDir, { recursive: true });
		const shim = path.join(
			shimDir,
			process.platform === "win32" ? "stylelint.cmd" : "stylelint",
		);
		fs.writeFileSync(shim, "#!/bin/sh\n");
		fs.chmodSync(shim, 0o755);
		const file = path.join(project.tmpDir, "site.css");
		fs.writeFileSync(file, "a { color: red; }\n");
		const registry = new RunnerRegistry();
		registry.register(
			(await import("../../../clients/dispatch/runners/stylelint.js")).default,
		);
		await dispatchForFile(
			makeCtx(file, project.tmpDir),
			[{ mode: "all", runnerIds: ["stylelint"] }],
			registry,
		);
		expect(
			spawnCalls.filter((call) => call.cmd === shim).map((c) => c.args[0]),
		).toEqual(["--version", "--formatter"]);
	});

	// #5437 review F1: folding the double probe onto one resolver dropped the
	// memo-less second probe that used to fall through to PATH, so a project
	// venv mypy whose interpreter is gone skipped the runner for the session
	// even with a working mypy on PATH.
	it("falls through a broken trusted venv mypy to the working PATH mypy", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		setProjectTrustState("trusted");
		const venvBin = path.join(project.tmpDir, ".venv", "bin");
		fs.mkdirSync(venvBin, { recursive: true });
		const venvMypy = toolFilePath(venvBin, "mypy");
		fs.writeFileSync(venvMypy, "#!/bin/sh\nexit 126\n");
		fs.chmodSync(venvMypy, 0o755);
		const pathMypy = toolFilePath(pathEnv.tmpDir, "mypy");
		fs.writeFileSync(pathMypy, "#!/bin/sh\n");
		fs.chmodSync(pathMypy, 0o755);
		fs.writeFileSync(path.join(project.tmpDir, "mypy.ini"), "[mypy]\n");
		const file = path.join(project.tmpDir, "m.py");
		fs.writeFileSync(file, "x = 1\n");
		const registry = new RunnerRegistry();
		registry.register(
			(await import("../../../clients/dispatch/runners/mypy.js")).default,
		);
		const rowsBefore = (await decisionRows("mypy")).length;
		for (let i = 0; i < 2; i++) {
			await dispatchForFile(
				makeCtx(file, project.tmpDir),
				[{ mode: "all", runnerIds: ["mypy"] }],
				registry,
			);
		}
		const mypyCalls = spawnCalls.filter(
			(call) => toolBaseName(call.cmd) === "mypy",
		);
		// One probe per rung, once per session; the PATH mypy then runs twice.
		expect(
			mypyCalls.map((call) => [
				call.cmd === venvMypy ? "venv" : "path",
				call.args.includes("--version") ? "probe" : "run",
			]),
		).toEqual([
			["venv", "probe"],
			["path", "probe"],
			["path", "run"],
			["path", "run"],
		]);
		// The skipped project rung writes no row of its own: one verdict.
		const rows = (await decisionRows("mypy")).slice(rowsBefore);
		expect(rows.map((row) => row.metadata.verdict)).toEqual(["available"]);
	});

	// The fall-through is for a project shim that is broken for good; a slow
	// one is transient, keeps its rung and retries, so a timeout never swaps
	// in a different binary for the session.
	it("keeps a timed-out trusted venv mypy on its rung instead of running PATH mypy", async () => {
		vi.stubEnv("PI_LENS_5410_VENV_TIMEOUT", "1");
		setProjectTrustState("trusted");
		const venvBin = path.join(project.tmpDir, ".venv", "bin");
		fs.mkdirSync(venvBin, { recursive: true });
		const venvMypy = toolFilePath(venvBin, "mypy");
		fs.writeFileSync(venvMypy, "#!/bin/sh\n");
		fs.chmodSync(venvMypy, 0o755);
		const pathMypy = toolFilePath(pathEnv.tmpDir, "mypy");
		fs.writeFileSync(pathMypy, "#!/bin/sh\n");
		fs.chmodSync(pathMypy, 0o755);
		fs.writeFileSync(path.join(project.tmpDir, "mypy.ini"), "[mypy]\n");
		const file = path.join(project.tmpDir, "m.py");
		fs.writeFileSync(file, "x = 1\n");
		const registry = new RunnerRegistry();
		registry.register(
			(await import("../../../clients/dispatch/runners/mypy.js")).default,
		);
		await dispatchForFile(
			makeCtx(file, project.tmpDir),
			[{ mode: "all", runnerIds: ["mypy"] }],
			registry,
		);
		expect(
			spawnCalls
				.filter((call) => toolBaseName(call.cmd) === "mypy")
				.map((call) => call.cmd),
		).toEqual([venvMypy]);
	});

	// #5437 review F3: the runner-local checkers these specs replaced passed
	// `.exe` (swiftlint) and the old project probe defaulted to `.cmd`
	// (htmlhint); specs without `windowsExt` lost the Windows shim name.
	it.each([
		["htmlhint", "htmlhint.cmd"],
		["swiftlint", "swiftlint.exe"],
		// #5410 S1 F2: oxlint's spec says `.exe`, but npm writes `.cmd` into
		// `node_modules/.bin`; the dir's own extension finds it.
		["oxlint", "oxlint.cmd"],
	])(
		"resolves a trusted project's Windows %s shim (%s)",
		async (toolId, shimName) => {
			const platform = Object.getOwnPropertyDescriptor(process, "platform");
			Object.defineProperty(process, "platform", { value: "win32" });
			try {
				setProjectTrustState("trusted");
				const shimDir = path.join(project.tmpDir, "node_modules", ".bin");
				fs.mkdirSync(shimDir, { recursive: true });
				const shim = path.join(shimDir, shimName);
				fs.writeFileSync(shim, "@echo off\r\n");
				expect(
					await resolveToolCommandWithInstallFallback(project.tmpDir, toolId),
				).toBe(shim);
			} finally {
				if (platform) Object.defineProperty(process, "platform", platform);
			}
		},
	);
});

/**
 * D10 (#5410): a trusted monorepo whose dependencies are hoisted to the root,
 * dispatched from a subpackage. `createDispatchContext` sets `ctx.cwd` to the
 * file's nearest language root (`packages/a`), so every runner resolves its
 * tool from the subpackage. Recurrence pinned: the shared resolver looked at
 * exactly `<cwd>/node_modules/.bin` and `<cwd>/.venv/bin`, so the project's own
 * hoisted pyright or ruff was skipped (and, with installs off, the runner
 * reported the tool absent) while the same file at the root used it; the Node
 * tool finder climbed past the project root to HOME instead.
 */
describe("#5410 D10 hoisted monorepo: the walk is cwd up to the trusted root", () => {
	// The trusted root is the file's own git checkout root when the file is the
	// session repository's, the session root when it is under the session in no
	// checkout, and master's lookup otherwise (maintainer decision on #5410).
	let pathEnv: ReturnType<typeof setupTestEnvironment>;
	let outer: ReturnType<typeof setupTestEnvironment>;
	let mono: string;
	let pkg: string;
	const originalCwd = process.cwd();

	const plant = (dir: string, name: string): string => {
		fs.mkdirSync(dir, { recursive: true });
		const bin = path.join(dir, name);
		fs.writeFileSync(bin, "#!/bin/sh\n");
		fs.chmodSync(bin, 0o755);
		return bin;
	};
	// `resolveGitCheckout` needs only a `.git` directory holding `HEAD`.
	const gitInit = (dir: string): void => {
		fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
		fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
	};
	const ctxFor = (file: string) =>
		createDispatchContext(
			file,
			mono,
			{ getFlag: (flag: string) => flag === "no-lsp" },
			new FactStore(),
			undefined,
			undefined,
			mono,
		);
	const dispatch = async (file: string, runnerId: string, module: string) => {
		const registry = new RunnerRegistry();
		registry.register((await import(module)).default);
		const ctx = ctxFor(file);
		await dispatchForFile(
			ctx,
			[{ mode: "all", runnerIds: [runnerId] }],
			registry,
		);
		return ctx;
	};
	const probed = (shim: string) =>
		spawnCalls.some(
			(call) => call.cmd === shim && call.args.includes("--version"),
		);

	beforeEach(() => {
		pathEnv = setupTestEnvironment("pi-lens-5410-d10-path-");
		outer = setupTestEnvironment("pi-lens-5410-d10-");
		// The session starts at the monorepo root, a git checkout; its parent
		// stands for a folder of unrelated projects above it.
		mono = path.join(fs.realpathSync(outer.tmpDir), "mono");
		pkg = path.join(mono, "packages", "a");
		fs.mkdirSync(pkg, { recursive: true });
		gitInit(mono);
		fs.writeFileSync(path.join(mono, "package.json"), "{}");
		fs.writeFileSync(path.join(pkg, "pyproject.toml"), "[project]\nname='a'\n");
		fs.writeFileSync(path.join(pkg, "x.py"), "x = 1\n");
		process.chdir(mono);
		vi.stubEnv("PATH", pathEnv.tmpDir);
		setProjectTrustState("trusted");
		resetDispatchAvailabilityState();
		resetSpawnTimeoutCooldowns();
		spawnCalls.length = 0;
		safeSpawnAsync.mockClear();
		clearCoverageNoticeState();
		clearLatencyReports();
	});
	afterEach(() => {
		process.chdir(originalCwd);
		pathEnv.cleanup();
		outer.cleanup();
		resetProjectTrust();
		resetDispatchAvailabilityState();
		resetSpawnTimeoutCooldowns();
		vi.unstubAllEnvs();
	});

	it("runs the hoisted root node_modules pyright for a file in a subpackage", async () => {
		const shim = plant(path.join(mono, "node_modules", ".bin"), "pyright");
		const ctx = await dispatch(
			path.join(pkg, "x.py"),
			"pyright",
			"../../../clients/dispatch/runners/pyright.js",
		);
		// The premise: production dispatch really runs this runner from the subpackage.
		expect(path.relative(mono, ctx.cwd)).toBe(path.join("packages", "a"));
		expect(probed(shim)).toBe(true);
	});

	it("runs the hoisted root .venv ruff for a file in a subpackage", async () => {
		const shim = plant(path.join(mono, ".venv", "bin"), "ruff");
		await dispatch(
			path.join(pkg, "x.py"),
			"ruff-lint",
			"../../../clients/dispatch/runners/ruff.js",
		);
		expect(probed(shim)).toBe(true);
	});

	it("prefers the subpackage's own shim over the hoisted root's", async () => {
		const own = plant(path.join(pkg, "node_modules", ".bin"), "pyright");
		const hoisted = plant(path.join(mono, "node_modules", ".bin"), "pyright");
		await dispatch(
			path.join(pkg, "x.py"),
			"pyright",
			"../../../clients/dispatch/runners/pyright.js",
		);
		expect(probed(own)).toBe(true);
		expect(probed(hoisted)).toBe(false);
	});

	it("never uses a shim above the session root", async () => {
		const above = plant(
			path.join(path.dirname(mono), "node_modules", ".bin"),
			"pyright",
		);
		await dispatch(
			path.join(pkg, "x.py"),
			"pyright",
			"../../../clients/dispatch/runners/pyright.js",
		);
		expect(probed(above)).toBe(false);
	});

	it("refuses the hoisted root shim under untrusted pi trust", async () => {
		const shim = plant(path.join(mono, "node_modules", ".bin"), "pyright");
		setProjectTrustState("untrusted");
		await dispatch(
			path.join(pkg, "x.py"),
			"pyright",
			"../../../clients/dispatch/runners/pyright.js",
		);
		expect(spawnCalls.some((call) => call.cmd === shim)).toBe(false);
	});

	it("checks a cwd outside the session root exactly, with no climb", async () => {
		// A sibling project: its parent holds a venv ruff, which is not its own.
		const sibling = path.join(path.dirname(mono), "sibling");
		const parentRuff = plant(
			path.join(path.dirname(mono), ".venv", "bin"),
			"ruff",
		);
		fs.mkdirSync(sibling, { recursive: true });
		expect(await resolveToolCommandWithInstallFallback(sibling, "ruff")).toBe(
			null,
		);
		expect(probed(parentRuff)).toBe(false);
		const ownRuff = plant(path.join(sibling, ".venv", "bin"), "ruff");
		resetDispatchAvailabilityState();
		expect(await resolveToolCommandWithInstallFallback(sibling, "ruff")).toBe(
			ownRuff,
		);
	});

	it("finds a hoisted node tool from a subpackage and none above the session root", async () => {
		const above = plant(
			path.join(path.dirname(mono), "node_modules", ".bin"),
			"madge",
		);
		expect(await findNodeToolBinary("madge", pkg)).not.toBe(above);
		const hoisted = plant(path.join(mono, "node_modules", ".bin"), "madge");
		expect(await findNodeToolBinary("madge", pkg)).toBe(hoisted);
	});

	// r1 bound the walk at the session root, so a session started in the
	// subpackage lost the hoisted root master found (#6065 review F1).
	it("finds the hoisted root from a session started in a subpackage", async () => {
		const hoisted = plant(path.join(mono, "node_modules", ".bin"), "madge");
		process.chdir(pkg);
		expect(await findNodeToolBinary("madge", pkg)).toBe(hoisted);
	});

	// #6065 review F2, the #2544 r4 F2 inversion: pi started in a folder of
	// repositories made that folder's venv outrank PATH for a repo with none.
	it("keeps a parent-folder session's venv out of a nested repo", async () => {
		const parent = path.dirname(mono);
		const app = path.join(parent, "app");
		fs.mkdirSync(app, { recursive: true });
		gitInit(app);
		const parentRuff = plant(path.join(parent, ".venv", "bin"), "ruff");
		process.chdir(parent);
		expect(await resolveToolCommandWithInstallFallback(app, "ruff")).toBe(null);
		expect(probed(parentRuff)).toBe(false);
	});

	// Stricter than master on purpose: master's HOME-ceiling walk let a parent
	// folder's node_modules serve every repo below it.
	it("keeps a parent folder's node_modules out of a nested repo", () => {
		const parent = path.dirname(mono);
		const app = path.join(parent, "app");
		fs.mkdirSync(app, { recursive: true });
		gitInit(app);
		plant(path.join(parent, "node_modules", ".bin"), "madge");
		process.chdir(parent);
		expect(findLocalBinUpwards("madge", app)).toBeUndefined();
	});

	// The session repository reaches past the session root through its own
	// checkout: a sibling package of a subpackage session is the same repo.
	it("walks a sibling package of a subpackage session to the repo root", async () => {
		const sibling = path.join(mono, "packages", "b");
		fs.mkdirSync(sibling, { recursive: true });
		const hoisted = plant(path.join(mono, ".venv", "bin"), "ruff");
		process.chdir(pkg);
		expect(await resolveToolCommandWithInstallFallback(sibling, "ruff")).toBe(
			hoisted,
		);
	});

	// A repo outside the session repository keeps master's exact lookup, even
	// though it has a checkout root of its own to walk to.
	it("checks a repo outside the session repository exactly", () => {
		const other = path.join(path.dirname(mono), "other");
		gitInit(other);
		plant(path.join(other, ".venv", "bin"), "ruff");
		fs.mkdirSync(path.join(other, "pkg"), { recursive: true });
		expect(
			findLocalBinAt("ruff", path.join(other, "pkg"), {
				binDirs: [path.join(".venv", "bin")],
			}),
		).toBeUndefined();
	});

	// The decided fallback: a tree under the session in no git checkout walks
	// to the session root and never past it.
	it("walks a file in no git checkout to the session root", () => {
		const plain = path.join(path.dirname(mono), "plain");
		const own = plant(path.join(plain, ".venv", "bin"), "ruff");
		plant(path.join(path.dirname(mono), "node_modules", ".bin"), "madge");
		fs.mkdirSync(path.join(plain, "pkg"), { recursive: true });
		process.chdir(plain);
		const start = path.join(plain, "pkg");
		expect(
			findLocalBinAt("ruff", start, { binDirs: [path.join(".venv", "bin")] }),
		).toBe(own);
		expect(findLocalBinUpwards("madge", start)).toBeUndefined();
	});

	// A dotfiles repository at HOME is no project (session-repository.ts
	// header): its checkout root must not stretch the walk to HOME's venv.
	it("ignores a git checkout rooted at HOME", () => {
		const home = path.dirname(mono);
		gitInit(home);
		plant(path.join(home, ".venv", "bin"), "ruff");
		const proj = path.join(home, "proj");
		fs.mkdirSync(path.join(proj, "pkg"), { recursive: true });
		process.chdir(proj);
		// `os.homedir()` reads these on every call; afterEach unstubs them.
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		expect(
			findLocalBinAt("ruff", path.join(proj, "pkg"), {
				binDirs: [path.join(".venv", "bin")],
			}),
		).toBeUndefined();
	});
});
