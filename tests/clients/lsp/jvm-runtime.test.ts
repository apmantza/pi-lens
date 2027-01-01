import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRANSIENT_BASE_COOLDOWN_MS } from "../../../clients/dispatch/runners/utils/availability-policy.js";
import { removeTempDirSync } from "../test-utils.js";

const isWin = process.platform === "win32";
const JAVA_EXE = isWin ? "java.exe" : "java";

const { safeSpawnAsync, allowedFsRoots, logLatencySpy } = vi.hoisted(() => ({
	safeSpawnAsync: vi.fn(),
	allowedFsRoots: [] as string[],
	logLatencySpy: vi.fn(),
}));

// Assert an `availability_decision` record lands even for a memo served
// mid-cooldown — the review-round finding that this state left zero trace in
// latency.log.
vi.mock("../../../clients/latency-logger.js", async (importActual) => ({
	...(await importActual<
		typeof import("../../../clients/latency-logger.js")
	>()),
	logLatency: logLatencySpy,
	getLastLoggedPhase: () => undefined,
}));

const decisions = () =>
	logLatencySpy.mock.calls
		.map((call) => call[0])
		.filter((entry) => entry?.phase === "availability_decision");

// `java` is probed through the registry's PATH-only checker (#5410), which
// spawns `java -version` through `safeSpawnAsync`: mock at that boundary and
// keep every other export of the module real.
vi.mock("../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/safe-spawn.js")>()),
	safeSpawnAsync,
}));

// `discoverJdkHome`'s default `candidateRoots()` scans real per-platform
// install locations (Program Files\Eclipse Adoptium, /usr/lib/jvm, …), and
// `resolveJavaRuntimeEnv` calls it with no args — so on a dev/CI box that
// actually has a JDK installed, an unfenced test would "discover" the real
// one and the "no JDK on this host" scenarios could never be exercised.
// Fence `readdirSync` to only see directories tests explicitly register
// (their own tmp dirs); every other root reads as empty, same as `childDirs`
// already treats an unreadable root. `existsSync` (the direct JAVA_HOME
// check) is untouched.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		readdirSync: (base: string, options?: unknown) => {
			if (allowedFsRoots.some((root) => base.startsWith(root))) {
				return (actual.readdirSync as (...args: unknown[]) => unknown)(
					base,
					options,
				);
			}
			const error = new Error(
				`ENOENT: fenced for tests: ${base}`,
			) as NodeJS.ErrnoException;
			error.code = "ENOENT";
			throw error;
		},
	};
});

const timeoutResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: new Error("Process timed out after 5000ms"),
	failure: "timeout",
	spawnFailure: { kind: "timeout" },
};

/** `java` is not on PATH: the spawn seam's typed tool-not-found (ENOENT). */
const javaAbsentResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: Object.assign(new Error("spawn java ENOENT"), { code: "ENOENT" }),
	failure: "spawn",
	spawnFailure: { kind: "tool-not-found" },
};

/** A `java` that ran and printed its version. */
const okResult = { stdout: "", stderr: 'openjdk version "21"', status: 0 };

/** A `java` on PATH that exits non-zero on its version probe (a stub, no JDK). */
const rejectedResult = { stdout: "", stderr: "no JRE", status: 1 };

/** The one spawn the availability probe makes. */
const isJavaProbe = (cmd: string, args: string[]) =>
	cmd === "java" && args[0] === "-version";

function advancePastCooldown(): void {
	vi.setSystemTime(new Date(Date.now() + TRANSIENT_BASE_COOLDOWN_MS + 1));
}

describe("jvm-runtime — JDK discovery (#241)", () => {
	const dirs: string[] = [];
	let savedJavaHome: string | undefined;

	function tmpDir(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-jdk-"));
		dirs.push(dir);
		allowedFsRoots.push(dir);
		return dir;
	}

	/** Create a fake JDK home `<root>/<name>/bin/java[.exe]` and return its home. */
	function fakeJdk(root: string, name: string): string {
		const home = path.join(root, name);
		fs.mkdirSync(path.join(home, "bin"), { recursive: true });
		fs.writeFileSync(path.join(home, "bin", JAVA_EXE), "");
		return home;
	}

	beforeEach(async () => {
		const { _resetJvmRuntimeCacheForTests } =
			await import("../../../clients/lsp/jvm-runtime.js");
		_resetJvmRuntimeCacheForTests();
		safeSpawnAsync.mockReset();
		// Passing `undefined` for the javaHome arg re-activates its
		// `= process.env.JAVA_HOME` default, so a CI runner with JAVA_HOME set
		// (GitHub's Ubuntu image has one) would leak its real JDK into the scan.
		// Clear it so these tests see only the explicit `roots` they pass.
		savedJavaHome = process.env.JAVA_HOME;
		delete process.env.JAVA_HOME;
	});

	afterEach(() => {
		if (savedJavaHome === undefined) delete process.env.JAVA_HOME;
		else process.env.JAVA_HOME = savedJavaHome;
		for (const dir of dirs.splice(0)) {
			removeTempDirSync(dir);
		}
	});

	it("finds a JDK under a scanned root", async () => {
		const { discoverJdkHome } =
			await import("../../../clients/lsp/jvm-runtime.js");
		const root = tmpDir();
		const home = fakeJdk(root, "jdk-21.0.11.10-hotspot");
		expect(discoverJdkHome([root], undefined)).toBe(home);
	});

	it("picks the highest version among several", async () => {
		const { discoverJdkHome } =
			await import("../../../clients/lsp/jvm-runtime.js");
		const root = tmpDir();
		fakeJdk(root, "jdk-17.0.9");
		const newer = fakeJdk(root, "jdk-21.0.11");
		fakeJdk(root, "jdk-18.0.2");
		expect(discoverJdkHome([root], undefined)).toBe(newer);
	});

	it("ignores JDKs below the minimum major (17)", async () => {
		const { discoverJdkHome } =
			await import("../../../clients/lsp/jvm-runtime.js");
		const root = tmpDir();
		fakeJdk(root, "jdk1.8.0_402"); // legacy 8 — too old for jdtls
		fakeJdk(root, "jdk-11.0.20"); // 11 — too old
		expect(discoverJdkHome([root], undefined)).toBeUndefined();
	});

	it("honours an explicit JAVA_HOME over scanned roots", async () => {
		const { discoverJdkHome } =
			await import("../../../clients/lsp/jvm-runtime.js");
		const root = tmpDir();
		fakeJdk(root, "jdk-21.0.11");
		const javaHomeRoot = tmpDir();
		const javaHome = fakeJdk(javaHomeRoot, "my-jdk-17");
		expect(discoverJdkHome([root], javaHome)).toBe(javaHome);
	});

	it("returns undefined when no JDK exists", async () => {
		const { discoverJdkHome } =
			await import("../../../clients/lsp/jvm-runtime.js");
		expect(discoverJdkHome([tmpDir()], undefined)).toBeUndefined();
	});

	it("returns undefined when JAVA_HOME points at a non-JDK", async () => {
		const { discoverJdkHome } =
			await import("../../../clients/lsp/jvm-runtime.js");
		const bogus = tmpDir(); // no bin/java
		expect(discoverJdkHome([tmpDir()], bogus)).toBeUndefined();
	});
});

describe("jvm-runtime — resolveJavaRuntimeEnv (#241)", () => {
	const dirs: string[] = [];
	let savedJavaHome: string | undefined;

	function tmpDir(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-jdkenv-"));
		dirs.push(dir);
		allowedFsRoots.push(dir);
		return dir;
	}

	beforeEach(async () => {
		const { _resetJvmRuntimeCacheForTests } =
			await import("../../../clients/lsp/jvm-runtime.js");
		_resetJvmRuntimeCacheForTests();
		const { resetDispatchAvailabilityState } =
			await import("../../../clients/dispatch/runners/utils/runner-helpers.js");
		resetDispatchAvailabilityState();
		safeSpawnAsync.mockReset();
		logLatencySpy.mockReset();
		// See the first describe block: clear the host's real JAVA_HOME so
		// `resolveJavaRuntimeEnv`'s unfenced `discoverJdkHome()` call can't pick
		// up an actual JDK on a dev/CI box; tests that need one set it back
		// explicitly, pointed at a fenced tmp dir.
		savedJavaHome = process.env.JAVA_HOME;
		delete process.env.JAVA_HOME;
		vi.useFakeTimers({ toFake: ["Date"] });
	});

	afterEach(() => {
		vi.useRealTimers();
		if (savedJavaHome === undefined) delete process.env.JAVA_HOME;
		else process.env.JAVA_HOME = savedJavaHome;
		for (const dir of dirs.splice(0)) {
			removeTempDirSync(dir);
		}
	});

	it("injects nothing when java is already on PATH", async () => {
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) =>
			isJavaProbe(cmd, args) ? okResult : javaAbsentResult,
		);
		const { resolveJavaRuntimeEnv } =
			await import("../../../clients/lsp/jvm-runtime.js");
		expect(await resolveJavaRuntimeEnv()).toBeUndefined();
	});

	it("injects JAVA_HOME + PATH from a discovered JDK when java is absent", async () => {
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) =>
			isJavaProbe(cmd, args) ? javaAbsentResult : javaAbsentResult,
		);
		const { resolveJavaRuntimeEnv } =
			await import("../../../clients/lsp/jvm-runtime.js");
		const home = path.join(tmpDir(), "jdk-21");
		fs.mkdirSync(path.join(home, "bin"), { recursive: true });
		fs.writeFileSync(
			path.join(
				home,
				"bin",
				process.platform === "win32" ? "java.exe" : "java",
			),
			"",
		);
		// JAVA_HOME has top discovery priority, so this exercises the env overlay
		// deterministically regardless of the host's real JDK installs.
		process.env.JAVA_HOME = home;

		const env = await resolveJavaRuntimeEnv();
		expect(env?.JAVA_HOME).toBe(home);
		expect(env?.PATH?.startsWith(path.join(home, "bin") + path.delimiter)).toBe(
			true,
		);
	});

	// Recurrence (#6168): an empty PATH left a trailing separator.
	it("leaves no empty entry when the inherited PATH is empty", async () => {
		safeSpawnAsync.mockImplementation(async () => javaAbsentResult);
		const { resolveJavaRuntimeEnv } =
			await import("../../../clients/lsp/jvm-runtime.js");
		const home = path.join(tmpDir(), "jdk-21");
		fs.mkdirSync(path.join(home, "bin"), { recursive: true });
		fs.writeFileSync(
			path.join(
				home,
				"bin",
				process.platform === "win32" ? "java.exe" : "java",
			),
			"",
		);
		process.env.JAVA_HOME = home;
		const saved = process.env.PATH;
		process.env.PATH = "";
		try {
			const env = await resolveJavaRuntimeEnv();
			expect(env?.PATH).toBe(path.join(home, "bin"));
		} finally {
			process.env.PATH = saved;
		}
	});

	it("memoizes a durable verdict across calls", async () => {
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) =>
			isJavaProbe(cmd, args) ? okResult : javaAbsentResult,
		);
		const { resolveJavaRuntimeEnv } =
			await import("../../../clients/lsp/jvm-runtime.js");
		await resolveJavaRuntimeEnv();
		await resolveJavaRuntimeEnv();
		const javaProbes = safeSpawnAsync.mock.calls.filter(([cmd, args]) =>
			isJavaProbe(cmd, args),
		).length;
		expect(javaProbes).toBe(1);
	});

	/**
	 * THE regression proof (#1538): the `java` probe times out (a transient
	 * host-side 5 s budget expiry, the #1467 latch family's benign-direction
	 * sibling) and no JDK is discoverable on this host. Pre-fix, the timeout
	 * was indistinguishable from a genuine absence — both cached
	 * `{ value: undefined }` forever, pinning whatever ambient `JAVA_HOME` (or
	 * lack of one) happened to be in effect for the rest of the session.
	 * Post-fix, a transient verdict must not be cached: this call must FAIL on
	 * pre-fix code, which returns `undefined` from BOTH calls with only one
	 * probe recorded (latched after the first).
	 *
	 * Review-round addition: the in-cooldown call between the two probes is
	 * the exact shape a real jdtls retry hits. jdtls's failed-spawn cooldown
	 * (`BROKEN_BASE_COOLDOWN_MS`, `clients/lsp/index.ts`) is ~15-20s, inside
	 * this probe's 30s transient cooldown, so the FIRST retry after a stall
	 * always lands here. `AvailabilityLatch.read()` returns `false` (not
	 * `null`) for that in-cooldown call — indistinguishable at that layer from
	 * a durable "not found" — so a naive caller launders it into `_cachedEnv`
	 * anyway, one call deeper than the original bug. Proven by: the in-cooldown
	 * call must not add a probe, AND a later call past the cooldown must still
	 * re-probe (proof `_cachedEnv` was never written by the in-cooldown call).
	 * It must also leave an `availability_decision` record — the reviewer's
	 * "zero record in latency.log" finding.
	 */
	it("a timed-out probe is not cached: retried on the next demand call", async () => {
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) =>
			isJavaProbe(cmd, args) ? timeoutResult : javaAbsentResult,
		);
		const { resolveJavaRuntimeEnv } =
			await import("../../../clients/lsp/jvm-runtime.js");

		expect(await resolveJavaRuntimeEnv()).toBeUndefined();

		// An IMMEDIATE re-call lands inside the transient cooldown (the
		// jdtls-retry shape above). It must not spawn a second probe...
		expect(await resolveJavaRuntimeEnv()).toBeUndefined();
		const probesDuringCooldown = safeSpawnAsync.mock.calls.filter(
			([cmd, args]) => isJavaProbe(cmd, args),
		).length;
		expect(probesDuringCooldown).toBe(1);
		// Advance past the cooldown to prove the in-cooldown call above never
		// latched anything into `_cachedEnv`: pre-#1538-round-2, that call would
		// have written `_cachedEnv = { value: undefined }`, and THIS call would
		// short-circuit on it without probing — the assertion below would fail
		// (probes would stay at 1 forever).
		advancePastCooldown();
		expect(await resolveJavaRuntimeEnv()).toBeUndefined();

		const javaProbes = safeSpawnAsync.mock.calls.filter(([cmd, args]) =>
			isJavaProbe(cmd, args),
		).length;
		expect(javaProbes).toBeGreaterThan(1);
	});

	it("a genuine absence (no JDK, no java) caches: not re-probed", async () => {
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) =>
			isJavaProbe(cmd, args) ? javaAbsentResult : javaAbsentResult,
		);
		const { resolveJavaRuntimeEnv } =
			await import("../../../clients/lsp/jvm-runtime.js");

		expect(await resolveJavaRuntimeEnv()).toBeUndefined();
		expect(await resolveJavaRuntimeEnv()).toBeUndefined();

		const javaProbes = safeSpawnAsync.mock.calls.filter(([cmd, args]) =>
			isJavaProbe(cmd, args),
		).length;
		expect(javaProbes).toBe(1);
		// The command is absent: a genuine, latched absence read from the probe.
		expect(decisions().at(-1)?.metadata).toMatchObject({
			tool: "java",
			outcome: "missing",
			cause: "not-found",
			latched: true,
			classifiedBy: "probe",
		});
	});

	// Recurrence (#5410): a `java` on PATH that fails its version probe (the
	// macOS stub with no JDK) read as present under the old `which java`, so the
	// discovered JDK's overlay was never applied.
	it("a java on PATH that rejects its version probe falls through to the discovered JDK", async () => {
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) =>
			isJavaProbe(cmd, args) ? rejectedResult : javaAbsentResult,
		);
		const { resolveJavaRuntimeEnv } =
			await import("../../../clients/lsp/jvm-runtime.js");
		const home = path.join(tmpDir(), "jdk-21");
		fs.mkdirSync(path.join(home, "bin"), { recursive: true });
		fs.writeFileSync(path.join(home, "bin", JAVA_EXE), "");
		process.env.JAVA_HOME = home;

		expect((await resolveJavaRuntimeEnv())?.JAVA_HOME).toBe(home);
	});

	it("recovers after a transient failure: a later successful probe is used, not the stall", async () => {
		let call = 0;
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) => {
			if (isJavaProbe(cmd, args)) {
				call += 1;
				return call === 1 ? timeoutResult : okResult;
			}
			return javaAbsentResult;
		});
		const { resolveJavaRuntimeEnv } =
			await import("../../../clients/lsp/jvm-runtime.js");

		// First call: probe stalls, no JDK discoverable — falls back to
		// undefined (no override) for THIS call, but must not cache it.
		expect(await resolveJavaRuntimeEnv()).toBeUndefined();
		// An immediate in-cooldown retry (the real jdtls-retry shape) must not
		// spawn a probe, and — the point of this test — must not launder the
		// transient verdict into the session cache either.
		expect(await resolveJavaRuntimeEnv()).toBeUndefined();
		const probesDuringCooldown = safeSpawnAsync.mock.calls.filter(
			([cmd, args]) => isJavaProbe(cmd, args),
		).length;
		expect(probesDuringCooldown).toBe(1);
		// Past the transient cooldown: `java` is reachable again — correctly
		// discovered and (since java is now on PATH) still no override needed,
		// but this time as a DURABLE verdict, proven by the probe having run
		// again. If the in-cooldown call above had wrongly cached `undefined`,
		// this call would short-circuit on `_cachedEnv` and never re-probe.
		advancePastCooldown();
		expect(await resolveJavaRuntimeEnv()).toBeUndefined();

		const javaProbes = safeSpawnAsync.mock.calls.filter(([cmd, args]) =>
			isJavaProbe(cmd, args),
		).length;
		expect(javaProbes).toBe(2);

		// Now durable: a third call must not probe again.
		expect(await resolveJavaRuntimeEnv()).toBeUndefined();
		const javaProbesAfter = safeSpawnAsync.mock.calls.filter(([cmd, args]) =>
			isJavaProbe(cmd, args),
		).length;
		expect(javaProbesAfter).toBe(2);
	});

	/**
	 * MEDIUM (review round): without a shared in-flight promise, two concurrent
	 * `resolveJavaRuntimeEnv` calls each fire their own 5s probe — the shape a
	 * multi-root Java project hits spawning jdtls per root, and (post-blocker-fix)
	 * a shape that recurs every time a transient cooldown expires, not just once
	 * at startup. Mirrors `clients/package-manager.ts`'s `inFlightProbes` pattern
	 * (the #1496 sibling this fix already cites).
	 */
	it("concurrent calls share one probe", async () => {
		let spawnCount = 0;
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) => {
			if (isJavaProbe(cmd, args)) {
				spawnCount += 1;
				return okResult;
			}
			return javaAbsentResult;
		});
		const { resolveJavaRuntimeEnv } =
			await import("../../../clients/lsp/jvm-runtime.js");

		const results = await Promise.all([
			resolveJavaRuntimeEnv(),
			resolveJavaRuntimeEnv(),
			resolveJavaRuntimeEnv(),
		]);

		expect(results).toEqual([undefined, undefined, undefined]);
		expect(spawnCount).toBe(1);
	});
});
