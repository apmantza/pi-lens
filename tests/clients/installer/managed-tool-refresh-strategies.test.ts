/**
 * Periodic refresh for the NON-npm managed-tool strategies (#1747).
 *
 * #1730/PR #1746 unfroze the npm entries. The other five strategies stayed
 * frozen on day-one versions because `installTool` only runs when a tool is
 * absent: 27 github entries kept the release they resolved on first install, 6
 * pip entries kept whatever `pip install --user` picked, and the archive/maven
 * entries kept whatever pin was in the registry the day they landed — even
 * after this repo bumped it.
 *
 * These tests pin the policy per strategy, in the shape #1730's tests pin the
 * npm one:
 *   - a stale stamp produces exactly ONE refresh attempt;
 *   - a fresh stamp produces none;
 *   - a failed refresh degrades once, keeps the installed copy serving, and
 *     does not poison the next attempt;
 *   - github re-resolution is bounded: an unchanged tag or a 304 downloads
 *     nothing, and the ETag is replayed as `If-None-Match`;
 *   - archive/maven compare the REGISTRY pin and touch the network only when
 *     it moved.
 *
 * `node:https` and `safeSpawnAsync` are mocked so network calls and spawns can
 * be counted exactly. Everything else — the stamp file, the presence checks,
 * the cadence arithmetic — runs for real against a temp `PI_LENS_HOME`.
 *
 * #2182: this file flaked when run combined with the two
 * `tests/clients/degradation-ledger*.test.ts` files under real machine
 * contention. Root cause: several tests here await real-shaped async work
 * (multiple sequential mocked spawns, real filesystem I/O against a temp
 * `PI_LENS_HOME`) that stays well under vitest's default 5000ms testTimeout
 * on a quiet host but starves past it under load — and a timed-out test's
 * promise chain keeps running (vitest doesn't cancel it), so the straggler
 * resolves later and mutates the shared spawn/degradation mocks mid a LATER,
 * unrelated test. First diagnosed and fixed for one test ("re-arms across
 * sessions...") in #2216 with a per-test timeout override; verifying that
 * fix under heavier synthetic load (14-16 concurrent CPU-load workers,
 * several rounds) turned up more instances of the same shape — "pip
 * strategy > upgrades a stale package with -U" (genuine work measured at
 * 8932ms with the budget temporarily raised to 30s), "pip strategy >
 * degrades when the upgrade leaves a binary that cannot report a version"
 * (15086ms — two sequential mocked spawns instead of one), and
 * "verification-budget delivery ... delivers a pip tool's custom budget to
 * both version probes" (timed out at 5000ms, then corrupted the very next
 * gem-budget test's result the same way #2216 first diagnosed).
 *
 * The 8932ms/15086ms figures above are LOAD-INDUCED, not this file's normal
 * cost: on a quiet host the same two tests measure 552ms and 348ms (this
 * file's full 43-test run completes in 3.3-4.0s of test time). They're the
 * genuine work observed under sustained 14-16 concurrent CPU-load workers,
 * which is the scenario this fix has to survive.
 *
 * Rather than keep annotating individual tests as each one gets caught by a
 * heavier load sample, `vi.setConfig` below raises the DEFAULT test timeout
 * for the WHOLE file once — the single mechanism the next flake report
 * should point at (#2182 acceptance criterion 2), sized with real margin
 * over the slowest genuine-work measurement observed (15086ms). No test in
 * this file carries its own `it(..., N)` override alongside it — a test
 * that needs more than the file default gets a bigger default, not a second
 * mechanism. This isn't a phased vitest project: the existing
 * "timing-sensitive" lane is reserved for `measureMaxSyncBlockMs` sampler
 * tests (see tests/config/timing-sensitive-coverage.test.ts), and this file
 * uses neither the sampler nor a real process spawn, so it fits neither that
 * lane nor "lsp-spawn-heavy".
 *
 * One residual symptom did NOT fit this budget-correction shape: "gem
 * strategy > re-runs the install command" lost a recorded spawn under the
 * 16-worker run while finishing in ~3s itself — never near any timeout. That
 * points at a genuinely shared `installSpawns()`/`TEST_HOME` mutable-state
 * race between concurrent-in-time promise settlement, not a starved budget.
 * Left uninvestigated and named on the #2182 issue thread as a remaining
 * item; it needs its own root-cause pass, not a bigger number here.
 */

import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { createArchivePinScope } from "../../support/archive-pin.js";
import { withEnv } from "../../support/with-env.js";

// #2182: raises this FILE's default test timeout from vitest's 5000ms to
// 25_000ms — see the file header for the measurements this margin is sized
// against (25000/15086 = 1.66x over the slowest genuine-work run observed).
// This is the ONLY timeout override in the file — no per-test `it(..., N)`
// coexists with it; a test that needs a bigger number than this raises the
// default, it doesn't add a second mechanism next to it (#2182 AC2).
// `resetConfig` in `afterAll` scopes the change back to this file alone so
// it can't leak into a later file reusing the same worker.
vi.setConfig({ testTimeout: 25_000 });
afterAll(() => {
	vi.resetConfig();
});

vi.unmock("../../../clients/installer/index.js");

const TEST_HOME = vi.hoisted(() => {
	const nodeOs = require("node:os") as typeof import("node:os");
	const nodePath = require("node:path") as typeof import("node:path");
	const nodeFs = require("node:fs") as typeof import("node:fs");
	const dir = nodeFs.mkdtempSync(
		nodePath.join(nodeOs.tmpdir(), "pi-lens-1747-"),
	);
	// TOOLS_DIR / GITHUB_BIN_DIR are module-level consts, so the override must
	// land before the installer module is imported.
	process.env.PI_LENS_HOME = dir;
	return dir;
});

const { spawnMock, sessionLogSpy, httpsGetMock, renameMock } = vi.hoisted(
	() => ({
		spawnMock: vi.fn(),
		sessionLogSpy: vi.fn(),
		httpsGetMock: vi.fn(),
		renameMock: vi.fn(),
	}),
);

// Every method delegates to the REAL `node:fs/promises` except `rename`,
// which defaults to the real implementation too but is reconfigurable per
// test (#1759 review R3/R4). ESM builtins can't be `vi.spyOn`'d at runtime
// ("Module namespace is not configurable" — ESM's live-binding rule), so the
// only way to make ONE rename call fail on demand is to mock the module at
// load time and keep the mock a controllable passthrough by default.
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	renameMock.mockImplementation((...args: Parameters<typeof actual.rename>) =>
		actual.rename(...args),
	);
	const mocked = { ...actual, rename: renameMock };
	return { ...mocked, default: mocked };
});

vi.mock("../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/safe-spawn.js")>()),
	safeSpawn: vi.fn(() => ({ stdout: "", stderr: "", status: 0 })),
	safeSpawnAsync: spawnMock,
	resetSafeSpawnWindowsCommandCache: vi.fn(),
}));

vi.mock("node:https", () => ({
	default: { get: httpsGetMock },
	get: httpsGetMock,
}));

vi.mock("../../../clients/sessionstart-logger.js", () => ({
	logSessionStart: sessionLogSpy,
	flushSessionStartLog: async () => {},
	flushSessionStartLogSync: () => {},
	SESSIONSTART_LOG_FILE: "",
}));

import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	resetUserNotifier,
	wireUserNotifier,
} from "../../../clients/user-notify.js";
import {
	checkProbeCache,
	flushProbeCache,
	getRefreshableManagedTools,
	installedFileStamp,
	installTool,
	resetProbeCacheStateForTesting,
	resolveArchiveUrl,
	swapExtractedDir,
	TOOLS,
	getAllToolStatuses,
	updateProbeCache,
	verifyToolBinary,
} from "../../../clients/installer/index.js";
import {
	getManagedToolRefreshStatePath,
	runManagedToolRefresh,
} from "../../../clients/installer/managed-tool-refresh.js";
import { resetManagedToolRefreshSession } from "../../../clients/installer/managed-tool-refresh-session.js";
import {
	resetZizmorTokenAvailability,
	resolveZizmorGitHubToken,
} from "../../../clients/zizmor-config.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";

const TOOLS_DIR = path.join(TEST_HOME, "tools");
const BIN_DIR = path.join(TEST_HOME, "bin");
const PROBE_CACHE_PATH = path.join(TEST_HOME, "probe-cache.json");
const STATE_PATH = getManagedToolRefreshStatePath();
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

const SPOTBUGS_PIN =
	"https://github.com/spotbugs/spotbugs/releases/download/4.10.2/spotbugs-4.10.2.tgz";
const KTFMT_PIN =
	"https://repo1.maven.org/maven2:com.facebook:ktfmt:0.63:with-dependencies";

// --- fixtures -------------------------------------------------------------

/** Put a managed-bin artifact where `findGitHubToolPath` looks for it. */
function installManagedBin(binaryName: string): void {
	fs.mkdirSync(BIN_DIR, { recursive: true });
	for (const name of [binaryName, `${binaryName}.exe`]) {
		fs.writeFileSync(path.join(BIN_DIR, name), "#!/bin/sh\nexit 0\n");
	}
}

/** The record's fingerprint of a file, as a successful refresh wrote it. */
function fileStamp(file: string): string {
	const stat = fs.statSync(file);
	return `${stat.size}:${stat.mtimeMs}`;
}

function installSpotbugsTree(): string {
	const launcher = path.join(TOOLS_DIR, "spotbugs", "bin", "spotbugs");
	fs.mkdirSync(path.dirname(launcher), { recursive: true });
	for (const name of [launcher, `${launcher}.bat`]) {
		fs.writeFileSync(name, "#!/bin/sh\nexit 0\n");
	}
	return fileStamp(process.platform === "win32" ? `${launcher}.bat` : launcher);
}

function installKtfmtJar(): string {
	fs.mkdirSync(BIN_DIR, { recursive: true });
	const jar = path.join(BIN_DIR, "ktfmt.jar");
	fs.writeFileSync(jar, "jar");
	return fileStamp(jar);
}

/** Record a pip/gem tool in the persisted probe cache, pointing at a real file. */
function installProbeCached(toolId: string): void {
	fs.mkdirSync(TEST_HOME, { recursive: true });
	const binPath = path.join(TEST_HOME, `${toolId}-bin`);
	fs.writeFileSync(binPath, "");
	const existing = fs.existsSync(PROBE_CACHE_PATH)
		? JSON.parse(fs.readFileSync(PROBE_CACHE_PATH, "utf-8"))
		: {};
	existing[toolId] = { path: binPath, mtimeMs: 1, cachedAt: NOW };
	fs.writeFileSync(PROBE_CACHE_PATH, JSON.stringify(existing));
	resetProbeCacheStateForTesting();
}

function writeState(tools: Record<string, unknown>): void {
	fs.mkdirSync(TOOLS_DIR, { recursive: true });
	fs.writeFileSync(STATE_PATH, JSON.stringify({ version: 1, tools }, null, 2));
}

function readState(): Record<
	string,
	{
		checkedAt: number;
		version?: string;
		resolutionId?: string;
		etag?: string;
		failed?: boolean;
		file?: string;
		rejected?: { id: string; at: number };
	}
> {
	return JSON.parse(fs.readFileSync(STATE_PATH, "utf-8")).tools;
}

// --- https mock -----------------------------------------------------------

interface FakeResponse {
	statusCode: number;
	headers?: Record<string, string | string[] | undefined>;
	body?: Buffer | string;
}

let httpsRoutes: Array<{
	match: (url: string) => boolean;
	respond: (
		url: string,
		headers: Record<string, string>,
	) => FakeResponse | "error";
}> = [];

function httpsUrls(): string[] {
	return httpsGetMock.mock.calls.map(([url]) => String(url));
}

function httpsHeadersFor(urlFragment: string): Record<string, string> {
	const call = httpsGetMock.mock.calls.find(([url]) =>
		String(url).includes(urlFragment),
	);
	return (call?.[1]?.headers ?? {}) as Record<string, string>;
}

httpsGetMock.mockImplementation(
	(
		url: string,
		options: { headers?: Record<string, string> },
		callback: (res: unknown) => void,
	) => {
		const request = new EventEmitter();
		const route = httpsRoutes.find((candidate) => candidate.match(url));
		queueMicrotask(() => {
			if (!route) {
				request.emit("error", new Error(`no route for ${url}`));
				return;
			}
			const outcome = route.respond(url, options.headers ?? {});
			if (outcome === "error") {
				request.emit("error", new Error(`network down for ${url}`));
				return;
			}
			const res = new EventEmitter() as EventEmitter & {
				statusCode: number;
				headers: Record<string, string | string[] | undefined>;
				resume: () => void;
			};
			res.statusCode = outcome.statusCode;
			res.headers = outcome.headers ?? {};
			res.resume = () => {};
			callback(res);
			queueMicrotask(() => {
				if (outcome.body !== undefined) {
					res.emit("data", Buffer.from(outcome.body));
				}
				res.emit("end");
			});
		});
		return request;
	},
);

/** A `releases/latest` route for shfmt returning `tag`, plus its asset. */
function routeGitHubRelease(
	tag: string,
	options: { etag?: string; notModified?: boolean } = {},
): void {
	httpsRoutes.push({
		match: (url) => url.startsWith("https://api.github.com/"),
		respond: (_url, headers) => {
			if (options.notModified && headers["If-None-Match"]) {
				return {
					statusCode: 304,
					headers: options.etag
						? { etag: options.etag }
						: ({} as Record<string, string>),
				};
			}
			return {
				statusCode: 200,
				headers: options.etag
					? { etag: options.etag }
					: ({} as Record<string, string>),
				body: JSON.stringify({
					tag_name: tag,
					assets: [
						{
							name: `shfmt_${tag}_linux_amd64`,
							browser_download_url: `https://github.com/mvdan/sh/releases/download/${tag}/shfmt_${tag}_linux_amd64`,
						},
						{
							name: `shfmt_${tag}_windows_amd64.exe`,
							browser_download_url: `https://github.com/mvdan/sh/releases/download/${tag}/shfmt_${tag}_windows_amd64.exe`,
						},
						{
							name: `shfmt_${tag}_darwin_amd64`,
							browser_download_url: `https://github.com/mvdan/sh/releases/download/${tag}/shfmt_${tag}_darwin_amd64`,
						},
					],
				}),
			};
		},
	});
	httpsRoutes.push({
		match: (url) => url.includes("github.com/mvdan/sh/releases/download"),
		respond: () => ({ statusCode: 200, body: Buffer.from("fake-binary") }),
	});
}

function routeGitHubFailure(
	statusCode = 403,
	headers: Record<string, string | string[] | undefined> = {},
): void {
	httpsRoutes.push({
		match: (url) => url.startsWith("https://api.github.com/"),
		respond: () => ({
			statusCode,
			headers,
			body: "rate limit details must not leak",
		}),
	});
}

function routeGitHubRateLimit(): void {
	routeGitHubFailure(403, { "x-ratelimit-remaining": "0" });
}

function assetDownloads(): string[] {
	return httpsUrls().filter((url) => url.includes("/releases/download/"));
}

function apiCalls(): string[] {
	return httpsUrls().filter((url) => url.startsWith("https://api.github.com/"));
}

// --- spawn mock -----------------------------------------------------------

/**
 * Answer every spawn with `status: 0` unless the command matches `failing`.
 * Recorded so the test can assert exactly which package-manager invocations ran.
 */
function stubSpawn(options: { fail?: RegExp } = {}): void {
	spawnMock.mockImplementation(async (command: string, args: string[]) => {
		const line = `${command} ${(args ?? []).join(" ")}`;
		if (args?.includes("--user-base")) {
			return { stdout: userBase(), stderr: "", status: 0 };
		}
		if (options.fail?.test(line)) {
			return { stdout: "", stderr: `boom: ${line}`, status: 1 };
		}
		return { stdout: "1.2.3", stderr: "", status: 0 };
	});
}

/** A `pip --user` prefix holding the launcher an upgrade writes. */
function userBase(): string {
	const dir = path.join(TEST_HOME, "userbase");
	const bin = path.join(dir, process.platform === "win32" ? "Scripts" : "bin");
	fs.mkdirSync(bin, { recursive: true });
	for (const name of ["ruff", "ruff.exe"]) {
		fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
	}
	return dir;
}

function spawnLines(): string[] {
	return spawnMock.mock.calls.map(
		([command, args]) => `${command} ${(args ?? []).join(" ")}`,
	);
}

/** Spawns that are a package-manager install/upgrade, not a version probe. */
function installSpawns(): string[] {
	return spawnLines().filter((line) =>
		/\binstall\b|\bupdate\b|\bupgrade\b/.test(line),
	);
}

function degradationCount(): number {
	return (
		getDegradationSummary().find((g) => g.kind === "managed-tool-refresh")
			?.count ?? 0
	);
}

function githubRateLimitCount(): number {
	return (
		getDegradationSummary().find((g) => g.kind === "github-api-rate-limit")
			?.count ?? 0
	);
}

function zizmorSuppressionCount(): number {
	return (
		getDegradationSummary().find((g) => g.kind === "zizmor-offline")?.count ?? 0
	);
}

function zizmorSuppressionSubjects(): string[] {
	return (
		getDegradationSummary()
			.find((g) => g.kind === "zizmor-offline")
			?.latestReasons.map((reason) => reason.subject) ?? []
	);
}

function degradationSubjects(): string[] {
	return (
		getDegradationSummary()
			.find((g) => g.kind === "managed-tool-refresh")
			?.latestReasons.map((r) => r.subject) ?? []
	);
}

function logRows(): string[] {
	return sessionLogSpy.mock.calls.map(([message]) => String(message));
}

/**
 * Every OTHER refreshable tool gets a fresh stamp, so a test that installs one
 * fixture is asserting about that fixture and not racing 60 registry entries
 * for the single per-session slot.
 */
function freshenAllExcept(
	toolId: string,
	extra: Record<string, unknown> = {},
): void {
	const tools: Record<string, unknown> = {};
	for (const tool of getRefreshableManagedTools()) {
		if (tool.toolId === toolId) continue;
		tools[tool.toolId] = { checkedAt: NOW };
	}
	writeState({ ...tools, ...extra });
}

const archivePins = createArchivePinScope({ TOOLS, resolveArchiveUrl });
const pinArchiveBody = (toolId: string, body: Buffer): void => {
	archivePins.pin(toolId, body);
};

let originalPath: string | undefined;
let fakeBin: string | undefined;
let restoreDisableToolInstall: () => void;
let restoreTokenEnv: () => void;

beforeEach(() => {
	fs.rmSync(TOOLS_DIR, { recursive: true, force: true });
	fs.rmSync(BIN_DIR, { recursive: true, force: true });
	fs.rmSync(PROBE_CACHE_PATH, { force: true });
	fs.mkdirSync(TOOLS_DIR, { recursive: true });
	httpsRoutes = [];
	httpsGetMock.mockClear();
	spawnMock.mockReset();
	sessionLogSpy.mockReset();
	resetDegradationLedger();
	resetManagedToolRefreshSession();
	resetZizmorTokenAvailability();
	resetProbeCacheStateForTesting();
	stubSpawn();
	// `installMavenTool` gates on a JRE via a PATH walk, so give it one.
	originalPath = process.env.PATH;
	fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-1747-java-"));
	for (const name of ["java", "java.exe"]) {
		fs.writeFileSync(path.join(fakeBin, name), "x");
	}
	// Availability probes must see only fixture binaries. In particular, an
	// ambient pipx must not redirect pip refreshes to the pipx strategy.
	process.env.PATH = fakeBin;
	delete process.env.PI_LENS_DISABLE_TOOL_REFRESH;
	delete process.env.PI_LENS_TOOL_REFRESH_MAX_PER_SESSION;
	// `vitest.config.*` defaults this to "1" globally so an ordinary test run
	// can never trigger a real install. `refreshManagedTool` now honors that
	// same kill switch (#1759 review F2), so these tests — which deliberately
	// exercise the archive/maven/github/pip/gem refresh-and-install paths
	// against mocked https/spawn — have to opt back in, the same way
	// `installer-lifecycle.integration.test.ts` does for its child process.
	restoreDisableToolInstall = withEnv({ PI_LENS_DISABLE_TOOL_INSTALL: "0" });
	// #5073: the github and zizmor token resolvers read these four before they
	// spawn `gh auth token`. An exported GH_TOKEN reds nine github cells, so
	// every case starts with them unset; afterEach restores the caller's values.
	// The key set matches the ENV_KEYS pin in zizmor-config.test.ts.
	restoreTokenEnv = withEnv({
		ZIZMOR_OFFLINE: undefined,
		ZIZMOR_GITHUB_TOKEN: undefined,
		GH_TOKEN: undefined,
		GITHUB_TOKEN: undefined,
	});
});

afterEach(() => {
	archivePins.restoreAll();
	if (fakeBin) fs.rmSync(fakeBin, { recursive: true, force: true });
	fakeBin = undefined;
	if (originalPath !== undefined) process.env.PATH = originalPath;
	restoreTokenEnv();
	restoreDisableToolInstall();
	delete process.env.PI_LENS_INSTALL_LOCK_TIMEOUT_MS;
	resetProjectTrust();
	vi.unstubAllEnvs();
});

afterAll(() => {
	fs.rmSync(TEST_HOME, { recursive: true, force: true });
});

// --- candidate derivation -------------------------------------------------

describe("candidate derivation covers every strategy", () => {
	it("derives all six strategies from the registry, not a hand-kept list", () => {
		const byStrategy = new Map<string, number>();
		for (const tool of getRefreshableManagedTools()) {
			byStrategy.set(tool.strategy, (byStrategy.get(tool.strategy) ?? 0) + 1);
		}
		// The five strategies #1730/#1746 left frozen.
		expect(byStrategy.get("github")).toBeGreaterThan(0);
		expect(byStrategy.get("pip")).toBeGreaterThan(0);
		expect(byStrategy.get("archive")).toBeGreaterThan(0);
		expect(byStrategy.get("maven")).toBeGreaterThan(0);
		expect(byStrategy.get("gem")).toBeGreaterThan(0);
		expect(byStrategy.get("npm")).toBeGreaterThan(0);
	});

	it("admits every registry entry whose coordinate can move on this platform", () => {
		const derived = new Set(
			getRefreshableManagedTools().map((tool) => tool.toolId),
		);
		const expected = TOOLS.filter(
			(tool) =>
				tool.installStrategy === "github" ||
				tool.installStrategy === "pip" ||
				tool.installStrategy === "gem" ||
				tool.installStrategy === "maven",
		).map((tool) => tool.id);
		// A single missing id here is the single-source-of-truth defect this
		// derivation exists to prevent.
		expect(expected.filter((id) => !derived.has(id))).toEqual([]);
	});

	it("records the registry pin as the resolution identity for archive and maven", () => {
		const byId = new Map(
			getRefreshableManagedTools().map((tool) => [tool.toolId, tool]),
		);
		expect(byId.get("spotbugs")?.pinnedCoordinate).toBe(SPOTBUGS_PIN);
		expect(byId.get("ktfmt")?.pinnedCoordinate).toBe(KTFMT_PIN);
		// github/pip/gem/npm resolve inside their own registry, so they carry none.
		expect(byId.get("shfmt")?.pinnedCoordinate).toBeUndefined();
		expect(byId.get("ruff")?.pinnedCoordinate).toBeUndefined();
	});

	it("never refreshes a tool pi-lens has not installed", async () => {
		// The registry offers plenty of refreshable entries...
		expect(getRefreshableManagedTools().length).toBeGreaterThan(30);
		// ...but nothing is on disk: no bin artifact, no probe cache, no
		// node_modules. A refresh here would be an unrequested install.
		const outcome = await runManagedToolRefresh(NOW);
		expect(outcome.skipped).toBe("no-candidates");
		expect(httpsUrls()).toEqual([]);
		expect(installSpawns()).toEqual([]);
	});
});

// --- github ---------------------------------------------------------------

describe("github strategy", () => {
	it("uses explicit GITHUB_TOKEN before GH_TOKEN and never probes gh on initial install", async () => {
		const restoreEnv = withEnv({
			GITHUB_TOKEN: "github-token",
			GH_TOKEN: "legacy-token",
		});
		try {
			routeGitHubRelease("v3.12.0");
			expect(await installTool("shfmt")).toBe(true);
			expect(httpsHeadersFor("api.github.com").Authorization).toBe(
				"Bearer github-token",
			);
			expect(
				spawnLines().filter((line) => line.startsWith("gh auth token")),
			).toEqual([]);
			const assetCall = httpsGetMock.mock.calls.find(([url]) =>
				String(url).includes("/releases/download/"),
			);
			expect(
				(assetCall?.[1] as { headers?: Record<string, string> } | undefined)
					?.headers?.Authorization,
			).toBeUndefined();
		} finally {
			restoreEnv();
		}
	});

	it("uses the authenticated gh credential for initial install metadata", async () => {
		spawnMock.mockImplementation(async (command: string, args: string[]) =>
			command === "gh" && args.join(" ") === "auth token"
				? { stdout: "initial-keyring-token\n", stderr: "", status: 0 }
				: { stdout: "1.2.3", stderr: "", status: 0 },
		);
		routeGitHubRelease("v3.12.0");

		expect(await installTool("shfmt")).toBe(true);
		expect(httpsHeadersFor("api.github.com").Authorization).toBe(
			"Bearer initial-keyring-token",
		);
		expect(
			spawnLines().filter((line) => line.startsWith("gh auth token")),
		).toHaveLength(1);
	});

	it("uses the authenticated gh credential for refresh metadata only", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: { checkedAt: NOW - 8 * DAY_MS, resolutionId: "v3.7.0" },
		});
		spawnMock.mockImplementation(async (command: string, args: string[]) =>
			command === "gh" && args.join(" ") === "auth token"
				? { stdout: "keyring-token\n", stderr: "", status: 0 }
				: { stdout: "1.2.3", stderr: "", status: 0 },
		);
		routeGitHubRelease("v3.12.0");

		await runManagedToolRefresh(NOW);

		expect(httpsHeadersFor("api.github.com").Authorization).toBe(
			"Bearer keyring-token",
		);
		const assetCall = httpsGetMock.mock.calls.find(([url]) =>
			String(url).includes("/releases/download/"),
		);
		expect(
			(assetCall?.[1] as { headers?: Record<string, string> } | undefined)
				?.headers?.Authorization,
		).toBeUndefined();
		expect(
			spawnLines().filter((line) => line.startsWith("gh auth token")),
		).toHaveLength(1);
	});

	it("does not attribute an installer-only transient gh probe to zizmor", async () => {
		spawnMock.mockImplementation(async (command: string) =>
			command === "gh"
				? {
						stdout: "",
						stderr: "probe stalled",
						status: null,
						error: new Error("timed out"),
						failure: "timeout",
						spawnFailure: { kind: "timeout" },
					}
				: { stdout: "1.2.3", stderr: "", status: 0 },
		);
		routeGitHubRelease("v3.12.0");

		expect(await installTool("shfmt")).toBe(true);
		expect(
			getDegradationSummary().some((group) =>
				group.latestReasons.some((reason) => reason.subject === "zizmor"),
			),
		).toBe(false);
		expect(logRows().join("\n")).not.toContain("zizmor-gh-token");
	});

	it("attributes a cached installer transient only when zizmor consumes it", async () => {
		spawnMock.mockImplementation(async (command: string) =>
			command === "gh"
				? {
						stdout: "",
						stderr: "probe stalled",
						status: null,
						error: new Error("timed out"),
						failure: "timeout",
						spawnFailure: { kind: "timeout" },
					}
				: { stdout: "1.2.3", stderr: "", status: 0 },
		);
		routeGitHubRelease("v3.12.0");

		expect(await installTool("shfmt")).toBe(true);
		expect(zizmorSuppressionCount()).toBe(0);
		expect(await resolveZizmorGitHubToken()).toBeUndefined();
		expect(zizmorSuppressionCount()).toBe(1);
		expect(zizmorSuppressionSubjects()).toEqual(["zizmor"]);
		expect(
			spawnLines().filter((line) => line.startsWith("gh auth token")),
		).toHaveLength(1);
	});

	it("does not replay a cached zizmor transient for installer consumption", async () => {
		spawnMock.mockImplementation(async (command: string) =>
			command === "gh"
				? {
						stdout: "",
						stderr: "probe stalled",
						status: null,
						error: new Error("timed out"),
						failure: "timeout",
						spawnFailure: { kind: "timeout" },
					}
				: { stdout: "1.2.3", stderr: "", status: 0 },
		);
		expect(await resolveZizmorGitHubToken()).toBeUndefined();
		expect(zizmorSuppressionCount()).toBe(1);
		routeGitHubRelease("v3.12.0");

		expect(await installTool("shfmt")).toBe(true);
		expect(zizmorSuppressionCount()).toBe(1);
		expect(zizmorSuppressionSubjects()).toEqual(["zizmor"]);
		expect(
			spawnLines().filter((line) => line.startsWith("gh auth token")),
		).toHaveLength(1);
	});

	it("re-arms consumer attribution after the session reset", async () => {
		spawnMock.mockImplementation(async (command: string) =>
			command === "gh"
				? {
						stdout: "",
						stderr: "probe stalled",
						status: null,
						error: new Error("timed out"),
						failure: "timeout",
						spawnFailure: { kind: "timeout" },
					}
				: { stdout: "1.2.3", stderr: "", status: 0 },
		);
		routeGitHubRelease("v3.12.0");
		expect(await installTool("shfmt")).toBe(true);
		expect(zizmorSuppressionCount()).toBe(0);

		resetZizmorTokenAvailability();
		expect(await resolveZizmorGitHubToken()).toBeUndefined();
		expect(zizmorSuppressionCount()).toBe(1);
		expect(
			spawnLines().filter((line) => line.startsWith("gh auth token")),
		).toHaveLength(2);
	});

	it("keeps anonymous metadata honest when gh has no authenticated token", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: { checkedAt: NOW - 8 * DAY_MS, resolutionId: "v3.7.0" },
		});
		spawnMock.mockImplementation(async (command: string) =>
			command === "gh"
				? { stdout: "", stderr: "not logged in", status: 1 }
				: { stdout: "1.2.3", stderr: "", status: 0 },
		);
		routeGitHubRelease("v3.12.0");

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: true, changed: true });
		expect(httpsHeadersFor("api.github.com").Authorization).toBeUndefined();
	});

	it("reports an actionable bounded diagnostic for anonymous GitHub rate limits", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: { checkedAt: NOW - 8 * DAY_MS, resolutionId: "v3.7.0" },
		});
		spawnMock.mockResolvedValue({
			stdout: "",
			stderr: "not logged in",
			status: 1,
		});
		routeGitHubRateLimit();

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false, changed: false });
		expect(logRows().join("\n")).toContain("rate limit exhausted");
		expect(logRows().join("\n")).toContain("gh auth login");
		expect(logRows().join("\n")).not.toContain("rate limit details");
		expect(degradationCount()).toBe(1);
	});

	it("recognizes mixed-case rate-limit response headers", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: { checkedAt: NOW - 8 * DAY_MS, resolutionId: "v3.7.0" },
		});
		spawnMock.mockResolvedValue({
			stdout: "",
			stderr: "not logged in",
			status: 1,
		});
		routeGitHubFailure(403, { "X-RateLimit-Remaining": "0" });

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false, changed: false });
		expect(logRows().join("\n")).toContain("rate limit exhausted");
		expect(githubRateLimitCount()).toBe(1);
	});

	it("recognizes an array-valued rate-limit response header", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: { checkedAt: NOW - 8 * DAY_MS, resolutionId: "v3.7.0" },
		});
		spawnMock.mockResolvedValue({
			stdout: "",
			stderr: "not logged in",
			status: 1,
		});
		routeGitHubFailure(403, { "x-ratelimit-remaining": ["0", "1"] });

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false, changed: false });
		expect(logRows().join("\n")).toContain("rate limit exhausted");
		expect(githubRateLimitCount()).toBe(1);
	});

	it("does not classify an exhausted response as anonymous when Authorization is present", async () => {
		const restoreEnv = withEnv({ GITHUB_TOKEN: "explicit-token" });
		try {
			routeGitHubFailure(403, { "X-Ratelimit-Remaining": "0" });
			expect(await installTool("shfmt")).toBe(false);
			expect(logRows().join("\n")).toContain(
				"release fetch failed: GitHub API HTTP 403",
			);
			expect(githubRateLimitCount()).toBe(0);
		} finally {
			restoreEnv();
		}
	});

	it("strips Authorization on a cross-host metadata redirect", async () => {
		const restoreEnv = withEnv({ GITHUB_TOKEN: "explicit-token" });
		let redirectedHeaders: Record<string, string> | undefined;
		try {
			httpsRoutes.push({
				match: (url) => url.startsWith("https://api.github.com/"),
				respond: () => ({
					statusCode: 302,
					headers: { location: "https://github.com/redirected-release" },
				}),
			});
			httpsRoutes.push({
				match: (url) => url === "https://github.com/redirected-release",
				respond: (_url, headers) => {
					redirectedHeaders = headers;
					return {
						statusCode: 200,
						body: JSON.stringify({
							tag_name: "v3.12.0",
							assets: [
								{
									name: "shfmt_v3.12.0_linux_amd64",
									browser_download_url:
										"https://github.com/mvdan/sh/releases/download/v3.12.0/shfmt_v3.12.0_linux_amd64",
								},
							],
						}),
					};
				},
			});
			httpsRoutes.push({
				match: (url) => url.includes("github.com/mvdan/sh/releases/download"),
				respond: () => ({ statusCode: 200, body: Buffer.from("fake-binary") }),
			});

			expect(await installTool("shfmt")).toBe(true);
			expect(redirectedHeaders?.Authorization).toBeUndefined();
		} finally {
			restoreEnv();
		}
	});

	it("keeps an anonymous unrelated GitHub 403 generic", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: { checkedAt: NOW - 8 * DAY_MS, resolutionId: "v3.7.0" },
		});
		spawnMock.mockResolvedValue({
			stdout: "",
			stderr: "not logged in",
			status: 1,
		});
		routeGitHubFailure();

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false, changed: false });
		expect(logRows().join("\n")).toContain(
			"release query failed: GitHub API HTTP 403",
		);
		expect(githubRateLimitCount()).toBe(0);
	});

	it("keeps an authenticated exhausted GitHub 403 generic", async () => {
		const restoreEnv = withEnv({ GITHUB_TOKEN: "explicit-token" });
		try {
			routeGitHubFailure(403, { "x-ratelimit-remaining": "0" });
			expect(await installTool("shfmt")).toBe(false);
			expect(logRows().join("\n")).toContain(
				"release fetch failed: GitHub API HTTP 403",
			);
			expect(githubRateLimitCount()).toBe(0);
		} finally {
			restoreEnv();
		}
	});

	it("re-resolves a stale release and installs the new tag", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: { checkedAt: NOW - 8 * DAY_MS, resolutionId: "v3.7.0" },
		});
		routeGitHubRelease("v3.12.0", { etag: 'W/"abc"' });

		const outcome = await runManagedToolRefresh(NOW);

		expect(apiCalls()).toHaveLength(1);
		expect(assetDownloads()).toHaveLength(1);
		expect(outcome.refreshed).toHaveLength(1);
		expect(outcome.refreshed[0]).toMatchObject({
			toolId: "shfmt",
			strategy: "github",
			previousVersion: undefined,
			currentVersion: "v3.12.0",
			changed: true,
			ok: true,
		});
		expect(readState().shfmt).toMatchObject({
			checkedAt: NOW,
			resolutionId: "v3.12.0",
			etag: 'W/"abc"',
		});
	});

	it("downloads nothing when the release tag has not moved", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: {
				file: fileStamp(path.join(BIN_DIR, "shfmt")),
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: "v3.12.0",
			},
		});
		routeGitHubRelease("v3.12.0", { etag: 'W/"same"' });

		const outcome = await runManagedToolRefresh(NOW);

		expect(apiCalls()).toHaveLength(1);
		expect(assetDownloads()).toEqual([]);
		expect(outcome.refreshed[0]).toMatchObject({ changed: false, ok: true });
		// #6509: an unchanged tool spawns only the token lookup, no start check.
		expect(spawnLines()).toEqual(["gh auth token"]);
	});

	it("replays the stored ETag and treats 304 as unchanged", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: {
				file: fileStamp(path.join(BIN_DIR, "shfmt")),
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: "v3.12.0",
				etag: 'W/"cached"',
			},
		});
		routeGitHubRelease("v3.99.0", { etag: 'W/"cached"', notModified: true });

		const outcome = await runManagedToolRefresh(NOW);

		expect(httpsHeadersFor("api.github.com")["If-None-Match"]).toBe(
			'W/"cached"',
		);
		expect(assetDownloads()).toEqual([]);
		expect(outcome.refreshed[0]).toMatchObject({ changed: false, ok: true });
		expect(readState().shfmt).toMatchObject({ resolutionId: "v3.12.0" });
	});

	it("refreshes nothing when the stamp is still fresh", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: { checkedAt: NOW - DAY_MS, resolutionId: "v3.12.0" },
		});
		routeGitHubRelease("v3.99.0");

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.skipped).toBe("nothing-due");
		expect(httpsUrls()).toEqual([]);
	});

	it("degrades once and keeps serving when the release query fails", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: {
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: "v3.7.0",
				version: "v3.7.0",
				etag: 'W/"old"',
			},
		});
		httpsRoutes.push({
			match: (url) => url.startsWith("https://api.github.com/"),
			respond: () => "error",
		});

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false, changed: false });
		expect(assetDownloads()).toEqual([]);
		expect(degradationCount()).toBe(1);
		expect(degradationSubjects()).toContain("shfmt");
		// The managed binary is untouched: availability never depends on refresh.
		expect(fs.existsSync(path.join(BIN_DIR, "shfmt"))).toBe(true);
		const stamp = readState().shfmt;
		expect(stamp.failed).toBe(true);
		expect(stamp.resolutionId).toBe("v3.7.0");
		// A failed run must not persist a validator: replaying it would make the
		// retry a 304 and skip the install that never happened.
		expect(stamp.etag).toBeUndefined();
	});

	it("drops the cached resolved path after a failed refresh, so a stale answer is not served (#1759 review R5)", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: {
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: "v3.7.0",
				version: "v3.7.0",
			},
		});
		// Seed the on-disk resolved-path cache with a decoy path — as if an
		// earlier, unrelated resolution had cached it — so this test can prove
		// the failure branch actually EVICTS it, not just that it exists.
		const decoyPath = path.join(TEST_HOME, "shfmt-decoy-stale-path");
		fs.writeFileSync(decoyPath, "decoy");
		await updateProbeCache("shfmt", decoyPath);
		expect(await checkProbeCache("shfmt")).toBe(decoyPath);

		httpsRoutes.push({
			match: (url) => url.startsWith("https://api.github.com/"),
			respond: () => "error",
		});

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false });
		// The pin: a failed refresh must not leave the stale decoy path cached —
		// the next resolution has to re-probe rather than trust a claim this
		// attempt just proved outdated.
		expect(await checkProbeCache("shfmt")).toBeUndefined();
	});

	it("degrades and stamps a failure — not a throw — when the release body has no assets array (#1759 review F3)", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: {
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: "v3.7.0",
				version: "v3.7.0",
			},
		});
		// A 200 with a tag but no `assets` field — not a network error, and not
		// a shape `JSON.parse` rejects, but one `pickReleaseAsset` used to throw
		// on (`.assets.find` on `undefined`), uncaught, skipping every stamp
		// write this candidate would otherwise get.
		httpsRoutes.push({
			match: (url) => url.startsWith("https://api.github.com/"),
			respond: () => ({
				statusCode: 200,
				body: JSON.stringify({ tag_name: "v3.12.0" }),
			}),
		});

		const outcome = await runManagedToolRefresh(NOW);

		// The run itself never throws out of `runManagedToolRefresh` — it is
		// reported as an ordinary failed attempt.
		expect(outcome.refreshed[0]).toMatchObject({ ok: false, changed: false });
		expect(assetDownloads()).toEqual([]);
		expect(degradationCount()).toBe(1);
		expect(degradationSubjects()).toContain("shfmt");
		// The starvation this closes: a FAILURE stamp applies the 24h retry
		// cooldown, so the next SESSION does not re-take the one-per-session
		// slot on the same permanently-malformed release.
		const stamp = readState().shfmt;
		expect(stamp).toBeDefined();
		expect(stamp.failed).toBe(true);

		// One session later (within the 24h retry window), the tool must NOT be
		// selected again — proving the stamp actually suppresses the retry, not
		// just that a stamp exists.
		resetManagedToolRefreshSession();
		httpsGetMock.mockClear();
		const nextSessionOutcome = await runManagedToolRefresh(NOW + 60_000);
		expect(nextSessionOutcome.skipped).toBe("nothing-due");
		expect(apiCalls()).toEqual([]);
	});

	it.each([
		["null", "null"],
		["an array", "[]"],
		["a bare string", '"just a string"'],
	])(
		"degrades and stamps a failure — not a throw — when the release body is %s (#1759 review R5)",
		async (_label, body) => {
			installManagedBin("shfmt");
			freshenAllExcept("shfmt", {
				shfmt: {
					checkedAt: NOW - 8 * DAY_MS,
					resolutionId: "v3.7.0",
					version: "v3.7.0",
				},
			});
			// `JSON.parse` accepts any of these — none is a parse error — but
			// `.tag_name` would throw reading off `null`/an array/a string,
			// uncaught, the same starvation shape F3 already closed for a missing
			// `assets` array on an otherwise-valid object.
			httpsRoutes.push({
				match: (url) => url.startsWith("https://api.github.com/"),
				respond: () => ({ statusCode: 200, body }),
			});

			const outcome = await runManagedToolRefresh(NOW);

			expect(outcome.refreshed[0]).toMatchObject({
				ok: false,
				changed: false,
			});
			expect(degradationCount()).toBe(1);
			expect(degradationSubjects()).toContain("shfmt");
			const stamp = readState().shfmt;
			expect(stamp).toBeDefined();
			expect(stamp.failed).toBe(true);
		},
	);

	it("degrades when the refreshed binary does not run", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: {
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: "v3.7.0",
				version: "v3.7.0",
			},
		});
		routeGitHubRelease("v3.12.0", { etag: 'W/"new"' });
		// The download succeeds, the asset is written, and the binary is broken.
		// (#2015: the post-refresh verification runs through `safeSpawnAsync`,
		// the same seam as every other spawn, so the broken-binary scenario
		// overrides it directly: the refreshed artifact's --version probe exits
		// nonzero while any other spawn keeps the beforeEach default.)
		const baseSpawn = spawnMock.getMockImplementation();
		spawnMock.mockImplementation(async (command: string, args: string[]) => {
			if ((args ?? []).includes("--version")) {
				return { stdout: "", stderr: "cannot execute", status: 126 };
			}
			return (
				baseSpawn?.(command, args) ?? { stdout: "1.2.3", stderr: "", status: 0 }
			);
		});

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false });
		expect(degradationCount()).toBe(1);
		const stamp = readState().shfmt;
		expect(stamp.failed).toBe(true);
		// The new tag is NOT recorded: recording it would make the next refresh
		// think the broken release is the installed one and never retry.
		expect(stamp.resolutionId).toBe("v3.7.0");
		expect(stamp.etag).toBeUndefined();
	});

	it("names the version it kept serving in the session log", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: {
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: "v3.7.0",
				version: "v3.7.0",
			},
		});
		httpsRoutes.push({
			match: (url) => url.startsWith("https://api.github.com/"),
			respond: () => "error",
		});

		await runManagedToolRefresh(NOW);

		expect(
			logRows().some(
				(row) =>
					row.includes("managed-tool-refresh shfmt") &&
					row.includes("keeping v3.7.0"),
			),
		).toBe(true);
	});
});

// --- pip / gem ------------------------------------------------------------

describe("pip strategy", () => {
	it("upgrades a stale package with -U, exactly once", async () => {
		installProbeCached("ruff");
		freshenAllExcept("ruff", {
			ruff: { checkedAt: NOW - 8 * DAY_MS, version: "0.5.0" },
		});

		const outcome = await runManagedToolRefresh(NOW);

		const upgrades = installSpawns().filter((line) => line.includes("ruff"));
		expect(upgrades).toHaveLength(1);
		// `-U` is the whole fix: without it pip leaves the installed copy alone.
		expect(upgrades[0]).toMatch(/install -U --user ruff/);
		expect(outcome.refreshed[0]).toMatchObject({
			toolId: "ruff",
			strategy: "pip",
			ok: true,
		});
	});

	it("refreshes nothing when the stamp is fresh", async () => {
		installProbeCached("ruff");
		freshenAllExcept("ruff", {
			ruff: { checkedAt: NOW - DAY_MS, version: "0.5.0" },
		});

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.skipped).toBe("nothing-due");
		expect(installSpawns()).toEqual([]);
	});

	it("degrades when the upgrade leaves a binary that cannot report a version", async () => {
		installProbeCached("ruff");
		freshenAllExcept("ruff", {
			ruff: { checkedAt: NOW - 8 * DAY_MS, version: "0.5.0" },
		});
		// The version probe answers before the upgrade and fails after it: the
		// upgrade replaced a working copy with one that cannot run.
		let probes = 0;
		spawnMock.mockImplementation(async (_command: string, args: string[]) => {
			if ((args ?? []).includes("--user-base")) {
				return { stdout: userBase(), stderr: "", status: 0 };
			}
			if ((args ?? []).includes("install")) {
				return { stdout: "", stderr: "", status: 0 };
			}
			probes += 1;
			return probes === 1
				? { stdout: "0.5.0", stderr: "", status: 0 }
				: { stdout: "", stderr: "cannot execute", status: 126 };
		});

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false });
		expect(degradationCount()).toBe(1);
		expect(logRows().join("\n")).toContain("the tool is now broken");
		// #6509: the upgrade replaced the copy 0.5.0 named, so nothing names it.
		expect(readState().ruff).toMatchObject({ failed: true });
		expect(readState().ruff.version).toBeUndefined();
	});

	it("degrades once and keeps the recorded version when pip fails", async () => {
		installProbeCached("ruff");
		freshenAllExcept("ruff", {
			ruff: { checkedAt: NOW - 8 * DAY_MS, version: "0.5.0" },
		});
		stubSpawn({ fail: /install -U --user ruff/ });

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false, changed: false });
		expect(degradationCount()).toBe(1);
		expect(degradationSubjects()).toContain("ruff");
		const stamp = readState().ruff;
		expect(stamp.failed).toBe(true);
		expect(stamp.version).toBe("0.5.0");
	});
});

describe("gem strategy", () => {
	it("re-runs the install command, which is gem's upgrade command", async () => {
		installProbeCached("rubocop");
		freshenAllExcept("rubocop", {
			rubocop: { checkedAt: NOW - 8 * DAY_MS, version: "1.60.0" },
		});

		const outcome = await runManagedToolRefresh(NOW);

		const installs = installSpawns().filter((line) => line.includes("rubocop"));
		expect(installs).toHaveLength(1);
		expect(installs[0]).toMatch(/^gem install rubocop --no-document$/);
		expect(outcome.refreshed[0]).toMatchObject({
			toolId: "rubocop",
			strategy: "gem",
			ok: true,
		});
	});

	it("degrades once when gem fails", async () => {
		installProbeCached("rubocop");
		freshenAllExcept("rubocop", {
			rubocop: { checkedAt: NOW - 8 * DAY_MS, version: "1.60.0" },
		});
		stubSpawn({ fail: /gem install rubocop/ });

		await runManagedToolRefresh(NOW);

		expect(degradationCount()).toBe(1);
		expect(degradationSubjects()).toContain("rubocop");
		expect(readState().rubocop.failed).toBe(true);
	});
});

// --- archive / maven ------------------------------------------------------

describe("archive and maven strategies compare the registry pin", () => {
	it("touches the network for archive only when the pin moved", async () => {
		installManagedBin("spotbugs");
		freshenAllExcept("spotbugs", {
			spotbugs: {
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: SPOTBUGS_PIN,
				file: installSpotbugsTree(),
			},
		});

		const outcome = await runManagedToolRefresh(NOW);

		expect(httpsUrls()).toEqual([]);
		expect(outcome.refreshed[0]).toMatchObject({
			toolId: "spotbugs",
			strategy: "archive",
			changed: false,
			ok: true,
		});
		expect(readState().spotbugs).toMatchObject({
			checkedAt: NOW,
			resolutionId: SPOTBUGS_PIN,
		});
	});

	it("reinstalls archive exactly once when the recorded pin is stale", async () => {
		installManagedBin("spotbugs");
		freshenAllExcept("spotbugs", {
			spotbugs: {
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: `${SPOTBUGS_PIN}-old`,
			},
		});
		httpsRoutes.push({
			match: (url) => url.includes("spotbugs"),
			respond: () => ({ statusCode: 200, body: Buffer.from("archive-bytes") }),
		});

		await runManagedToolRefresh(NOW);

		expect(httpsUrls().filter((url) => url === SPOTBUGS_PIN)).toHaveLength(1);
	});

	it("degrades once and keeps the old pin when the archive reinstall fails", async () => {
		installManagedBin("spotbugs");
		freshenAllExcept("spotbugs", {
			spotbugs: {
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: `${SPOTBUGS_PIN}-old`,
			},
		});
		httpsRoutes.push({
			match: (url) => url.includes("spotbugs"),
			respond: () => "error",
		});

		await runManagedToolRefresh(NOW);

		expect(degradationCount()).toBe(1);
		expect(degradationSubjects()).toContain("spotbugs");
		expect(
			getDegradationSummary().some(
				(group) => group.kind === "managed-tool-download",
			),
		).toBe(true);
		const stamp = readState().spotbugs;
		expect(stamp.failed).toBe(true);
		expect(stamp.resolutionId).toBe(`${SPOTBUGS_PIN}-old`);
		// The shim is still there — a failed refresh never removes the tool.
		expect(fs.existsSync(path.join(BIN_DIR, "spotbugs"))).toBe(true);
	});

	it("touches the network for maven only when the GAV moved", async () => {
		installManagedBin("ktfmt");
		freshenAllExcept("ktfmt", {
			ktfmt: {
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: KTFMT_PIN,
				file: installKtfmtJar(),
			},
		});

		const outcome = await runManagedToolRefresh(NOW);

		expect(httpsUrls()).toEqual([]);
		expect(outcome.refreshed[0]).toMatchObject({
			toolId: "ktfmt",
			strategy: "maven",
			changed: false,
			ok: true,
		});
	});

	it("redownloads the maven JAR when the registry bumps the version", async () => {
		installManagedBin("ktfmt");
		freshenAllExcept("ktfmt", {
			ktfmt: { checkedAt: NOW - 8 * DAY_MS, resolutionId: `${KTFMT_PIN}-old` },
		});
		httpsRoutes.push({
			match: (url) => url.startsWith("https://repo1.maven.org/"),
			respond: () => ({ statusCode: 200, body: Buffer.from("jar-bytes") }),
		});

		await runManagedToolRefresh(NOW);

		expect(
			httpsUrls().filter((url) => url.includes("ktfmt-0.63")),
		).toHaveLength(1);
		expect(readState().ktfmt).toMatchObject({ resolutionId: KTFMT_PIN });
	});
});

// --- verification-budget delivery, all five non-npm strategies (#2194) ----

/**
 * The #2194 comment flagged that the per-strategy refresh candidate carries
 * `verificationTimeoutMs` for npm only, and that `probeManagedToolVersion`
 * (pip/gem) and `verifyRefreshedArtifact` (github/maven/archive) had no red
 * test proving a registry-scoped budget actually reaches the post-refresh
 * spawn instead of silently falling back to the shared 10s default. Each
 * case here temporarily raises an already-fixtured tool's
 * `verificationTimeoutMs` and asserts the exact value lands in the
 * `--version` probe's spawn options.
 */
describe("verification-budget delivery across non-npm strategies", () => {
	async function withVerificationTimeout<T>(
		toolId: string,
		timeoutMs: number,
		fn: () => Promise<T>,
	): Promise<T> {
		const tool = TOOLS.find((t) => t.id === toolId);
		if (!tool) throw new Error(`unknown tool ${toolId}`);
		const original = tool.verificationTimeoutMs;
		tool.verificationTimeoutMs = timeoutMs;
		try {
			// Awaited, not returned bare — a bare `return fn()` would run this
			// `finally` synchronously right after the promise is created, restoring
			// the original timeout before the awaited refresh ever reaches its
			// spawn, and every assertion below would silently see the default.
			return await fn();
		} finally {
			tool.verificationTimeoutMs = original;
		}
	}

	/**
	 * Every version-probe spawn's `timeout` option, across all calls. SpotBugs
	 * takes `-version`: it rejects `--version` (probed against 4.10.2).
	 */
	function versionProbeTimeouts(): Array<number | undefined> {
		return spawnMock.mock.calls
			.filter(([, args]) =>
				(args ?? []).some(
					(arg: string) => arg === "--version" || arg === "-version",
				),
			)
			.map(([, , options]) => (options as { timeout?: number })?.timeout);
	}

	/**
	 * `installArchiveTool` verifies its launcher on real disk after a MOCKED
	 * `tar` spawn, so the mock has to actually materialize the launcher file
	 * (into the `-C` destination it was asked to extract to) or the install
	 * fails before verification is ever reached. Every other spawn — the
	 * `--version` post-refresh probe included — falls through to the default
	 * success stub.
	 */
	function stubArchiveExtraction(launcherRelPath: string): void {
		const isWindows = process.platform === "win32";
		const suffix = isWindows ? ".bat" : "";
		spawnMock.mockImplementation(async (command: string, args: string[]) => {
			const argv = args ?? [];
			if (
				/tar(\.exe)?$/i.test(command) &&
				argv.some((a) => a.startsWith("-x"))
			) {
				const destIndex = argv.indexOf("-C");
				const destRel = destIndex >= 0 ? argv[destIndex + 1] : undefined;
				if (destRel) {
					const destAbs = path.join(
						TOOLS_DIR,
						destRel,
						...`${launcherRelPath}${suffix}`.split("/"),
					);
					fs.mkdirSync(path.dirname(destAbs), { recursive: true });
					fs.writeFileSync(destAbs, "#!/bin/sh\necho 1.2.3\nexit 0\n");
				}
				return { stdout: "", stderr: "", status: 0 };
			}
			return { stdout: "1.2.3", stderr: "", status: 0 };
		});
	}

	it("delivers a github tool's custom budget to the post-refresh verify (#2194)", async () => {
		await withVerificationTimeout("shfmt", 45_000, async () => {
			installManagedBin("shfmt");
			freshenAllExcept("shfmt", {
				shfmt: { checkedAt: NOW - 8 * DAY_MS, resolutionId: "v3.7.0" },
			});
			routeGitHubRelease("v3.12.0", { etag: 'W/"abc"' });

			const outcome = await runManagedToolRefresh(NOW);

			expect(outcome.refreshed[0]).toMatchObject({
				toolId: "shfmt",
				ok: true,
			});
			expect(versionProbeTimeouts()).toContain(45_000);
		});
	});

	it("delivers a pip tool's custom budget to both version probes (#2194)", async () => {
		await withVerificationTimeout("ruff", 45_000, async () => {
			installProbeCached("ruff");
			freshenAllExcept("ruff", {
				ruff: { checkedAt: NOW - 8 * DAY_MS, version: "0.5.0" },
			});

			const outcome = await runManagedToolRefresh(NOW);

			expect(outcome.refreshed[0]).toMatchObject({
				toolId: "ruff",
				ok: true,
			});
			const timeouts = versionProbeTimeouts();
			expect(timeouts.length).toBeGreaterThan(0);
			expect(timeouts.every((t) => t === 45_000)).toBe(true);
		});
	});

	it("delivers a gem tool's custom budget to both version probes (#2194)", async () => {
		await withVerificationTimeout("rubocop", 45_000, async () => {
			installProbeCached("rubocop");
			freshenAllExcept("rubocop", {
				rubocop: { checkedAt: NOW - 8 * DAY_MS, version: "1.60.0" },
			});

			const outcome = await runManagedToolRefresh(NOW);

			expect(outcome.refreshed[0]).toMatchObject({
				toolId: "rubocop",
				ok: true,
			});
			const timeouts = versionProbeTimeouts();
			expect(timeouts.length).toBeGreaterThan(0);
			expect(timeouts.every((t) => t === 45_000)).toBe(true);
		});
	});

	it("delivers an archive tool's custom budget to the post-refresh verify (#2194)", async () => {
		await withVerificationTimeout("spotbugs", 45_000, async () => {
			installManagedBin("spotbugs");
			freshenAllExcept("spotbugs", {
				spotbugs: {
					checkedAt: NOW - 8 * DAY_MS,
					resolutionId: `${SPOTBUGS_PIN}-old`,
				},
			});
			pinArchiveBody("spotbugs", Buffer.from("archive-bytes"));
			httpsRoutes.push({
				match: (url) => url.includes("spotbugs"),
				respond: () => ({
					statusCode: 200,
					body: Buffer.from("archive-bytes"),
				}),
			});
			stubArchiveExtraction("bin/spotbugs");

			const outcome = await runManagedToolRefresh(NOW);

			expect(outcome.refreshed[0]).toMatchObject({
				toolId: "spotbugs",
				ok: true,
			});
			expect(versionProbeTimeouts()).toContain(45_000);
		});
	});

	it("delivers a maven tool's custom budget to the post-refresh verify (#2194)", async () => {
		await withVerificationTimeout("ktfmt", 45_000, async () => {
			installManagedBin("ktfmt");
			freshenAllExcept("ktfmt", {
				ktfmt: {
					checkedAt: NOW - 8 * DAY_MS,
					resolutionId: `${KTFMT_PIN}-old`,
				},
			});
			httpsRoutes.push({
				match: (url) => url.startsWith("https://repo1.maven.org/"),
				respond: () => ({ statusCode: 200, body: Buffer.from("jar-bytes") }),
			});

			const outcome = await runManagedToolRefresh(NOW);

			expect(outcome.refreshed[0]).toMatchObject({
				toolId: "ktfmt",
				ok: true,
			});
			expect(versionProbeTimeouts()).toContain(45_000);
		});
	});
});

// --- archive refresh never destroys a working install (#1759 review F1) --
//
// The reviewer's exact probe: a working extracted tree, a refresh whose
// replacement archive is corrupt, and the assertion that the OLD tree
// survives. The pre-fix code cleared `extractDir` (the live install) before
// extracting the replacement, so a corrupt download or a failed `tar` left
// the tool gone — even though the result and the log both claimed the
// installed version was kept.

describe("archive refresh preserves the working install on failure", () => {
	it("does not delete the working extracted tree when the replacement archive fails to extract", async () => {
		// A REAL working install at the final location `installArchiveTool` uses
		// — not just the `BIN_DIR` shim fixture, which the old code never touched
		// either and so would not have caught this bug.
		const extractDir = path.join(TOOLS_DIR, "spotbugs");
		const launcherPath = path.join(extractDir, "bin", "spotbugs");
		fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
		fs.writeFileSync(launcherPath, "WORKING-SPOTBUGS-BINARY");
		installManagedBin("spotbugs");
		freshenAllExcept("spotbugs", {
			spotbugs: {
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: `${SPOTBUGS_PIN}-old`,
			},
		});
		pinArchiveBody("spotbugs", Buffer.from("truncated-corrupt-archive-bytes"));
		httpsRoutes.push({
			match: (url) => url === SPOTBUGS_PIN,
			respond: () => ({
				statusCode: 200,
				body: Buffer.from("truncated-corrupt-archive-bytes"),
			}),
		});
		// Simulate `tar` refusing a corrupt/truncated archive: the extraction
		// spawn itself is the one that fails, before any verification step runs.
		spawnMock.mockImplementation(async (command: string, args: string[]) => {
			if (
				/tar(\.exe)?$/i.test(command) ||
				(args ?? []).some((a) => /\.tgz$|\.zip$/.test(a))
			) {
				return {
					stdout: "",
					stderr: "tar: unexpected end of file",
					status: 1,
				};
			}
			return { stdout: "1.2.3", stderr: "", status: 0 };
		});

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({
			toolId: "spotbugs",
			ok: false,
			changed: false,
		});
		// The critical assertion: the pre-existing working binary is still there,
		// byte-for-byte, not just "some file exists at that path".
		expect(fs.existsSync(launcherPath)).toBe(true);
		expect(fs.readFileSync(launcherPath, "utf-8")).toBe(
			"WORKING-SPOTBUGS-BINARY",
		);
		expect(
			logRows().some(
				(l) => l.includes("spotbugs") && l.includes("keeping installed"),
			),
		).toBe(true);
		// No leftover scratch directory either.
		expect(fs.existsSync(`${extractDir}.refresh-tmp`)).toBe(false);
	});

	it("does not delete the working extracted tree when the replacement archive is missing its launcher", async () => {
		const extractDir = path.join(TOOLS_DIR, "spotbugs");
		const launcherPath = path.join(extractDir, "bin", "spotbugs");
		fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
		fs.writeFileSync(launcherPath, "WORKING-SPOTBUGS-BINARY");
		installManagedBin("spotbugs");
		freshenAllExcept("spotbugs", {
			spotbugs: {
				checkedAt: NOW - 8 * DAY_MS,
				resolutionId: `${SPOTBUGS_PIN}-old`,
			},
		});
		pinArchiveBody("spotbugs", Buffer.from("wrong-platform-archive-bytes"));
		httpsRoutes.push({
			match: (url) => url === SPOTBUGS_PIN,
			respond: () => ({
				statusCode: 200,
				body: Buffer.from("wrong-platform-archive-bytes"),
			}),
		});
		// `tar` "succeeds" (a wrong-platform or empty archive is still a valid
		// archive) but writes nothing useful — the launcher this tool needs is
		// never on disk afterward, in the tmp extraction dir or anywhere else.
		spawnMock.mockImplementation(async () => ({
			stdout: "",
			stderr: "",
			status: 0,
		}));

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({
			toolId: "spotbugs",
			ok: false,
			changed: false,
		});
		expect(fs.existsSync(launcherPath)).toBe(true);
		expect(fs.readFileSync(launcherPath, "utf-8")).toBe(
			"WORKING-SPOTBUGS-BINARY",
		);
	});
});

// --- swapExtractedDir rollback (#1759 review R3/R4) -----------------------
//
// `installArchiveTool`'s swap has two renames: the live tree out of the way,
// then the verified tmp tree into place. A full `installArchiveTool` run has
// no test-controlled pause point between them, so these tests drive
// `swapExtractedDir` directly and force the SECOND rename to fail by
// spying on `node:fs/promises`'s `rename` — the same module object
// `clients/installer/index.ts` calls through.

describe("swapExtractedDir rollback", () => {
	it("restores the live directory byte-for-byte when the second rename fails (reviewer V2)", async () => {
		const finalDir = path.join(TOOLS_DIR, "swap-test-r3");
		const tmpDir = path.join(TOOLS_DIR, "swap-test-r3-tmp-missing");
		fs.mkdirSync(finalDir, { recursive: true });
		fs.writeFileSync(path.join(finalDir, "marker.txt"), "WORKING-CONTENT");
		// `tmpDir` is deliberately never created: `fs.rename(tmpDir, finalDir)`
		// (the second rename) throws ENOENT, exactly as a genuine mid-swap
		// failure would (a killed process, a disk error, a permissions flip).

		await expect(
			swapExtractedDir("swap-test-tool", tmpDir, finalDir),
		).rejects.toThrow();

		// The critical assertion: finalDir is back, byte-for-byte, not just
		// "some directory exists at that path".
		expect(fs.existsSync(finalDir)).toBe(true);
		expect(fs.readFileSync(path.join(finalDir, "marker.txt"), "utf-8")).toBe(
			"WORKING-CONTENT",
		);
		// The rollback succeeded, so no orphan is left behind.
		expect(fs.existsSync(`${finalDir}.rollback`)).toBe(false);
		expect(degradationCount()).toBe(0);
	});

	it("records a degradation and logs the orphan path when BOTH renames fail (double-failure worst case, #1759 review R4)", async () => {
		const finalDir = path.join(TOOLS_DIR, "swap-test-r4");
		const backupDir = `${finalDir}.rollback`;
		const tmpDir = path.join(TOOLS_DIR, "swap-test-r4-tmp-missing");
		fs.mkdirSync(finalDir, { recursive: true });
		fs.writeFileSync(path.join(finalDir, "marker.txt"), "WORKING-CONTENT");

		// `swapExtractedDir` makes exactly three rename calls in this order:
		// (1) finalDir -> backupDir — let it succeed for real; (2) tmpDir ->
		// finalDir, the second rename — fail; (3) the rollback, backupDir ->
		// finalDir — fail too, reproducing the double-failure worst case.
		// `mockImplementationOnce` consumes each in order, then falls back to
		// `renameMock`'s base (real passthrough) implementation for any later
		// test.
		renameMock
			.mockImplementationOnce((...args: [fs.PathLike, fs.PathLike]) =>
				fs.promises.rename(...args),
			)
			.mockImplementationOnce(async () => {
				throw new Error("simulated: volume went read-only mid-swap");
			})
			.mockImplementationOnce(async () => {
				throw new Error("simulated: rollback rename also failed");
			});

		await expect(
			swapExtractedDir("swap-test-tool-r4", tmpDir, finalDir),
		).rejects.toThrow();

		// The worst case, stated plainly: finalDir is genuinely gone, and the
		// only surviving copy is the orphan at backupDir.
		expect(fs.existsSync(finalDir)).toBe(false);
		expect(fs.existsSync(backupDir)).toBe(true);
		expect(fs.readFileSync(path.join(backupDir, "marker.txt"), "utf-8")).toBe(
			"WORKING-CONTENT",
		);
		// The pin: a swallowed catch here would make the orphan invisible, not
		// just inconvenient.
		expect(degradationCount()).toBe(1);
		expect(degradationSubjects()).toContain("swap-test-tool-r4");
		expect(
			logRows().some(
				(row) => row.includes("orphaned") && row.includes(backupDir),
			),
		).toBe(true);
	});
});

// --- archive tree-bundle refresh records a fresh probe-cache mtime -------
// (#1759 review F7)
//
// `verifyRefreshedArtifact`'s tree-bundle branch has no single binary to run,
// so it returns `true` without a `--version` probe — but it still has to
// record the new mtime, or the persisted probe entry keeps the PRE-refresh
// mtime and forces a full re-resolution on the next dispatch anyway, which
// defeats the point of caching it.

describe("archive tree-bundle refresh updates the probe cache", () => {
	it("records a fresh probe-cache entry after a successful tree-bundle reinstall", async () => {
		const toolId = "powershell-editor-services";
		const treeMarkerRel = [
			"PowerShellEditorServices",
			"Start-EditorServices.ps1",
		];
		const extractDir = path.join(TOOLS_DIR, toolId);
		const markerPath = path.join(extractDir, ...treeMarkerRel);
		fs.mkdirSync(path.dirname(markerPath), { recursive: true });
		fs.writeFileSync(markerPath, "# stale bootstrap");

		freshenAllExcept(toolId, {
			[toolId]: { checkedAt: NOW - 8 * DAY_MS, resolutionId: "stale-url" },
		});

		const archiveTool = TOOLS.find((t) => t.id === toolId);
		const pinnedUrl = archiveTool?.archive?.url as string;
		pinArchiveBody(toolId, Buffer.from("fake-zip-bytes"));
		httpsRoutes.push({
			match: (url) => url === pinnedUrl,
			respond: () => ({
				statusCode: 200,
				body: Buffer.from("fake-zip-bytes"),
			}),
		});
		// Simulate the archive extractor genuinely writing the tree marker into
		// whatever `-C` (tar) or `-d` (unzip) target it received. Keep this decoupled
		// from any tmp-dir naming convention so the fixture follows both extractor
		// shapes through the real extract → verify → swap path.
		spawnMock.mockImplementation(async (_command: string, args: string[]) => {
			const targetIndex = (args ?? []).findIndex(
				(arg) => arg === "-C" || arg === "-d",
			);
			if (targetIndex !== -1) {
				const targetDir = args[targetIndex + 1];
				const written = path.join(TOOLS_DIR, targetDir, ...treeMarkerRel);
				fs.mkdirSync(path.dirname(written), { recursive: true });
				fs.writeFileSync(written, "# fresh bootstrap");
				return { stdout: "", stderr: "", status: 0 };
			}
			return { stdout: "1.2.3", stderr: "", status: 0 };
		});

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({
			toolId,
			strategy: "archive",
			ok: true,
			changed: true,
		});
		expect(fs.readFileSync(markerPath, "utf-8")).toBe("# fresh bootstrap");
		// The pin: a probe-cache entry now exists for this tool, pointing at the
		// (post-swap) extract dir.
		expect(await checkProbeCache(toolId)).toBe(extractDir);
	});
});

// --- shared budget --------------------------------------------------------

describe("one budget across all strategies", () => {
	it("spends a single slot even when every strategy has a stale tool", async () => {
		installManagedBin("shfmt");
		installManagedBin("spotbugs");
		installManagedBin("ktfmt");
		installProbeCached("ruff");
		installProbeCached("rubocop");
		routeGitHubRelease("v3.12.0");
		httpsRoutes.push({ match: () => true, respond: () => "error" });
		// No stamps at all: everything is due.

		const outcome = await runManagedToolRefresh(NOW);

		// Exactly one refresh happened across five stale strategies — not none,
		// and not one per strategy.
		expect(outcome.refreshed).toHaveLength(1);
		expect(apiCalls().length + installSpawns().length).toBeLessThanOrEqual(1);
	});

	// #2182: the two `runManagedToolRefresh` calls below resolve on queued
	// microtasks (fast on a quiet host), but under the same real
	// parallel-worker contention #2139 measured, this test's default 5000ms
	// testTimeout starves and fires — reproduced locally by running this file
	// combined with tests/clients/degradation-ledger*.test.ts under synthetic
	// CPU load. The timeout does not stop the underlying refresh promise, so
	// the straggler resolves later and mutates the shared spawn/degradation
	// mocks mid-way through an UNRELATED later test (the "declines and
	// touches nothing when PI_LENS_DISABLE_TOOL_INSTALL=1" case a few tests
	// down failed the same combined run with degradationCount() 1 instead of
	// 0 — a side effect of this straggler, not its own bug). Giving this
	// test enough budget to finish normally removes the straggler at the
	// source.
	it("re-arms across sessions rather than latching for the process", async () => {
		installProbeCached("ruff");
		installProbeCached("rubocop");

		await runManagedToolRefresh(NOW);
		const first = installSpawns().length;
		resetManagedToolRefreshSession();
		await runManagedToolRefresh(NOW);

		expect(installSpawns().length).toBe(first + 1);
	});
});

// --- install kill-switch, trust gate, and install lock (#1759 review F2) --
//
// `refreshManagedTool` used to call the strategy install functions directly,
// bypassing every guard `installTool`/`ensureTool` honor: the kill switch,
// the project-trust gate, and the shared install lock. These tests prove the
// refresh path now goes through the same three gates BEFORE any strategy
// runs, and that a refusal is a skip — no network call, no degradation, and
// no stamp write, so the tool is retried plainly once the block lifts rather
// than throttled by a 24h failure cooldown that has nothing to do with it.

describe("install kill-switch, trust gate, and install lock", () => {
	function staleGithubShfmt(): void {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: { checkedAt: NOW - 8 * DAY_MS, resolutionId: "v3.7.0" },
		});
		routeGitHubRelease("v3.12.0");
	}

	it("declines and touches nothing when PI_LENS_DISABLE_TOOL_INSTALL=1", async () => {
		staleGithubShfmt();
		process.env.PI_LENS_DISABLE_TOOL_INSTALL = "1";

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false, changed: false });
		expect(apiCalls()).toEqual([]);
		expect(assetDownloads()).toEqual([]);
		expect(degradationCount()).toBe(0);
		// The pre-existing stamp is untouched — no failure stamp, no retry
		// cooldown burned on a refusal that has nothing to do with the tool.
		expect(readState().shfmt).toEqual({
			checkedAt: NOW - 8 * DAY_MS,
			resolutionId: "v3.7.0",
		});
		expect(
			logRows().some((l) => l.includes("shfmt") && l.includes("declined")),
		).toBe(true);
	});

	it("declines and touches nothing when the host denies project trust", async () => {
		staleGithubShfmt();
		setProjectTrustState("untrusted");

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false, changed: false });
		expect(apiCalls()).toEqual([]);
		expect(assetDownloads()).toEqual([]);
		expect(degradationCount()).toBe(0);
		expect(readState().shfmt).toEqual({
			checkedAt: NOW - 8 * DAY_MS,
			resolutionId: "v3.7.0",
		});
	});

	it('proceeds normally on a host with no trust surface ("unknown", the default)', async () => {
		staleGithubShfmt();

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: true });
		expect(apiCalls().length).toBeGreaterThan(0);
	});

	it("declines rather than racing a concurrent install holding the shared lock", async () => {
		staleGithubShfmt();
		// Short timeout so the test does not wait out the real 150s default.
		process.env.PI_LENS_INSTALL_LOCK_TIMEOUT_MS = "150";
		const lockPath = path.join(TOOLS_DIR, ".install.lock");
		// This process's own pid is always "alive" to the liveness check, and a
		// fresh createdAt is never judged stale — so the lock holds for the
		// whole retry window, the same as a genuinely concurrent installer.
		fs.writeFileSync(
			lockPath,
			JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
		);

		try {
			const outcome = await runManagedToolRefresh(NOW);

			expect(outcome.refreshed[0]).toMatchObject({
				ok: false,
				changed: false,
			});
			expect(apiCalls()).toEqual([]);
			expect(degradationCount()).toBe(0);
		} finally {
			fs.rmSync(lockPath, { force: true });
		}
	});
});

// --- a record names a file that exists and starts (#6509) ------------------

describe("a record names a file that exists and starts (#6509)", () => {
	const SHFMT = path.join(BIN_DIR, "shfmt");
	const due = (extra: Record<string, unknown>) => ({
		checkedAt: NOW - 8 * DAY_MS,
		...extra,
	});

	/** Every start check answers as `answer`; package managers succeed. */
	function stubStart(answer: {
		status: number | null;
		stdout?: string;
		signal?: string;
	}): void {
		spawnMock.mockImplementation(async (_command: string, args: string[]) => {
			if ((args ?? []).includes("--user-base")) {
				return { stdout: userBase(), stderr: "", status: 0 };
			}
			if ((args ?? []).some((a) => /^-?-version$/.test(a))) {
				return { stdout: "", stderr: "", ...answer };
			}
			return { stdout: "", stderr: "", status: 0 };
		});
	}
	const BROKEN = { status: 1 };
	const SILENT = { status: 0, stdout: "" };
	const TIMEOUT = { status: null, signal: "SIGTERM" };

	const installRows = () =>
		getDegradationSummary().find((g) => g.kind === "managed-tool-install")
			?.latestReasons ?? [];
	const stageLeftovers = () =>
		fs.existsSync(BIN_DIR)
			? fs.readdirSync(BIN_DIR).filter((name) => name.startsWith("."))
			: [];

	// Recurrence: a github install recorded the tag of a binary nobody ran.
	it("installTool: a binary that exits 1 fails the install, records no version, degrades once", async () => {
		routeGitHubRelease("v3.12.0");
		stubStart(BROKEN);

		expect(await installTool("shfmt")).toBe(false);

		expect(fs.existsSync(SHFMT)).toBe(false);
		expect(readState().shfmt).toMatchObject({ rejected: { id: "v3.12.0" } });
		expect(readState().shfmt.resolutionId).toBeUndefined();
		expect(installRows().map((r) => r.subject)).toEqual(["shfmt:start-check"]);
		expect(stageLeftovers()).toEqual([]);
	});

	it("installTool: a tool that prints no version still installs and is recorded", async () => {
		routeGitHubRelease("v3.12.0");
		stubStart(SILENT);

		expect(await installTool("shfmt")).toBe(true);

		expect(readState().shfmt).toMatchObject({
			resolutionId: "v3.12.0",
			file: fileStamp(SHFMT),
		});
	});

	// Recurrence: a slow first start (antivirus, cold JVM) read as a broken file.
	it("installTool: a start check that times out keeps a first install and records no version", async () => {
		routeGitHubRelease("v3.12.0");
		stubStart(TIMEOUT);

		expect(await installTool("shfmt")).toBe(true);

		expect(fs.existsSync(SHFMT)).toBe(true);
		expect(readState().shfmt.resolutionId).toBeUndefined();
		expect(installRows()).toEqual([]);
	});

	// Recurrence: a probe home installed v2.2.0 through a linked `tools` and the
	// real home's refresh then answered "unchanged" for a 1.30.0 binary.
	it("A, B, C: a record whose file is another one is reinstalled, not 'unchanged'", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: due({
				resolutionId: "v3.12.0",
				version: "v3.12.0",
				etag: 'W/"b"',
				file: fileStamp(SHFMT),
			}),
		});
		fs.writeFileSync(SHFMT, "#!/bin/sh\n# the older 1.30.0 copy\n");
		routeGitHubRelease("v3.12.0", { etag: 'W/"b"', notModified: true });

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: true });
		expect(httpsHeadersFor("api.github.com")["If-None-Match"]).toBeUndefined();
		expect(fs.readFileSync(SHFMT, "utf-8")).toBe("fake-binary");
		expect(readState().shfmt.file).toBe(fileStamp(SHFMT));
	});

	it("reinstalls a record written before file stamps, once", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", { shfmt: due({ resolutionId: "v3.12.0" }) });
		routeGitHubRelease("v3.12.0");

		await runManagedToolRefresh(NOW);
		resetManagedToolRefreshSession();
		await runManagedToolRefresh(NOW + 8 * DAY_MS);

		expect(assetDownloads()).toHaveLength(1);
	});

	// A whole home of old records costs one reinstall per session, not all.
	it("a home full of old records downloads one tool in a session", async () => {
		const tools: Record<string, unknown> = {};
		for (const tool of getRefreshableManagedTools()) {
			tools[tool.toolId] = due({ resolutionId: "v3.12.0" });
		}
		installManagedBin("shfmt");
		installManagedBin("shellcheck");
		writeState(tools);
		routeGitHubRelease("v3.12.0");

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed).toHaveLength(1);
	});

	// Recurrence: the refresh replaced the binary, then found it did not run.
	it("a release that does not start leaves the old binary and says so", async () => {
		installManagedBin("shfmt");
		const before = fileStamp(SHFMT);
		freshenAllExcept("shfmt", {
			shfmt: due({ resolutionId: "v3.7.0", version: "v3.7.0", file: before }),
		});
		routeGitHubRelease("v3.12.0");
		stubStart(BROKEN);

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false });
		expect(logRows().join("\n")).toContain("the installed copy is unchanged");
		expect(fs.readFileSync(SHFMT, "utf-8")).toBe("#!/bin/sh\nexit 0\n");
		expect(readState().shfmt).toMatchObject({
			resolutionId: "v3.7.0",
			file: before,
		});
		expect(stageLeftovers()).toEqual([]);
	});

	it("an upgrade whose start check times out does not replace the old binary", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: due({ resolutionId: "v3.7.0", file: fileStamp(SHFMT) }),
		});
		routeGitHubRelease("v3.12.0");
		stubStart(TIMEOUT);

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false });
		expect(fs.readFileSync(SHFMT, "utf-8")).toBe("#!/bin/sh\nexit 0\n");
	});

	// Recurrence: a network failure that drops the stamp redownloads the tool.
	it("a failed release query keeps the file stamp", async () => {
		installManagedBin("shfmt");
		const stamp = fileStamp(SHFMT);
		freshenAllExcept("shfmt", {
			shfmt: due({ resolutionId: "v3.12.0", file: stamp }),
		});
		routeGitHubFailure();

		await runManagedToolRefresh(NOW);

		expect(readState().shfmt.file).toBe(stamp);
	});

	it("maven: a JAR that does not start leaves the old JAR", async () => {
		installManagedBin("ktfmt");
		const stamp = installKtfmtJar();
		freshenAllExcept("ktfmt", {
			ktfmt: due({ resolutionId: `${KTFMT_PIN}-old`, file: stamp }),
		});
		httpsRoutes.push({
			match: (url) => url.startsWith("https://repo1.maven.org/"),
			respond: () => ({ statusCode: 200, body: Buffer.from("broken-jar") }),
		});
		stubStart(BROKEN);

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false });
		expect(fs.readFileSync(path.join(BIN_DIR, "ktfmt.jar"), "utf-8")).toBe(
			"jar",
		);
	});

	// Windows holds a running JAR open: nothing else may be replaced then.
	it("maven: a JAR that cannot be moved leaves the launcher alone", async () => {
		installManagedBin("ktfmt");
		const stamp = installKtfmtJar();
		freshenAllExcept("ktfmt", {
			ktfmt: due({ resolutionId: `old`, file: stamp }),
		});
		httpsRoutes.push({
			match: (url) => url.startsWith("https://repo1.maven.org/"),
			respond: () => ({ statusCode: 200, body: Buffer.from("new-jar") }),
		});
		const actual =
			await vi.importActual<typeof import("node:fs/promises")>(
				"node:fs/promises",
			);
		renameMock.mockImplementation(async (from: string, to: string) => {
			if (to === path.join(BIN_DIR, "ktfmt.jar")) throw new Error("EBUSY");
			return actual.rename(from, to);
		});
		const launcher = path.join(
			BIN_DIR,
			process.platform === "win32" ? "ktfmt.bat" : "ktfmt",
		);
		fs.writeFileSync(launcher, "old launcher");

		try {
			const outcome = await runManagedToolRefresh(NOW);

			expect(outcome.refreshed[0]).toMatchObject({ ok: false });
			expect(fs.readFileSync(launcher, "utf-8")).toBe("old launcher");
		} finally {
			renameMock.mockImplementation(actual.rename);
		}
	});

	it("archive: a launcher that does not start leaves the old tree", async () => {
		const stamp = installSpotbugsTree();
		installManagedBin("spotbugs");
		const launcher = path.join(TOOLS_DIR, "spotbugs", "bin", "spotbugs");
		freshenAllExcept("spotbugs", {
			spotbugs: due({ resolutionId: `${SPOTBUGS_PIN}-old`, file: stamp }),
		});
		pinArchiveBody("spotbugs", Buffer.from("archive-bytes"));
		httpsRoutes.push({
			match: (url) => url.includes("spotbugs"),
			respond: () => ({ statusCode: 200, body: Buffer.from("archive-bytes") }),
		});
		spawnMock.mockImplementation(async (command: string, args: string[]) => {
			const argv = args ?? [];
			if (
				/tar(\.exe)?$/i.test(command) &&
				argv.some((a) => a.startsWith("-x"))
			) {
				const dest = path.join(TOOLS_DIR, argv[argv.indexOf("-C") + 1], "bin");
				fs.mkdirSync(dest, { recursive: true });
				for (const name of ["spotbugs", "spotbugs.bat"]) {
					fs.writeFileSync(path.join(dest, name), "new broken", {
						mode: 0o755,
					});
				}
				return { stdout: "", stderr: "", status: 0 };
			}
			return { stdout: "", stderr: "", status: 1 };
		});

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false });
		expect(fs.readFileSync(launcher, "utf-8")).toBe("#!/bin/sh\nexit 0\n");
	});

	// Recurrence (#6511 review): neither side printed a version, so an upgrade
	// that left a broken launcher read as success and re-cached it.
	it("gem: an upgrade that leaves a launcher that does not start is not a success", async () => {
		installProbeCached("rubocop");
		freshenAllExcept("rubocop", { rubocop: due({}) });
		stubStart(BROKEN);

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: false });
		expect(logRows().join("\n")).toContain("the tool is now broken");
		await flushProbeCache();
		expect(
			JSON.parse(fs.readFileSync(PROBE_CACHE_PATH, "utf-8")).rubocop,
		).toBeUndefined();
	});

	// Recurrence: pip and gem installs reported success for a dead launcher.
	it.each(["ruff", "rubocop"])(
		"installTool: %s whose launcher exits 1 is a failed install",
		async (toolId) => {
			fs.writeFileSync(path.join(fakeBin!, toolId), "x", { mode: 0o755 });
			stubStart(BROKEN);

			expect(await installTool(toolId)).toBe(false);
			expect(installRows().map((r) => r.subject)).toContain(
				`${toolId}:start-check`,
			);
		},
	);

	// Recurrence: a probe home with `tools` linked to the real one wrote the
	// real record.
	it.skipIf(process.platform === "win32")(
		"a pinned home with a linked tools folder never writes the outside record",
		async () => {
			const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6509-"));
			const record = path.join(outside, path.basename(STATE_PATH));
			fs.writeFileSync(record, '{"version":1,"tools":{}}');
			fs.rmSync(TOOLS_DIR, { recursive: true, force: true });
			fs.symlinkSync(outside, TOOLS_DIR);
			routeGitHubRelease("v3.12.0");
			try {
				await installTool("shfmt");

				expect(fs.readFileSync(record, "utf-8")).toBe(
					'{"version":1,"tools":{}}',
				);
				expect(installRows().map((r) => r.subject)).toContain(
					"shfmt:tools-dir-escape",
				);
			} finally {
				fs.rmSync(TOOLS_DIR, { force: true });
				fs.rmSync(outside, { recursive: true, force: true });
			}
		},
	);

	const nextSession = async () => {
		const installer = await import("../../../clients/installer/index.js");
		installer.resetResolvedPathCache();
		resetProbeCacheStateForTesting();
		resetDegradationLedger();
	};

	// Recurrence: the start check ran `ktfmt.bat.cmd`, so no `.bat` tool could
	// be installed or upgraded on Windows.
	it.each(["exe", "bat", "cmd", "ps1"])(
		"the start check spawns a .%s launcher by its own name on Windows",
		async (suffix) => {
			vi.stubEnv("PI_LENS_TEST_PLATFORM", "win32");
			const file = path.join(TEST_HOME, "launcher." + suffix);

			expect(await verifyToolBinary(file)).toBe(true);

			expect(spawnMock.mock.calls.map(([command]) => command)).toEqual([file]);
		},
	);

	// Recurrence: the record was refused after the download, so a linked
	// `tools` downloaded the same tool every session.
	it.skipIf(process.platform === "win32")(
		"a linked tools folder is refused before the refresh downloads",
		async () => {
			const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6509-"));
			fs.rmSync(TOOLS_DIR, { recursive: true, force: true });
			fs.symlinkSync(outside, TOOLS_DIR);
			installManagedBin("shfmt");
			routeGitHubRelease("v3.12.0");
			try {
				const first = await runManagedToolRefresh(NOW);
				resetManagedToolRefreshSession();
				const second = await runManagedToolRefresh(NOW + DAY_MS);

				expect([first.skipped, second.skipped]).toEqual([
					"tools-dir-escape",
					"tools-dir-escape",
				]);
				expect(assetDownloads()).toEqual([]);
				expect(installRows().map((r) => r.subject)).toEqual([
					"refresh:tools-dir-escape",
				]);
				expect(fs.readdirSync(outside)).toEqual([]);
			} finally {
				fs.rmSync(TOOLS_DIR, { force: true });
				fs.rmSync(outside, { recursive: true, force: true });
			}
		},
	);

	// Recurrence: without Java, ktlint downloaded again on every edit.
	it.each(["ktlint", "spotbugs"])(
		"%s without java is not downloaded, and says what is missing",
		async (toolId) => {
			fs.rmSync(path.join(fakeBin!, "java"));
			fs.rmSync(path.join(fakeBin!, "java.exe"));
			vi.stubEnv("JAVA_HOME", "");
			stubStart(BROKEN);
			spawnMock.mockImplementation(async () => ({
				stdout: "",
				stderr: "",
				status: 127,
			}));

			for (let edit = 0; edit < 3; edit++) {
				expect(await installTool(toolId)).toBe(false);
			}

			expect(httpsUrls()).toEqual([]);
			expect(installRows()).toMatchObject([
				{
					subject: toolId + ":runtime",
					reason: expect.stringContaining("runtime java not found"),
				},
			]);
		},
	);

	const removeJava = () => {
		fs.rmSync(path.join(fakeBin!, "java"));
		fs.rmSync(path.join(fakeBin!, "java.exe"));
	};

	/** A JAVA_HOME holding (or not) an executable java. */
	function javaHome(withJava: boolean): string {
		const home = path.join(TEST_HOME, "jdk-" + String(withJava));
		fs.mkdirSync(path.join(home, "bin"), { recursive: true });
		if (withJava) {
			fs.writeFileSync(path.join(home, "bin", "java"), "x", { mode: 0o755 });
		}
		return home;
	}

	// Recurrence: a stale JAVA_HOME refused ktlint, which runs PATH's java.
	it("ktlint ignores a stale JAVA_HOME when java is on PATH", async () => {
		vi.stubEnv("JAVA_HOME", javaHome(false));

		await installTool("ktlint");

		expect(installRows().map((r) => r.subject)).not.toContain("ktlint:runtime");
		expect(httpsUrls().length).toBeGreaterThan(0);
	});

	// Recurrence: a JAVA_HOME-only java let ktlint download, then fail.
	it("ktlint needs java on PATH even with a JAVA_HOME", async () => {
		removeJava();
		vi.stubEnv("JAVA_HOME", javaHome(true));
		spawnMock.mockImplementation(async () => ({
			stdout: "",
			stderr: "",
			status: 127,
		}));

		expect(await installTool("ktlint")).toBe(false);

		expect(httpsUrls()).toEqual([]);
	});

	// Recurrence: a missing runtime reached only the log and the ledger.
	it.each(["ktlint", "spotbugs", "ktfmt"])(
		"%s without java tells the user once what to install",
		async (toolId) => {
			removeJava();
			vi.stubEnv("JAVA_HOME", "");
			spawnMock.mockImplementation(async () => ({
				stdout: "",
				stderr: "",
				status: 127,
			}));
			const notify = vi.fn();
			wireUserNotifier(() => notify);

			try {
				await installTool(toolId);
				await installTool(toolId);

				expect(notify.mock.calls).toEqual([
					[expect.stringContaining("Install a Java runtime"), "warning"],
				]);
				const name = TOOLS.find((tool) => tool.id === toolId)!.name;
				expect(notify.mock.calls[0][0]).toContain(name);
				const row = (await getAllToolStatuses()).find((t) => t.id === toolId);
				expect(row?.reason).toContain("java");
			} finally {
				resetUserNotifier();
			}
		},
	);

	it("names JAVA_HOME when it is what refuses spotbugs", async () => {
		vi.stubEnv("JAVA_HOME", javaHome(false));
		const notify = vi.fn();
		wireUserNotifier(() => notify);

		try {
			await installTool("spotbugs");

			expect(notify.mock.calls[0]?.[0]).toContain("Point JAVA_HOME at a JDK");
		} finally {
			resetUserNotifier();
		}
	});

	/** A download that fails its start check, then two more sessions. */
	async function threeSessions(toolId: string): Promise<void> {
		for (let session = 0; session < 3; session++) {
			await installTool(toolId);
			await installTool(toolId);
			await nextSession();
		}
	}

	// Recurrence: a tool that cannot start downloaded again on every ensure.
	it.each([
		["does not start", BROKEN],
		["has a start check that times out", TIMEOUT],
	])("a download that %s is fetched once per version", async (_why, answer) => {
		// An installed copy, so an unproven download is refused too.
		installManagedBin("shfmt");
		routeGitHubRelease("v3.12.0");
		stubStart(answer);

		await threeSessions("shfmt");

		expect(assetDownloads()).toHaveLength(1);
		await installTool("shfmt");
		expect(installRows()).toMatchObject([
			{
				subject: "shfmt:start-check",
				reason: expect.stringContaining("not downloading it again until"),
			},
		]);
	});

	it("downloads again for a new version, and after the cooldown", async () => {
		routeGitHubRelease("v3.12.0");
		stubStart(BROKEN);
		await installTool("shfmt");
		await installTool("shfmt");
		expect(assetDownloads()).toHaveLength(1);

		httpsRoutes = [];
		routeGitHubRelease("v3.13.0");
		await installTool("shfmt");
		expect(assetDownloads()).toHaveLength(2);

		const rejected = readState().shfmt.rejected!;
		writeState({
			shfmt: {
				...readState().shfmt,
				rejected: { ...rejected, at: rejected.at - 2 * DAY_MS },
			},
		});
		await installTool("shfmt");
		expect(assetDownloads()).toHaveLength(3);
	});

	it("a failed refresh stamp keeps the rejected version and the old record", async () => {
		installManagedBin("shfmt");
		const before = fileStamp(SHFMT);
		freshenAllExcept("shfmt", {
			shfmt: due({ resolutionId: "v3.7.0", version: "v3.7.0", file: before }),
		});
		routeGitHubRelease("v3.12.0");
		stubStart(BROKEN);

		await runManagedToolRefresh(NOW);
		await installTool("shfmt");

		expect(assetDownloads()).toHaveLength(1);
		expect(readState().shfmt).toMatchObject({
			resolutionId: "v3.7.0",
			file: before,
			rejected: { id: "v3.12.0" },
		});
	});

	// Recurrence: stamping a rejection outside the refresh dropped the record of
	// the installed copy, which no later stamp puts back.
	it("an install that rejects a version keeps the installed copy's record", async () => {
		installManagedBin("shfmt");
		writeState({
			shfmt: { checkedAt: NOW, resolutionId: "v3.7.0", version: "v3.7.0" },
		});
		routeGitHubRelease("v3.12.0");
		stubStart(BROKEN);

		await installTool("shfmt");

		expect(readState().shfmt).toMatchObject({
			resolutionId: "v3.7.0",
			version: "v3.7.0",
			rejected: { id: "v3.12.0" },
		});
	});

	it("maven: a JAR that does not start is fetched once", async () => {
		httpsRoutes.push({
			match: (url) => url.startsWith("https://repo1.maven.org/"),
			respond: () => ({ statusCode: 200, body: Buffer.from("broken-jar") }),
		});
		stubStart(BROKEN);

		await threeSessions("ktfmt");

		expect(httpsUrls()).toHaveLength(1);
	});

	/** `tar` unpacks a spotbugs tree; `start` answers its start check. */
	function stubSpotbugsArchive(start: {
		status: number | null;
		signal?: string;
	}): void {
		pinArchiveBody("spotbugs", Buffer.from("archive-bytes"));
		httpsRoutes.push({
			match: (url) => url.includes("spotbugs"),
			respond: () => ({ statusCode: 200, body: Buffer.from("archive-bytes") }),
		});
		spawnMock.mockImplementation(async (command: string, args: string[]) => {
			const argv = args ?? [];
			if (/tar(\.exe)?$/i.test(command)) {
				const dest = path.join(TOOLS_DIR, argv[argv.indexOf("-C") + 1], "bin");
				fs.mkdirSync(dest, { recursive: true });
				for (const name of ["spotbugs", "spotbugs.bat"]) {
					fs.writeFileSync(path.join(dest, name), "new", { mode: 0o755 });
				}
				return { stdout: "", stderr: "", status: 0 };
			}
			return { stdout: "", stderr: "", ...start };
		});
	}

	it("archive: a launcher that does not start is fetched once", async () => {
		stubSpotbugsArchive(BROKEN);

		await threeSessions("spotbugs");

		expect(httpsUrls()).toHaveLength(1);
	});

	// Recurrence: the refresh recorded a version for a download nobody started.
	it("a refresh that fills an empty slot unproven records no version", async () => {
		installManagedBin("spotbugs");
		freshenAllExcept("spotbugs", { spotbugs: due({}) });
		stubSpotbugsArchive(TIMEOUT);

		const outcome = await runManagedToolRefresh(NOW);

		expect(outcome.refreshed[0]).toMatchObject({ ok: true });
		expect(
			fs.existsSync(path.join(TOOLS_DIR, "spotbugs", "bin", "spotbugs")),
		).toBe(true);
		expect(readState().spotbugs.version).toBeUndefined();
		expect(readState().spotbugs.resolutionId).toBeUndefined();
		expect(readState().spotbugs.file).toBeUndefined();
	});

	// Recurrence: a PHAR without PHP was downloaded before the check refused it.
	it("a PHAR without php is not downloaded, and says what is missing", async () => {
		httpsRoutes.push({
			match: (url) => url.startsWith("https://api.github.com/"),
			respond: () => ({
				statusCode: 200,
				body: JSON.stringify({
					tag_name: "v3.0.0",
					assets: [
						{
							name: "php-cs-fixer.phar",
							browser_download_url: "https://github.com/x/php-cs-fixer.phar",
						},
					],
				}),
			}),
		});
		spawnMock.mockImplementation(async () => ({
			stdout: "",
			stderr: "",
			status: 127,
		}));

		expect(await installTool("php-cs-fixer")).toBe(false);

		expect(assetDownloads()).toEqual([]);
		expect(httpsUrls()).toHaveLength(1);
		expect(installRows().map((r) => r.subject)).toContain(
			"php-cs-fixer:runtime",
		);
	});

	// Recurrence: the launcher was replaced, a later publish step failed, and
	// the record kept naming the old release.
	it("a release publish that stops after the move claims no version", async () => {
		installManagedBin("shfmt");
		freshenAllExcept("shfmt", {
			shfmt: due({
				resolutionId: "v3.7.0",
				version: "v3.7.0",
				file: fileStamp(SHFMT),
			}),
		});
		routeGitHubRelease("v3.12.0");
		const actual =
			await vi.importActual<typeof import("node:fs/promises")>(
				"node:fs/promises",
			);
		renameMock.mockImplementation(async (from: string, to: string) => {
			await actual.rename(from, to);
			if (path.dirname(to) === BIN_DIR) throw new Error("EBUSY");
		});

		try {
			await runManagedToolRefresh(NOW);

			expect(readState().shfmt).toMatchObject({ failed: true });
			expect(readState().shfmt.version).toBeUndefined();
		} finally {
			renameMock.mockImplementation(actual.rename);
		}
	});

	// Recurrence: the payload moved, a later file did not, and the record kept
	// naming the old version.
	it("a publish that stops half way claims no version", async () => {
		installManagedBin("ktfmt");
		const stamp = installKtfmtJar();
		freshenAllExcept("ktfmt", {
			ktfmt: due({ resolutionId: "old", version: "old", file: stamp }),
		});
		httpsRoutes.push({
			match: (url) => url.startsWith("https://repo1.maven.org/"),
			respond: () => ({ statusCode: 200, body: Buffer.from("new-jar") }),
		});
		const actual =
			await vi.importActual<typeof import("node:fs/promises")>(
				"node:fs/promises",
			);
		renameMock.mockImplementation(async (from: string, to: string) => {
			if (path.dirname(to) === BIN_DIR && !to.endsWith(".jar")) {
				throw new Error("EBUSY");
			}
			return actual.rename(from, to);
		});

		try {
			await runManagedToolRefresh(NOW);

			expect(readState().ktfmt).toMatchObject({ failed: true });
			expect(readState().ktfmt.version).toBeUndefined();
		} finally {
			renameMock.mockImplementation(actual.rename);
		}
	});

	// Recurrence: clangd was stamped on its `bin` folder, which does not change
	// when the executable in it is rewritten.
	it("a folder bundle is stamped on its executable", async () => {
		const bin = path.join(TOOLS_DIR, "clangd", "bin");
		fs.mkdirSync(bin, { recursive: true });
		const exe = path.join(
			bin,
			process.platform === "win32" ? "clangd.exe" : "clangd",
		);
		fs.writeFileSync(exe, "one");
		const before = await installedFileStamp("clangd");

		fs.writeFileSync(exe, "changed");

		expect(await installedFileStamp("clangd")).not.toBe(before);
	});
});
