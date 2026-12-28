/**
 * #2140 — the availability probe searched PATH only.
 *
 * `createAvailabilityChecker`'s resolver walked venv → npm managed shims →
 * bare command name, so a github/maven/archive-strategy tool installed only
 * into pi-lens's OWN release-managed directory (`~/.pi-lens/bin`, where
 * `ensureTool` puts it, and which `getToolEnvironment` prepends to every
 * spawn's PATH) missed the probe and latched a durable `unavailable`. The
 * install fallback then handed the caller the very binary sitting in that
 * directory a few hundred ms later — 7 unavailable/available pairs for
 * opengrep in one 3h dogfood window, gaps 625-2500ms, with the binary present
 * the whole time.
 *
 * The seam here is the REAL installer: `findManagedToolBinary` (the same
 * lookup `getToolPath` runs before PATH for exactly these strategies) and the
 * real tool registry, driven through the real `createAvailabilityChecker`.
 * Only the spawn boundary and the log sinks are doubles — a mocked
 * `findManagedToolBinary` would prove nothing about which directory the probe
 * consults or which tools it applies to.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTempDirSync } from "../../test-utils.js";

const { logLatencySpy } = vi.hoisted(() => ({
	logLatencySpy: vi.fn(),
}));

vi.mock("../../../../clients/latency-logger.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/latency-logger.js")
	>()),
	logLatency: logLatencySpy,
}));

vi.mock(
	"../../../../clients/sessionstart-logger.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../../clients/sessionstart-logger.js")
		>()),
		logSessionStart: vi.fn(),
	}),
);

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawn: vi.fn(() => ({ stdout: "", stderr: "", status: 1 })),
	safeSpawnAsync: vi.fn(async () => ({ stdout: "", stderr: "", status: 1 })),
}));

const enoent = () => ({
	stdout: "",
	stderr: "",
	status: null,
	error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
	failure: "spawn" as const,
	spawnFailure: { kind: "tool-not-found" } as never,
});

const versionOk = () => ({ stdout: "1.7.7", stderr: "", status: 0 });

const decisions = () =>
	logLatencySpy.mock.calls
		.map((call) => call[0])
		.filter((entry) => entry?.phase === "availability_decision");

let tmpHome = "";
let previousHome: string | undefined;
let cwd = "";

/**
 * `actionlint` is `installStrategy: "github"` in the registry, so the managed
 * install lands in `<pi-lens home>/bin`. The BARE name is a candidate on every
 * platform (`findGitHubToolPath` lists `.exe`/`.bat`/`.cmd` and then the bare
 * name on win32), so one fixture covers both lanes without a platform skip.
 */
function writeManagedBinary(): string {
	const binPath = path.join(
		tmpHome,
		"bin",
		process.platform === "win32" ? "actionlint.exe" : "actionlint",
	);
	fs.mkdirSync(path.dirname(binPath), { recursive: true });
	fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
	fs.chmodSync(binPath, 0o755);
	return binPath;
}

/**
 * The npm-strategy sibling: `ensureTool` puts these in
 * `<pi-lens home>/tools/node_modules/.bin`, and `pyright` is a registry id, so
 * `sourceTagForToolId` can name the family (#2140 review F1).
 */
function writeManagedNpmShim(): string {
	const binPath = path.join(
		tmpHome,
		"tools",
		"node_modules",
		".bin",
		process.platform === "win32" ? "pyright.cmd" : "pyright",
	);
	fs.mkdirSync(path.dirname(binPath), { recursive: true });
	fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
	fs.chmodSync(binPath, 0o755);
	return binPath;
}

/** A working project venv copy, which must outrank both managed rungs. */
function writeVenvBinary(tool: string): string {
	const binPath = path.join(cwd, ".venv", "bin", tool);
	fs.mkdirSync(path.dirname(binPath), { recursive: true });
	fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
	fs.chmodSync(binPath, 0o755);
	return binPath;
}

/** A release-managed binary for a tool other than actionlint. */
function writeManagedBinaryNamed(tool: string): string {
	const binPath = path.join(tmpHome, "bin", tool);
	fs.mkdirSync(path.dirname(binPath), { recursive: true });
	fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
	fs.chmodSync(binPath, 0o755);
	return binPath;
}

/** A checker built exactly as the dispatch runner for `command` builds it. */
async function checkerFor(command: string, windowsExt = ".exe") {
	const helpers =
		await import("../../../../clients/dispatch/runners/utils/runner-helpers.js");
	const { resetSessionScopedState } =
		await import("../../../../clients/runtime-session.js");
	resetSessionScopedState(cwd);
	return helpers.createAvailabilityChecker(command, windowsExt);
}

/** The checker exactly as `clients/dispatch/runners/actionlint.ts` builds it. */
async function actionlintChecker() {
	return checkerFor("actionlint", ".exe");
}

/**
 * Counts the installer's managed-release lookups. Passes through to the real
 * lookup, so it observes the seam without replacing it (#2660).
 */
async function managedReleaseLookups() {
	const installer = await import("../../../../clients/installer/index.js");
	return vi.spyOn(installer, "findManagedToolBinary");
}

async function spawnMock() {
	const mod = await import("../../../../clients/safe-spawn.js");
	return vi.mocked(mod.safeSpawnAsync);
}

beforeEach(async () => {
	vi.resetModules();
	// This suite witnesses the managed-release rung against a project venv; it
	// runs trusted so the project venv outranks the managed rungs. The latch is
	// set AFTER `vi.resetModules()`, because a reset re-evaluates the module
	// graph and discards a latch set on the previous instance.
	(await import("../../../../clients/project-trust.js")).setProjectTrustState(
		"trusted",
	);
	logLatencySpy.mockReset();
	tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-2140-home-"));
	cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-2140-cwd-"));
	// The installer captures `GITHUB_BIN_DIR` at module load, so the redirect
	// has to be in place before the fresh import each test takes
	// (`vi.resetModules`). `PI_LENS_HOME` is the knob `getGlobalPiLensDir` reads.
	previousHome = process.env.PI_LENS_HOME;
	process.env.PI_LENS_HOME = tmpHome;
});

afterEach(async () => {
	vi.useRealTimers();
	if (previousHome === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = previousHome;
	(await import("../../../../clients/project-trust.js")).resetProjectTrust();
	removeTempDirSync(tmpHome);
	removeTempDirSync(cwd);
});

describe("availability probe: pi-lens's own managed bin dir (#2140)", () => {
	it("reports a managed-dir-only tool available, in ONE decision row", async () => {
		const managed = writeManagedBinary();
		(await spawnMock()).mockImplementation(async (command: string) =>
			command === managed ? (versionOk() as never) : (enoent() as never),
		);
		const managedReleaseLookupSpy = await managedReleaseLookups();
		const helpers =
			await import("../../../../clients/dispatch/runners/utils/runner-helpers.js");

		const checker = await actionlintChecker();

		expect(await checker.isAvailableAsync(cwd)).toBe(true);
		expect(checker.getCommand(cwd)).toBe(managed);
		// The resolver's own result is authoritative; do not re-run its installer
		// lookup just to reconstruct which rung answered (#2660).
		expect(managedReleaseLookupSpy).toHaveBeenCalledTimes(1);
		expect(await helpers.createVenvFinder("actionlint", ".exe")(cwd)).toEqual({
			path: managed,
			rung: "managed-release",
		});
		// Pre-fix this was two rows: a latched `unavailable` from the PATH-only
		// probe, then the install fallback's compensating `available`.
		expect(decisions()).toHaveLength(1);
		expect(decisions()[0].metadata).toMatchObject({
			tool: "actionlint",
			verdict: "available",
			outcome: "success",
			// Which directory answered, in the record a log reader already reads:
			// `binary` present IS a managed hit, absent is PATH/venv.
			evidence: { binary: path.basename(managed), source: "github-release" },
		});
	});

	it("names the npm-shim rung's managed hit too (review F1)", async () => {
		// The first version of the evidence asked only about `~/.pi-lens/bin`,
		// so every npm-strategy managed hit — knip, jscpd, madge, pyright,
		// biome, htmlhint, stylelint — logged an evidence-free row that a reader
		// could not tell from a PATH hit, while the field's doc claimed
		// otherwise.
		const shim = writeManagedNpmShim();
		(await spawnMock()).mockImplementation(async (command: string) =>
			command === shim ? (versionOk() as never) : (enoent() as never),
		);

		const checker = await checkerFor("pyright", ".exe");

		expect(await checker.isAvailableAsync(cwd)).toBe(true);
		expect(checker.getCommand(cwd)).toBe(shim);
		expect(decisions()[0].metadata.evidence).toMatchObject({
			binary: path.basename(shim),
			source: "managed-dir",
		});
	});

	it("keeps the project venv ahead of both managed rungs", async () => {
		// shellcheck is `installStrategy: "github"` AND ships on PyPI
		// (shellcheck-py), so "a venv copy and a managed copy both work" is a
		// real machine state, not a contrived one. Hoisting the managed rung
		// above the venv lookup is otherwise invisible: it kept 6 files / 120
		// tests green before this case existed.
		const venv = writeVenvBinary("shellcheck");
		const managed = writeManagedBinaryNamed("shellcheck");
		(await spawnMock()).mockImplementation(async (command: string) =>
			command === venv || command === managed
				? (versionOk() as never)
				: (enoent() as never),
		);

		const lookups = await managedReleaseLookups();

		const checker = await checkerFor("shellcheck", ".exe");

		expect(await checker.isAvailableAsync(cwd)).toBe(true);
		expect(checker.getCommand(cwd)).toBe(venv);
		// The venv answers first, so no managed lookup runs at all. Before #2660
		// the evidence formatter asked the installer once more to rule a managed
		// hit out.
		expect(lookups).not.toHaveBeenCalled();
		// A venv hit is not a managed hit, and must not be labelled as one.
		expect(decisions()[0].metadata.evidence.binary).toBeUndefined();
		expect(decisions()[0].metadata.evidence.source).toBeUndefined();
	});

	it("charges the one verified resolution spawn, with no second probe (#6670)", async () => {
		// `findCommand` runs BEFORE the probe's `startedAt`, so the managed
		// rungs' stat + verification spawn were charged to nobody. The
		// verification is now the single probe: taking its verdict must not
		// spawn the same binary again. Fake clock, not wall clock — every spawn
		// through this seam advances Date by a fixed step.
		vi.useFakeTimers({ toFake: ["Date"] });
		const managed = writeManagedBinary();
		const spawn = await spawnMock();
		spawn.mockImplementation(async (command: string) => {
			if (command !== managed) return enoent() as never;
			vi.setSystemTime(new Date(Date.now() + 250));
			return versionOk() as never;
		});

		const checker = await actionlintChecker();

		expect(await checker.isAvailableAsync(cwd)).toBe(true);
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(decisions()[0].metadata.evidence.resolveMs).toBe(250);
		expect(decisions()[0].durationMs).toBe(0);
	});

	it("probes a managed binary whose verification timed out once, as before (#6670)", async () => {
		const managed = writeManagedBinary();
		const spawn = await spawnMock();
		let calls = 0;
		spawn.mockImplementation(async (command: string) => {
			if (command !== managed) return enoent() as never;
			calls += 1;
			if (calls === 1)
				return {
					stdout: "",
					stderr: "",
					status: null,
					error: new Error("timed out"),
					failure: "timeout",
					spawnFailure: { kind: "timeout" },
				} as never;
			return versionOk() as never;
		});

		const checker = await actionlintChecker();

		expect(await checker.isAvailableAsync(cwd)).toBe(true);
		expect(spawn).toHaveBeenCalledTimes(2);
		expect(decisions()).toHaveLength(1);
		expect(decisions()[0].metadata).toMatchObject({
			tool: "actionlint",
			verdict: "available",
			outcome: "success",
			cause: "ok",
		});
	});

	it("keeps a tool that is in neither PATH nor the managed dir unavailable", async () => {
		(await spawnMock()).mockResolvedValue(enoent() as never);

		const checker = await actionlintChecker();

		expect(await checker.isAvailableAsync(cwd)).toBe(false);
		expect(decisions()).toHaveLength(1);
		expect(decisions()[0].metadata).toMatchObject({
			tool: "actionlint",
			verdict: "unavailable",
			outcome: "missing",
			cause: "not-found",
			latched: true,
		});
		// The negative case must stay negative: no managed path is invented for
		// a tool whose directory entry does not exist.
		expect(decisions()[0].metadata.evidence.source).toBeUndefined();
	});

	it("falls through to PATH when the managed binary cannot run (#1657)", async () => {
		const managed = writeManagedBinary();
		(await spawnMock()).mockImplementation(async (command: string) =>
			// The managed file exists but rejects its own `--version`; PATH has a
			// working one. An on-disk binary must never shadow it.
			command === managed
				? ({ stdout: "", stderr: "", status: 1 } as never)
				: (versionOk() as never),
		);

		const lookups = await managedReleaseLookups();

		const checker = await actionlintChecker();

		expect(await checker.isAvailableAsync(cwd)).toBe(true);
		expect(checker.getCommand(cwd)).toBe("actionlint");
		expect(decisions()[0].metadata.evidence.source).toBeUndefined();
		// The ladder's own lookup is the only one: a PATH answer must not trigger
		// a second installer lookup to rule managed evidence out (#2660).
		expect(lookups).toHaveBeenCalledTimes(1);
	});

	// #6670 round 3 A: the managed verdict must not outrank the runtime-timeout
	// cooldown the checker would otherwise consult before probing.
	it("refuses a reused managed verdict while the command is in spawn-timeout cooldown (#6670)", async () => {
		const managed = writeManagedBinary();
		const spawn = await spawnMock();
		spawn.mockImplementation(async (command: string) =>
			command === managed ? (versionOk() as never) : (enoent() as never),
		);
		const cooldown =
			await import("../../../../clients/spawn-timeout-cooldown.js");
		cooldown.resetSpawnTimeoutCooldowns();
		const otherCwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-2140-cooldown-cwd-"),
		);
		try {
			const checker = await actionlintChecker();
			expect(await checker.isAvailableAsync(cwd)).toBe(true);
			expect(spawn).toHaveBeenCalledTimes(1);
			cooldown.noteSpawnTimeout({
				tool: "actionlint",
				command: "actionlint",
				phase: "availability",
			});
			expect(await checker.isAvailableAsync(otherCwd)).toBe(false);
			expect(spawn).toHaveBeenCalledTimes(1);
		} finally {
			cooldown.resetSpawnTimeoutCooldowns();
			removeTempDirSync(otherCwd);
		}
	});

	// #6670 round 3 C: the managed verdict carries the stamp the verification
	// took, so a replacement during the probe is not reused as verified.
	it("probes a managed binary replaced while its verification is pending (#6670)", async () => {
		const managed = writeManagedBinary();
		const spawn = await spawnMock();
		let calls = 0;
		spawn.mockImplementation(async (command: string) => {
			if (command !== managed) return enoent() as never;
			calls += 1;
			if (calls === 1) {
				fs.writeFileSync(
					managed,
					"#!/bin/sh\nexit 1\n# replaced during verification\n",
				);
				fs.chmodSync(managed, 0o755);
				return versionOk() as never;
			}
			return { stdout: "", stderr: "", status: 1 } as never;
		});

		const checker = await actionlintChecker();

		expect(await checker.isAvailableAsync(cwd)).toBe(false);
		expect(spawn).toHaveBeenCalledTimes(2);
	});
});
