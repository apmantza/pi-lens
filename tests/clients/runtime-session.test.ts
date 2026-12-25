// flake-shape: ungoverned-wait-for — the deferred retention sweep (#5702) joins no awaitable from the hook (a setImmediate plus an async sweep), so the wiring pin joins it with real-time vi.waitFor.
import fs from "node:fs";
import { withResidentBootstrap } from "../support/bootstrap-access.js";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../support/trusted-project.js";
import {
	getGlobalPiLensDir,
	getProjectDataDir,
	_resetProjectDataDirMemoForTests,
	claimLegacyDataNotice,
} from "../../clients/file-utils.js";
import {
	getProjectSnapshotPersistStateForTests,
	PROJECT_SNAPSHOT_VERSION,
	saveProjectSnapshot,
} from "../../clients/project-snapshot.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	loadPiLensGlobalConfig,
	resolvePiLensFlag,
	type PiLensGlobalConfig,
} from "../../clients/lens-config.js";
import {
	loadPiLensProjectConfig,
	type PiLensProjectConfig,
} from "../../clients/project-lens-config.js";
import {
	handleSessionStart,
	STARTUP_TASK_DEFER_MS,
} from "../../clients/runtime-session.js";
import { _resetSlowFsForTests } from "../../clients/slow-fs.js";
import { _resetSubagentModeForTests } from "../../clients/subagent-mode.js";
import {
	createTempFile,
	setupTestEnvironment,
	useTrackedTempDirs,
} from "./test-utils.js";
import { waitFor as waitForCondition } from "./interleaving-kit.js";
import { drainRegisteredBackgroundWritesForTests } from "../support/background-write-drains.js";
import { dataDir444 } from "../support/data-dir-4-4-4.js";
import { withEnv } from "../support/with-env.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";

// `handleSessionStart` queues project-snapshot body writes that can recreate a
// fixture root after its `env.cleanup()`; the drain lets them land first.
useTrackedTempDirs("pi-lens-session-snapshot-");

/** A pid guaranteed dead on this machine, for orphan-staging-file tests
 *  (mirrors tests/clients/atomic-write-stage-gc.test.ts's helper). */
function findDeadPid(): number {
	for (let candidate = 999_983; candidate > 1_000; candidate -= 7_919) {
		try {
			process.kill(candidate, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return candidate;
		}
	}
	throw new Error("could not find a definitively dead pid");
}

// Stub the LSP service so the no-warmFiles dominant-language auto-warm (#203)
// can't spawn a real language server against the throwaway temp dirs (which the
// afterEach cleanup would then race). supportsLSP:false short-circuits the warm
// before it opens any file.
const mockTouchFile = vi.fn(async () => undefined);
// #1767: every test in this file drives `handleSessionStart`, which does
// real synchronous fs work (detectProjectLanguageProfile, scanProjectRules)
// plus fire-and-forget background scans (`scheduleStartupScans`) that reach
// their `todoScanner.scanFile`/tool-`ensureAvailable` mocks only after a real
// `setImmediate` tick and, for `collectTodoBaselineItems`, real per-file fs
// reads against a temp project dir. Solo runs of this file measured 8-13s for
// all 14 tests combined (well inside both `vi.waitFor`'s 1000ms default and
// vitest's 5000ms `testTimeout` default). Under contention — this file run 6x
// in parallel, `PI_LENS_TEST_MAX_WORKERS=1` each, N=24 samples — 8 runs
// (33%) failed: some on individual `vi.waitFor` calls timing out waiting for
// a scan mock to fire, others on the whole test (no `vi.waitFor` in the body)
// blowing the 5000ms default `testTimeout` while `handleSessionStart` itself
// ran long. This reproduces the reporter's ~1-in-8 rate and matches their A/B
// evidence that swapping only `clients/runtime-session.ts` between branches
// didn't change the failure rate — the production code is not the cause. The
// budget below matches this repo's `HEAVY_IO_TIMEOUT_MS` convention
// (tests/clients/ast-grep-rule-precedence-followups.test.ts) and gives ~4x
// headroom over the worst contended full-test duration observed.
//
// The enclosing `describe`/`it` budget is deliberately larger than the
// `vi.waitFor` budget it wraps (45_000 vs 30_000, not the same number). If
// they matched, a genuine failure would race the two timeouts and could let
// the outer, generic "Test timed out in Nms" win instead of the inner
// `vi.waitFor` — discarding the specific, debuggable message ("orphan
// staging files not yet reaped", "background startup scans still touching
// tmpDir", or the mock assertion diff) that a real regression needs. The 15s
// gap is enough for `vi.waitFor`'s own rejection, plus the `finally` block's
// `env.cleanup()`, to run and surface before the outer clock fires. This is
// inherent to the fire-and-forget-scan precedent this file follows (no
// deterministic completion signal exists to swap in instead — see the
// file-level comment above) and does not itself detect a genuine slowdown in
// `handleSessionStart`; at 30x the worst observed solo per-test time, a real
// regression there would still pass unnoticed until it also blew the 45s
// ceiling.
const HEAVY_IO_TIMEOUT_MS = 30_000;
const TEST_BUDGET_MS = 45_000;

/** The session id the runtime stub reports; the wiring pin below seeds it. */
const RETENTION_WIRING_SESSION_ID = "retention-wiring-current-session";

const EMPTY_KNIP_RESULT = {
	success: true,
	issues: [],
	unusedExports: [],
	unusedFiles: [],
	unusedDeps: [],
	unlistedDeps: [],
	summary: "skipped",
};

function setStartupMode(mode: "full" | "quick" | "minimal"): () => void {
	const prev = process.env.PI_LENS_STARTUP_MODE;
	process.env.PI_LENS_STARTUP_MODE = mode;
	return () => {
		if (prev === undefined) delete process.env.PI_LENS_STARTUP_MODE;
		else process.env.PI_LENS_STARTUP_MODE = prev;
	};
}

function writeConfig(filePath: string, config: Record<string, unknown>): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(config));
}

async function runSessionStart(
	mode: "full" | "quick" | "minimal",
	/** May return the spelling of the project root the host starts with. */
	setup?: (tmpDir: string) => string | void,
	overrides: {
		astGrepEnsure?: () => Promise<boolean>;
		scanExports?: () => Promise<Map<string, string>>;
		getFlag?: (name: string) => boolean | string | undefined;
		projectConfig?: PiLensProjectConfig;
		globalConfig?: PiLensGlobalConfig;
		startupModeOverride?: "full" | "quick" | "minimal";
		startupModeEnv?: "full" | "quick" | "minimal" | null;
		tellOnce?: ((msg: string) => void) | null;
	} = {},
) {
	const env = setupTestEnvironment("pi-lens-runtime-session-");
	const ctxCwd = setup?.(env.tmpDir) || env.tmpDir;
	// #810 root cause: in "full" mode with a package.json present,
	// scheduleStartupScans (clients/runtime-session.ts) fires "todo" and
	// "word-index" as fire-and-forget background tasks (setImmediate) that do
	// REAL, unmocked fs reads against env.tmpDir (collectTodoBaselineItems /
	// collectWordIndexDocs walk the project for real — unlike knip/jscpd/
	// ast-grep-exports/etc, which this test stubs out entirely). Earlier
	// versions of this helper returned as soon as handleSessionStart's own
	// promise resolved and let the caller's `finally { env.cleanup() }` run
	// immediately after — but those two tasks were often still mid-read at
	// that point, so the recursive rm raced an open file handle inside
	// tmpDir and threw EPERM on Windows (deterministic here, not a load
	// flake). Track the real in-flight-scan set via
	// markStartupScanInFlight/clearStartupScanInFlight (the same primitive
	// production code uses, `clients/runtime-coordinator.ts`) and wait for
	// "todo"/"word-index" to clear before returning, so cleanup never races
	// them. call-graph/codebase-model are deliberately excluded — they're
	// staggered 5+ seconds out by design (see taskDeferMsByName) and would
	// slow every test down for no correctness benefit; by the time they
	// fire (in a later test's turn), a stale/missing analysisRoot is a
	// harmless no-op/caught-error path, not a handle race.
	const inFlightScans = new Set<string>();
	const notify = vi.fn();
	const scanDirectory = vi.fn(() => ({ items: [] }));
	const scanFile = vi.fn((): unknown[] => []);
	const ensureTool = vi.fn(async () => null);
	const astGrepEnsure = vi.fn(overrides.astGrepEnsure ?? (async () => false));
	const scanExports = vi.fn(
		overrides.scanExports ?? (async () => new Map<string, string>()),
	);
	const biomeEnsure = vi.fn(async () => false);
	const ruffEnsure = vi.fn(async () => false);
	const knipEnsure = vi.fn(async () => false);
	const knipAnalyze = vi.fn(async () => EMPTY_KNIP_RESULT);
	const jscpdEnsure = vi.fn(async () => false);
	const depEnsure = vi.fn(async () => false);
	const resetLSPService = vi.fn();
	const dbg = vi.fn();
	const restoreStartupMode =
		overrides.startupModeEnv === null
			? (() => {
					const previous = process.env.PI_LENS_STARTUP_MODE;
					delete process.env.PI_LENS_STARTUP_MODE;
					return () => {
						if (previous === undefined) delete process.env.PI_LENS_STARTUP_MODE;
						else process.env.PI_LENS_STARTUP_MODE = previous;
					};
				})()
			: setStartupMode(overrides.startupModeEnv ?? mode);
	mockTouchFile.mockClear();

	try {
		const sessionDeps = withResidentBootstrap({
			ctxCwd,
			getFlag: (name: string) => {
				const override = overrides.getFlag?.(name);
				if (override !== undefined) return override;
				if (name === "lens-lsp") return true;
				if (name === "no-lsp") return false;
				return false;
			},
			projectConfig: overrides.projectConfig,
			globalConfig: overrides.globalConfig,
			startupModeOverride: overrides.startupModeOverride,
			notify,
			tellOnce: overrides.tellOnce,
			dbg,
			log: () => {},
			runtime: {
				sessionGeneration: 1,
				// #5702: the deferred retention sweep exempts the file the
				// turn-end arm persists under this id.
				telemetrySessionId: RETENTION_WIRING_SESSION_ID,
				isCurrentSession: () => true,
				markStartupScanInFlight: (name: string) => {
					inFlightScans.add(name);
				},
				clearStartupScanInFlight: (name: string) => {
					inFlightScans.delete(name);
				},
				complexityBaselines: new Set(),
				resetForSession: () => {},
				projectRoot: "",
				projectRulesScan: { hasCustomRules: false, rules: [] },
				cachedExports: new Map(),
				errorDebtBaseline: { testsPassed: true, buildPassed: true },
			},
			cacheManager: {
				writeCache: () => {},
				readCache: (key: string) => {
					if (key === "errorDebt") {
						return {
							data: { pendingCheck: true, baselineTestsPassed: true },
						};
					}
					return null;
				},
			},
			todoScanner: { scanDirectory, scanFile },
			astGrepClient: {
				isAvailable: () => false,
				ensureAvailable: astGrepEnsure,
				scanExports,
			},
			biomeClient: {
				isAvailable: () => false,
				ensureAvailable: biomeEnsure,
			},
			ruffClient: {
				isAvailable: () => false,
				ensureAvailable: ruffEnsure,
			},
			knipClient: {
				isAvailable: () => false,
				ensureAvailable: knipEnsure,
				analyze: knipAnalyze,
			},
			jscpdClient: {
				isAvailable: () => false,
				ensureAvailable: jscpdEnsure,
			},
			depChecker: {
				isAvailable: () => false,
				ensureAvailable: depEnsure,
			},
			testRunnerClient: {
				detectRunner: () => ({ runner: "vitest", config: null }),
				runTestFile: () => ({ failed: 1, error: false }),
			},
			goClient: { isGoAvailableAsync: async () => false },
			rustClient: { isAvailableAsync: async () => false },
			ensureTool,
			cleanStaleTsBuildInfo: () => ["tsconfig.tsbuildinfo"],
			resetDispatchBaselines: () => {},
			resetLSPService,
		}) as any;
		await handleSessionStart(sessionDeps);

		// The returned `cleanup` waits for the tmpDir-touching background scans
		// to settle (see the #810 comment above `inFlightScans`) before deleting
		// the directory — deliberately NOT awaited here at return time, since
		// several tests assert on the deferred/not-yet-called state of these
		// same background tasks immediately after `runSessionStart` resolves.
		const cleanup = async (): Promise<void> => {
			await vi.waitFor(
				() => {
					if (inFlightScans.has("todo") || inFlightScans.has("word-index")) {
						throw new Error("background startup scans still touching tmpDir");
					}
				},
				{ timeout: HEAVY_IO_TIMEOUT_MS },
			);
			env.cleanup();
		};

		return {
			env: { ...env, cleanup },
			repeatSessionStart: () => handleSessionStart(sessionDeps),
			notify,
			scanDirectory,
			scanFile,
			ensureTool,
			astGrepEnsure,
			biomeEnsure,
			ruffEnsure,
			knipEnsure,
			knipAnalyze,
			jscpdEnsure,
			depEnsure,
			resetLSPService,
			dbg,
		};
	} catch (error) {
		env.cleanup();
		throw error;
	} finally {
		restoreStartupMode();
	}
}

// The ast-grep-exports defer (STARTUP_TASK_DEFER_MS) is the one long real wait
// these cases would otherwise sit through. The literal pins the delay: a longer
// or removed defer reds the boundary checks in `runSessionStartPastExportsDefer`.
const EXPORTS_DEFER_MS = 5400;

const exportsTaskStarted = (dbg: { mock: { calls: unknown[][] } }): boolean =>
	dbg.mock.calls.some(([msg]) =>
		String(msg).includes("session_start task ast-grep-exports: start"),
	);

/**
 * `runSessionStart` with setTimeout faked, stepped to the ast-grep-exports
 * defer boundary by hand, then back on real timers. Only the timer pair is
 * faked: the scans' fs reads and setImmediate ticks still run for real, and
 * the settle loops below yield on setImmediate, never on a timer.
 */
async function runSessionStartPastExportsDefer(
	...args: Parameters<typeof runSessionStart>
): Promise<Awaited<ReturnType<typeof runSessionStart>>> {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const run = await runSessionStart(...args);
	try {
		const yieldTick = () =>
			new Promise<void>((resolve) => setImmediate(resolve));
		await waitForCondition(
			() =>
				run.dbg.mock.calls.some(
					([msg]) =>
						msg ===
						`session_start task ast-grep-exports: scheduled deferMs=${EXPORTS_DEFER_MS}`,
				),
			Boolean,
			{ yieldControl: yieldTick },
		);
		await vi.advanceTimersByTimeAsync(EXPORTS_DEFER_MS - 1);
		await yieldTick();
		expect(exportsTaskStarted(run.dbg)).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await waitForCondition(() => exportsTaskStarted(run.dbg), Boolean, {
			yieldControl: yieldTick,
		});
	} catch (error) {
		await run.env.cleanup();
		throw error;
	} finally {
		vi.useRealTimers();
	}
	return run;
}

// The service stub documented above `mockTouchFile`, installed for every case.
beforeEach(async () => {
	await installLspServiceDouble({
		supportsLSP: () => false,
		touchFile: mockTouchFile,
	});
});

afterEach(() => {
	vi.useRealTimers();
	delete process.env.PI_LENS_STARTUP_MODE;
});

it(
	"executes the ast-grep export path and reports the returned exports",
	async () => {
		const exports = new Map([
			["readConfig", "src/config.ts"],
			["writeConfig", "src/config.ts"],
		]);
		const scanExports = vi.fn(async () => exports);
		const { env, astGrepEnsure, dbg } = await runSessionStartPastExportsDefer(
			"full",
			(tmpDir) =>
				createTempFile(
					tmpDir,
					"package.json",
					JSON.stringify({ type: "module" }),
				),
			{ astGrepEnsure: async () => true, scanExports },
		);
		try {
			await vi.waitFor(() => expect(astGrepEnsure).toHaveBeenCalled(), {
				timeout: HEAVY_IO_TIMEOUT_MS,
			});
			await vi.waitFor(() => expect(scanExports).toHaveBeenCalled(), {
				timeout: HEAVY_IO_TIMEOUT_MS,
			});
			await vi.waitFor(
				() =>
					expect(dbg).toHaveBeenCalledWith(
						expect.stringContaining("exports scan: 2 functions found"),
					),
				{ timeout: HEAVY_IO_TIMEOUT_MS },
			);
		} finally {
			await env.cleanup();
		}
	},
	TEST_BUDGET_MS,
);

it(
	"exempts the current session's state file from the deferred retention sweep (#5702)",
	async () => {
		// The production wiring passes the coordinator's telemetry session id
		// into runLogCleanup; this pin drives the real handleSessionStart and
		// asserts the sweep reaped another session's aged state file but kept
		// the current session's, however old it is.
		const { env, notify, dbg } = await runSessionStart("quick", (tmpDir) => {
			const sessions = path.join(getProjectDataDir(tmpDir), "sessions");
			fs.mkdirSync(sessions, { recursive: true });
			const aged = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
			const current = path.join(
				sessions,
				`${RETENTION_WIRING_SESSION_ID}.json`,
			);
			fs.writeFileSync(current, "{}");
			fs.utimesSync(current, aged, aged);
			const other = path.join(
				sessions,
				"11112222-3333-4444-8555-666677778888.json",
			);
			fs.writeFileSync(other, "{}");
			fs.utimesSync(other, aged, aged);
		});
		try {
			const other = path.join(
				getProjectDataDir(env.tmpDir),
				"sessions",
				"11112222-3333-4444-8555-666677778888.json",
			);
			const current = path.join(
				getProjectDataDir(env.tmpDir),
				"sessions",
				`${RETENTION_WIRING_SESSION_ID}.json`,
			);
			await vi.waitFor(() => expect(fs.existsSync(other)).toBe(false), {
				timeout: HEAVY_IO_TIMEOUT_MS,
			});
			expect(fs.existsSync(current)).toBe(true);
			// #6488: a successful sweep is routine. It must reach the debug log
			// once and never the user (quietStartup cannot hide a notify).
			const records = () =>
				dbg.mock.calls.filter(([message]) =>
					String(message).includes("removed 1 session state files"),
				);
			await vi.waitFor(() => expect(records()).toHaveLength(1), {
				timeout: HEAVY_IO_TIMEOUT_MS,
			});
			expect(
				notify.mock.calls.filter(([message]) =>
					String(message).includes("log_cleanup"),
				),
			).toEqual([]);
		} finally {
			await env.cleanup();
		}
	},
	TEST_BUDGET_MS,
);

it(
	"warns at session start when a log-limit variable holds an unusable value (#5771)",
	async () => {
		// Nothing is old enough to sweep, so the only thing to report is the
		// variable the user wrote and the default that replaced it.
		vi.stubEnv("PI_LENS_LOG_RETENTION_DAYS", "seven");
		const { env, notify } = await runSessionStart("quick");
		try {
			await waitForCondition(
				() => notify.mock.calls,
				(calls) =>
					calls.some(
						([message, level]) =>
							level === "warning" &&
							String(message).includes(
								"ignored unusable PI_LENS_LOG_RETENTION_DAYS=seven",
							),
					),
				{ timeoutMs: HEAVY_IO_TIMEOUT_MS },
			);
			expect(notify).toHaveBeenCalledWith(
				expect.stringContaining(
					"ignored unusable PI_LENS_LOG_RETENTION_DAYS=seven",
				),
				"warning",
			);
		} finally {
			vi.unstubAllEnvs();
			await env.cleanup();
		}
	},
	TEST_BUDGET_MS,
);

// #4352: the defer table is keyed by runTask names. A key that matches no task
// ("ast-grep exports" for "ast-grep-exports") defers nothing, so the export scan
// started on the next tick and froze the TUI on cold boot. One setImmediate turn
// shows the difference: every next-tick scan has fired by then, while the 5400
// ms defer has not elapsed. The eventual run is covered by the ast-grep export
// path test above.
it(
	"defers ast-grep-exports by its taskDeferMs entry, not on the next tick (#4352)",
	async () => {
		const { env, astGrepEnsure, dbg } = await runSessionStart(
			"full",
			(tmpDir) =>
				createTempFile(
					tmpDir,
					"package.json",
					JSON.stringify({ type: "module" }),
				),
		);
		try {
			await new Promise((resolve) => setImmediate(resolve));
			expect(dbg).not.toHaveBeenCalledWith(
				expect.stringContaining("session_start task ast-grep-exports: start"),
			);
			expect(astGrepEnsure).not.toHaveBeenCalled();
		} finally {
			await env.cleanup();
		}
	},
	TEST_BUDGET_MS,
);

// #4352 round 2: a defer-table key whose task was removed ("project index")
// defers nothing and never runs. Every key must be a task session_start schedules,
// and each key keeps its staggered delay. The real seam is the scheduled debug
// line, which full-mode session_start emits for every task it starts.
it(
	"schedules every defer-table key with its staggered delay (#4352)",
	async () => {
		const { env, dbg } = await runSessionStart("full", (tmpDir) =>
			createTempFile(
				tmpDir,
				"package.json",
				JSON.stringify({ type: "module" }),
			),
		);
		try {
			await new Promise((resolve) => setImmediate(resolve));
			const scheduled = new Map<string, number>();
			for (const [msg] of dbg.mock.calls) {
				const match =
					/^session_start task (\S+): scheduled deferMs=(\d+)$/.exec(
						String(msg),
					);
				if (match) scheduled.set(match[1], Number(match[2]));
			}
			for (const key of Object.keys(STARTUP_TASK_DEFER_MS)) {
				expect(scheduled.has(key), `defer key ${key} is never scheduled`).toBe(
					true,
				);
			}
			expect(scheduled.get("call-graph")).toBe(5000);
			expect(scheduled.get("codebase-model")).toBe(5200);
			expect(scheduled.get("ast-grep-exports")).toBe(5400);
		} finally {
			await env.cleanup();
		}
	},
	TEST_BUDGET_MS,
);

it(
	"skips a disabled startup analyzer through session_start and records it",
	async () => {
		const { env, knipEnsure, dbg } = await runSessionStart(
			"full",
			(tmpDir) => {
				createTempFile(tmpDir, "package.json", JSON.stringify({}));
				createTempFile(tmpDir, "src/index.ts", "export const value = 1;\n");
			},
			{ getFlag: (name) => name === "no-knip", startupModeOverride: "full" },
		);
		try {
			await waitForCondition(
				() => dbg.mock.calls,
				(calls) =>
					calls.some(
						([message]) =>
							message === "session_start knip: skipped (disabled by config)",
					),
				{ timeoutMs: HEAVY_IO_TIMEOUT_MS },
			);
			expect(dbg).toHaveBeenCalledWith(
				"session_start knip: skipped (disabled by config)",
			);
			expect(knipEnsure).not.toHaveBeenCalled();
			expect(
				getDegradationSummary().some(
					(entry) => entry.kind === "startup-analyzer-disabled",
				),
			).toBe(true);
		} finally {
			await env.cleanup();
		}
	},
	TEST_BUDGET_MS,
);

describe("fixture-loaded startup precedence", () => {
	it("gives PI_LENS_STARTUP_MODE precedence through the scan consumer", async () => {
		const env = setupTestEnvironment("pi-lens-startup-env-precedence-");
		const globalPath = path.join(env.tmpDir, "global", "config.json");
		writeConfig(globalPath, { startup: { mode: "full" } });
		const globalConfig = loadPiLensGlobalConfig(globalPath);
		const projectConfig = loadPiLensProjectConfig(env.tmpDir);
		try {
			const result = await runSessionStart(
				"full",
				(tmpDir) => {
					createTempFile(tmpDir, "package.json", "{}");
					createTempFile(tmpDir, "src/index.ts", "export const value = 1;\n");
				},
				{
					globalConfig,
					projectConfig,
					startupModeEnv: "quick",
					getFlag: (name) =>
						resolvePiLensFlag(name, undefined, globalConfig, projectConfig),
				},
			);
			try {
				expect(result.knipAnalyze).not.toHaveBeenCalled();
				expect(result.dbg).toHaveBeenCalledWith(
					"session_start startup mode: quick",
				);
			} finally {
				await result.env.cleanup();
			}
		} finally {
			env.cleanup();
		}

		const inverse = setupTestEnvironment("pi-lens-startup-config-precedence-");
		const inversePath = path.join(inverse.tmpDir, "global", "config.json");
		writeConfig(inversePath, { startup: { mode: "quick" } });
		const inverseGlobal = loadPiLensGlobalConfig(inversePath);
		const inverseProject = loadPiLensProjectConfig(inverse.tmpDir);
		try {
			const result = await runSessionStart(
				"full",
				(tmpDir) => {
					createTempFile(tmpDir, "package.json", "{}");
					createTempFile(tmpDir, "src/index.ts", "export const value = 1;\n");
				},
				{
					globalConfig: inverseGlobal,
					projectConfig: inverseProject,
					startupModeEnv: "full",
					getFlag: (name) =>
						resolvePiLensFlag(name, undefined, inverseGlobal, inverseProject),
				},
			);
			try {
				await waitForCondition(
					() => result.knipAnalyze.mock.calls.length,
					(count) => count > 0,
					{ timeoutMs: HEAVY_IO_TIMEOUT_MS },
				);
				expect(result.dbg).toHaveBeenCalledWith(
					"session_start startup mode: full",
				);
			} finally {
				await result.env.cleanup();
			}
		} finally {
			inverse.cleanup();
		}
	});

	it("uses startup.mode config at the scan consumer", async () => {
		const env = setupTestEnvironment("pi-lens-startup-config-mode-");
		const globalConfig = loadPiLensGlobalConfig(
			path.join(env.tmpDir, "missing", "config.json"),
		);
		writeConfig(path.join(env.tmpDir, ".pi-lens.json"), {
			startup: { mode: "quick" },
		});
		const projectConfig = loadPiLensProjectConfig(env.tmpDir);
		try {
			const result = await runSessionStart(
				"full",
				(tmpDir) => {
					createTempFile(tmpDir, "package.json", "{}");
					createTempFile(tmpDir, "src/index.ts", "export const value = 1;\n");
				},
				{
					globalConfig,
					projectConfig,
					startupModeEnv: null,
					getFlag: (name) =>
						resolvePiLensFlag(name, undefined, globalConfig, projectConfig),
				},
			);
			try {
				expect(result.knipAnalyze).not.toHaveBeenCalled();
				expect(result.dbg).toHaveBeenCalledWith(
					"session_start startup mode: quick",
				);
			} finally {
				await result.env.cleanup();
			}
		} finally {
			env.cleanup();
		}
	});

	it("gives project fixtures precedence over global config for a flag and mode", async () => {
		const env = setupTestEnvironment("pi-lens-startup-project-precedence-");
		const globalPath = path.join(env.tmpDir, "global", "config.json");
		writeConfig(globalPath, {
			knip: { enabled: true },
			startup: { mode: "quick" },
		});
		writeConfig(path.join(env.tmpDir, ".pi-lens.json"), {
			knip: { enabled: false },
			startup: { mode: "full" },
		});
		const globalConfig = loadPiLensGlobalConfig(globalPath);
		const projectConfig = loadPiLensProjectConfig(env.tmpDir);
		try {
			const result = await runSessionStart(
				"full",
				(tmpDir) => createTempFile(tmpDir, "package.json", "{}"),
				{
					globalConfig,
					projectConfig,
					startupModeEnv: null,
					getFlag: (name) =>
						resolvePiLensFlag(name, undefined, globalConfig, projectConfig),
				},
			);
			try {
				expect(result.dbg).toHaveBeenCalledWith(
					"session_start startup mode: full",
				);
				await waitForCondition(
					() => result.dbg.mock.calls,
					(calls) =>
						calls.some(
							([message]) =>
								message === "session_start knip: skipped (disabled by config)",
						),
					{ timeoutMs: HEAVY_IO_TIMEOUT_MS },
				);
				expect(result.dbg).toHaveBeenCalledWith(
					"session_start knip: skipped (disabled by config)",
				);
				expect(result.knipEnsure).not.toHaveBeenCalled();
			} finally {
				await result.env.cleanup();
			}
		} finally {
			env.cleanup();
		}
	});

	it("defaults absent keys to enabled analyzers and full startup", async () => {
		const env = setupTestEnvironment("pi-lens-startup-defaults-");
		const globalConfig = loadPiLensGlobalConfig(
			path.join(env.tmpDir, "missing", "config.json"),
		);
		const projectConfig = loadPiLensProjectConfig(env.tmpDir);
		try {
			const result = await runSessionStart(
				"full",
				(tmpDir) => createTempFile(tmpDir, "package.json", "{}"),
				{
					globalConfig,
					projectConfig,
					getFlag: (name) =>
						resolvePiLensFlag(name, undefined, globalConfig, projectConfig),
				},
			);
			try {
				expect(result.dbg).toHaveBeenCalledWith(
					"session_start startup mode: full",
				);
				expect(result.dbg).not.toHaveBeenCalledWith(
					"session_start knip: skipped (disabled by config)",
				);
			} finally {
				await result.env.cleanup();
			}
		} finally {
			env.cleanup();
		}
	});

	it("keeps lens diagnostics and LSP alive when startup scans are disabled", async () => {
		const env = setupTestEnvironment("pi-lens-startup-scans-disabled-");
		writeConfig(path.join(env.tmpDir, ".pi-lens.json"), {
			startup: { mode: "full", scans: { enabled: false } },
		});
		const globalConfig = loadPiLensGlobalConfig(
			path.join(env.tmpDir, "missing", "config.json"),
		);
		const projectConfig = loadPiLensProjectConfig(env.tmpDir);
		try {
			const result = await runSessionStart(
				"full",
				(tmpDir) => createTempFile(tmpDir, "package.json", "{}"),
				{
					globalConfig,
					projectConfig,
					getFlag: (name) =>
						resolvePiLensFlag(name, undefined, globalConfig, projectConfig),
				},
			);
			try {
				expect(result.resetLSPService).toHaveBeenCalled();
				expect(result.dbg).toHaveBeenCalledWith(
					"session_start: skipping startup background scans (disabled by config)",
				);
				expect(result.dbg).not.toHaveBeenCalledWith(
					"session_start: skipping LSP initialization (disabled by config)",
				);
				expect(result.knipAnalyze).not.toHaveBeenCalled();
				expect(result.depEnsure).not.toHaveBeenCalled();
				expect(result.astGrepEnsure).not.toHaveBeenCalled();
			} finally {
				await result.env.cleanup();
			}
		} finally {
			env.cleanup();
		}
	});

	it("records startup analyzer skips once per session and re-arms after reset", async () => {
		const baseProjectConfig = loadPiLensProjectConfig(process.cwd());
		const result = await runSessionStart(
			"full",
			(tmpDir) => {
				createTempFile(tmpDir, "package.json", "{}");
				createTempFile(tmpDir, "src/index.ts", "export const value = 1;\n");
			},
			{
				projectConfig: {
					...baseProjectConfig,
					startup: { mode: "full", scans: { enabled: false } },
				},
				startupModeEnv: null,
			},
		);
		try {
			const first = getDegradationSummary().filter(
				(entry) => entry.kind === "startup-analyzer-disabled",
			);
			expect(first).toHaveLength(1);
			expect(first[0]?.latestReasons[0]?.subject).toBe("startup-scans");

			resetDegradationLedger();
			await result.repeatSessionStart();
			const second = getDegradationSummary().filter(
				(entry) => entry.kind === "startup-analyzer-disabled",
			);
			expect(second).toHaveLength(1);
			expect(second[0]?.latestReasons[0]?.subject).toBe("startup-scans");
		} finally {
			await result.env.cleanup();
		}
	});

	it("records data_dir_migrated once through the session-start drain", async () => {
		const result = await runSessionStart("quick", (tmpDir) => {
			const hashedDir = getProjectDataDir(tmpDir);
			const oldDir = path.join(
				path.dirname(hashedDir),
				path.basename(hashedDir).replace(/-[0-9a-f]{8}$/, ""),
			);
			fs.mkdirSync(oldDir, { recursive: true });
			fs.writeFileSync(path.join(oldDir, "marker.json"), "{}");
			_resetProjectDataDirMemoForTests();
		});
		try {
			const rows = getDegradationSummary().filter(
				(entry) => entry.kind === "data_dir_migrated",
			);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.count).toBe(1);
			expect(rows[0]?.latestReasons[0]?.subject).toMatch(/^[0-9a-f]{8}$/);
			expect(rows[0]?.latestReasons[0]?.reason).not.toContain("/");
		} finally {
			await result.env.cleanup();
		}
	});

	// Recurrence (#6568): project data moved out of a project's own `.pi-lens`
	// folder; a user whose marks were saved there must hear it once, not never
	// and not at every start.
	describe("the old project folder notice (#6568)", () => {
		// The default location is the subject; a runner may pin its own.
		beforeEach(() => {
			vi.stubEnv("PILENS_DATA_DIR", "");
		});
		afterEach(() => {
			vi.unstubAllEnvs();
		});

		it("tells once per project that the old .pi-lens folder no longer holds data", async () => {
			const result = await runSessionStart("quick", (tmpDir) => {
				const old = path.join(tmpDir, ".pi-lens");
				fs.mkdirSync(old, { recursive: true });
				fs.writeFileSync(path.join(old, "diagnostic-dispositions.json"), "{}");
			});
			try {
				const told = () =>
					result.notify.mock.calls.filter(([msg]) =>
						String(msg).includes(
							"no longer uses the project's .pi-lens folder",
						),
					);
				expect(told()).toHaveLength(1);
				expect(String(told()[0]?.[0])).toContain("no longer apply");
				expect(String(told()[0]?.[0])).toContain("projects/");
				const rows = getDegradationSummary().filter(
					(entry) => entry.kind === "legacy-data-dir-ignored",
				);
				expect(rows).toHaveLength(1);
				expect(rows[0]?.latestReasons[0]?.subject).toMatch(/^[0-9a-f]{8}$/);
				await result.repeatSessionStart();
				expect(told()).toHaveLength(1);
			} finally {
				await result.env.cleanup();
			}
		});

		it("keeps the notice for a later session on a host that shows nothing", async () => {
			const result = await runSessionStart(
				"quick",
				(tmpDir) => {
					const old = path.join(tmpDir, ".pi-lens");
					fs.mkdirSync(old, { recursive: true });
					fs.writeFileSync(path.join(old, "worklog.jsonl"), "");
				},
				{ tellOnce: null },
			);
			try {
				expect(claimLegacyDataNotice(result.env.tmpDir)).toBe(true);
			} finally {
				await result.env.cleanup();
			}
		});

		for (const [label, seed, subagent] of [
			["holds only configuration", "lsp.json", false],
			["is read by a subagent session", "worklog.jsonl", true],
		] as const) {
			it(`says nothing when the old folder ${label}`, async () => {
				if (subagent) vi.stubEnv("PI_SUBAGENT_CHILD", "1");
				_resetSubagentModeForTests();
				const result = await runSessionStart("quick", (tmpDir) => {
					const old = path.join(tmpDir, ".pi-lens");
					fs.mkdirSync(old, { recursive: true });
					fs.writeFileSync(path.join(old, seed), "{}");
				});
				try {
					expect(
						result.notify.mock.calls.filter(([msg]) =>
							String(msg).includes(".pi-lens folder"),
						),
					).toHaveLength(0);
				} finally {
					vi.unstubAllEnvs();
					_resetSubagentModeForTests();
					await result.env.cleanup();
				}
			});
		}

		it("says nothing at the home folder, whose .pi-lens is pi-lens's own", async () => {
			let restore = () => {};
			const result = await runSessionStart("quick", (tmpDir) => {
				const machine = path.join(tmpDir, ".pi-lens");
				fs.mkdirSync(path.join(machine, "cache"), { recursive: true });
				restore = withEnv({ PI_LENS_HOME: machine });
			});
			try {
				expect(
					result.notify.mock.calls.filter(([msg]) =>
						String(msg).includes(".pi-lens folder"),
					),
				).toHaveLength(0);
				expect(path.dirname(getProjectDataDir(result.env.tmpDir))).toBe(
					path.join(result.env.tmpDir, ".pi-lens", "projects"),
				);
			} finally {
				restore();
				await result.env.cleanup();
			}
		});
	});

	// RECURRENCE GUARDED: #4689 round 4. The data dir moved from a link
	// spelling's name to the real path's; the copy of what an earlier version
	// stored under the spelling must say once whether it carried everything.
	for (const [label, blockCache, expected] of [
		["copies every file", false, "the old directory is kept"],
		["cannot copy a file", true, "could not be copied"],
	] as const) {
		it(`records once that adopting a link spelling's data dir ${label}`, async (ctx) => {
			if (process.platform === "win32")
				return ctx.skip("the win32 name never moved");
			let alias = "";
			const result = await runSessionStart("quick", (tmpDir) => {
				alias = `${tmpDir}-alias`;
				fs.symlinkSync(tmpDir, alias, "dir");
				const dir = getProjectDataDir(tmpDir);
				const spelled = dataDir444(path.dirname(dir), alias);
				fs.mkdirSync(path.join(spelled, "cache"), { recursive: true });
				fs.writeFileSync(path.join(spelled, "cache", "marker.json"), "{}");
				if (blockCache) {
					fs.mkdirSync(dir, { recursive: true });
					fs.writeFileSync(path.join(dir, "cache"), "");
				}
				// The host starts under the link's spelling of the root.
				return alias;
			});
			try {
				const rows = getDegradationSummary().filter(
					(entry) => entry.kind === "data_dir_migrated",
				);
				expect(rows).toHaveLength(1);
				expect(rows[0]?.count).toBe(1);
				expect(rows[0]?.latestReasons[0]?.reason).toContain(expected);
				expect(rows[0]?.latestReasons[0]?.reason).not.toContain("/");
			} finally {
				fs.rmSync(alias, { force: true });
				await result.env.cleanup();
			}
		});
	}

	// Recurrence (#1129 F9 and F3, review of d873c8d74): marking a tmp checkout
	// ephemeral was silent, and nothing reaped a dead process's data dir.
	it("records a tmp checkout's ephemeral data dir once and sweeps a dead process's dir at session start", async () => {
		// 2147483646 is above every platform's pid ceiling, so kill(pid, 0)
		// answers ESRCH: a dead owner without signalling anything.
		let deadDir = "";
		const result = await runSessionStart("quick", (tmpDir) => {
			fs.mkdirSync(path.join(tmpDir, ".git", "objects"), { recursive: true });
			fs.writeFileSync(
				path.join(tmpDir, ".git", "HEAD"),
				"ref: refs/heads/main\n",
			);
			const ephemeralBase = path.dirname(
				path.dirname(getProjectDataDir(tmpDir)),
			);
			deadDir = path.join(ephemeralBase, "2147483646-deadbeef");
			fs.mkdirSync(path.join(deadDir, "slug-0123abcd"), { recursive: true });
			_resetProjectDataDirMemoForTests();
		});
		try {
			const rows = getDegradationSummary().filter(
				(entry) => entry.kind === "data-dir-ephemeral",
			);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.count).toBe(1);
			expect(rows[0]?.latestReasons[0]?.subject).toMatch(/^[0-9a-f]{8}$/);
			expect(rows[0]?.latestReasons[0]?.reason).not.toContain("/");
			await waitForCondition(
				() => fs.existsSync(deadDir),
				(exists) => !exists,
				{ timeoutMs: 2000 },
			);
		} finally {
			await result.env.cleanup();
		}
	});
});

describe(
	"runtime-session notifications",
	{
		timeout: TEST_BUDGET_MS,
	},
	() => {
		it("quick mode hydrates cached exports and rules from a fresh project snapshot", async () => {
			const env = setupTestEnvironment("pi-lens-session-snapshot-");
			const restoreStartupMode = setStartupMode("quick");
			const previousDataDir = process.env.PILENS_DATA_DIR;
			process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
			const runtime = new RuntimeCoordinator();
			try {
				saveProjectSnapshot(env.tmpDir, {
					version: PROJECT_SNAPSHOT_VERSION,
					projectRoot: env.tmpDir,
					generatedAt: new Date().toISOString(),
					seq: 0,
					files: {},
					symbols: {},
					reverseDeps: {},
					cachedExports: [["fromSnapshot", path.join(env.tmpDir, "src/a.ts")]],
					projectRulesScan: {
						hasCustomRules: true,
						rules: [
							{
								source: "root",
								name: "AGENTS.md",
								filePath: path.join(env.tmpDir, "AGENTS.md"),
								relativePath: "AGENTS.md",
							},
						],
					},
				});

				await handleSessionStart(
					withResidentBootstrap({
						ctxCwd: env.tmpDir,
						getFlag: (name: string) => name === "no-lsp",
						notify: () => {},
						dbg: () => {},
						log: () => {},
						runtime,
						cacheManager: { writeCache: () => {}, readCache: () => null },
						todoScanner: { scanDirectory: () => ({ items: [] }) },
						astGrepClient: {},
						biomeClient: {},
						ruffClient: {},
						knipClient: {},
						jscpdClient: {},
						depChecker: {},
						testRunnerClient: {},
						goClient: {},
						rustClient: {},
						ensureTool: async () => null,
						cleanStaleTsBuildInfo: () => [],
						resetDispatchBaselines: () => {},
						resetLSPService: () => {},
					}) as any,
				);

				expect(runtime.cachedExports.get("fromSnapshot")).toBe(
					path.join(env.tmpDir, "src/a.ts"),
				);
				expect(runtime.projectRulesScan.hasCustomRules).toBe(true);
				expect(runtime.projectRulesScan.rules[0]?.name).toBe("AGENTS.md");
			} finally {
				restoreStartupMode();
				// #4591: this case saves a snapshot and runs session start without
				// draining its persist, so the off-thread write can land after the
				// root is removed. Same order as the nested case below.
				try {
					await waitForCondition(
						() => getProjectSnapshotPersistStateForTests(env.tmpDir),
						(state) => !state.active && !state.queued,
					);
					await drainRegisteredBackgroundWritesForTests();
				} finally {
					if (previousDataDir === undefined) {
						delete process.env.PILENS_DATA_DIR;
					} else {
						process.env.PILENS_DATA_DIR = previousDataDir;
					}
				}
				env.cleanup();
			}
		});

		it("quick mode hydrates project-root snapshot when started from a nested cwd", async () => {
			const env = setupTestEnvironment("pi-lens-session-nested-snapshot-");
			const restoreStartupMode = setStartupMode("quick");
			const previousDataDir = process.env.PILENS_DATA_DIR;
			process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
			const runtime = new RuntimeCoordinator();
			const nestedFile = createTempFile(
				env.tmpDir,
				"packages/app/src/index.ts",
				"export const value = 1;\n",
			);
			const nestedCwd = path.dirname(nestedFile);
			createTempFile(
				env.tmpDir,
				"package.json",
				JSON.stringify({ type: "module" }),
			);
			try {
				saveProjectSnapshot(env.tmpDir, {
					version: PROJECT_SNAPSHOT_VERSION,
					projectRoot: env.tmpDir,
					generatedAt: new Date().toISOString(),
					seq: 0,
					files: {},
					symbols: {},
					reverseDeps: {},
					cachedExports: [["nestedSnapshot", nestedFile]],
					projectRulesScan: { hasCustomRules: true, rules: [] },
				});

				await handleSessionStart(
					withResidentBootstrap({
						ctxCwd: nestedCwd,
						getFlag: (name: string) => name === "no-lsp",
						notify: () => {},
						dbg: () => {},
						log: () => {},
						runtime,
						cacheManager: { writeCache: () => {}, readCache: () => null },
						todoScanner: { scanDirectory: () => ({ items: [] }) },
						astGrepClient: {},
						biomeClient: {},
						ruffClient: {},
						knipClient: {},
						jscpdClient: {},
						depChecker: {},
						testRunnerClient: {},
						goClient: {},
						rustClient: {},
						ensureTool: async () => null,
						cleanStaleTsBuildInfo: () => [],
						resetDispatchBaselines: () => {},
						resetLSPService: () => {},
					}) as any,
				);

				expect(runtime.cachedExports.get("nestedSnapshot")).toBe(nestedFile);
				expect(runtime.projectRulesScan.hasCustomRules).toBe(true);
			} finally {
				restoreStartupMode();
				// #2912: saveProjectSnapshot's body persist runs off-thread and its
				// write path recreates the root with a recursive mkdir. Unawaited,
				// it landed after cleanup every run (6/6), leaking this root --
				// the #3186 shape. Order, as in runtime-session-stale-ctx-scans-4815:
				// wait for the persist to go idle on a deadline that throws, drain the
				// registered writers, restore PILENS_DATA_DIR in its own finally, then
				// remove the root.
				try {
					await waitForCondition(
						() => getProjectSnapshotPersistStateForTests(env.tmpDir),
						(state) => !state.active && !state.queued,
					);
					await drainRegisteredBackgroundWritesForTests();
				} finally {
					if (previousDataDir === undefined) {
						delete process.env.PILENS_DATA_DIR;
					} else {
						process.env.PILENS_DATA_DIR = previousDataDir;
					}
				}
				env.cleanup();
			}
		});

		it("full mode emits build-cache warning while avoiding startup info noise", async () => {
			const { env, notify, scanDirectory, ensureTool, resetLSPService } =
				await runSessionStart("full");

			try {
				const infoCalls = notify.mock.calls.filter(
					([, level]) => level === "info",
				);
				const warningCalls = notify.mock.calls.filter(
					([, level]) => level === "warning",
				);

				expect(infoCalls).toHaveLength(0);
				// TypeScript build cache warning still expected
				expect(
					warningCalls.some(([msg]) => msg.includes("TypeScript build cache")),
				).toBe(true);
				// ERROR DEBT feature removed - no longer expected
				expect(warningCalls.some(([msg]) => msg.includes("ERROR DEBT"))).toBe(
					false,
				);
				expect(scanDirectory).not.toHaveBeenCalled();
				expect(ensureTool).not.toHaveBeenCalled();
				expect(resetLSPService).toHaveBeenCalledWith({
					fast: true,
					reason: "session_start",
				});
			} finally {
				await env.cleanup();
			}
		});

		it("full mode preinstalls only the startup defaults whose installer entry opts in (#5410 D9)", async () => {
			// Recurrence: `firePreinstallDefaults` ran `ensureTool` for every
			// `startup.defaults` entry, so rubocop was installed (a whole gem root
			// write) for any configured Ruby project with no opt-in anywhere.
			const { env, ensureTool } = await runSessionStart("full", (tmpDir) => {
				fs.writeFileSync(
					path.join(tmpDir, "Gemfile"),
					'source "https://rubygems.org"\n',
				);
				fs.writeFileSync(path.join(tmpDir, "app.rb"), "puts 1\n");
				fs.writeFileSync(path.join(tmpDir, "run.sh"), "#!/bin/sh\necho 1\n");
			});

			try {
				const asked = (ensureTool.mock.calls as unknown as string[][]).map(
					(call) => call[0],
				);
				// Control: the preinstall path ran, for a tool that opts in.
				expect(asked).toContain("shellcheck");
				expect(asked).not.toContain("rubocop");
			} finally {
				await env.cleanup();
			}
		});

		it("full mode preinstalls prettier for a package.json that starts with a UTF-8 BOM (#5980)", async () => {
			// Recurrence: the probe parsed package.json with a bare `JSON.parse`, so
			// a BOM (Windows PowerShell and Visual Studio write one) read as "no
			// package.json" and a prettier project never got the preinstall.
			const { env, ensureTool } = await runSessionStart("full", (tmpDir) => {
				fs.writeFileSync(
					path.join(tmpDir, "package.json"),
					String.fromCharCode(0xfeff) +
						JSON.stringify({ devDependencies: { prettier: "^3.0.0" } }),
				);
			});

			try {
				// The probe is fire-and-forget behind an async read: wait on the real
				// effect (the `prettier` request), not a timer.
				await waitForCondition(
					() =>
						(ensureTool.mock.calls as unknown as string[][]).some(
							(call) => call[0] === "prettier",
						),
					Boolean,
					{
						yieldControl: () =>
							new Promise<void>((resolve) => setImmediate(resolve)),
					},
				);
			} finally {
				await env.cleanup();
			}
		});

		it("quick mode skips build-cache cleanup and error-debt checks", async () => {
			const { env, notify, scanDirectory, ensureTool } =
				await runSessionStart("quick");

			try {
				const infoCalls = notify.mock.calls.filter(
					([, level]) => level === "info",
				);
				const warningCalls = notify.mock.calls.filter(
					([, level]) => level === "warning",
				);

				expect(infoCalls).toHaveLength(0);
				expect(
					warningCalls.some(([msg]) => msg.includes("TypeScript build cache")),
				).toBe(false);
				expect(warningCalls.some(([msg]) => msg.includes("ERROR DEBT"))).toBe(
					false,
				);
				expect(scanDirectory).not.toHaveBeenCalled();
				expect(ensureTool).not.toHaveBeenCalled();
			} finally {
				await env.cleanup();
			}
		});

		it("defers startup scan task bodies until after session_start returns", async () => {
			const { env, scanFile } = await runSessionStart("full", (tmpDir) => {
				createTempFile(
					tmpDir,
					"package.json",
					JSON.stringify({ type: "module" }),
				);
				createTempFile(tmpDir, "src/index.ts", "export const value = 1;\n");
			});

			try {
				// The todo scan now runs per-file via scanFile (chunked/yielded) rather
				// than a single blocking scanDirectory. It must be deferred until after
				// session_start returns, then run.
				expect(scanFile).not.toHaveBeenCalled();
				await vi.waitFor(() => expect(scanFile).toHaveBeenCalled(), {
					timeout: HEAVY_IO_TIMEOUT_MS,
				});
			} finally {
				await env.cleanup();
			}
		});

		it("slow-FS mode skips heavyweight CLI scans but keeps the later in-process scans (#462)", async () => {
			process.env.PI_LENS_FORCE_SLOW_FS = "1";
			_resetSlowFsForTests();
			try {
				const {
					env,
					notify,
					scanFile,
					astGrepEnsure,
					knipAnalyze,
					jscpdEnsure,
				} = await runSessionStartPastExportsDefer("full", (tmpDir) => {
					createTempFile(
						tmpDir,
						"package.json",
						JSON.stringify({ type: "module" }),
					);
					createTempFile(tmpDir, "src/index.ts", "export const value = 1;\n");
				});

				try {
					// ast-grep-exports is scheduled AFTER the seven skipped scans in
					// scheduleStartupScans — it must still run in slow-FS mode (the
					// original guard was an early `return` that wrongly killed it and
					// call-graph/codebase-model/word-index along with knip/jscpd/etc).
					await vi.waitFor(
						() => expect(astGrepEnsure).toHaveBeenCalledTimes(1),
						{
							timeout: HEAVY_IO_TIMEOUT_MS,
						},
					);
					// todo (before the guard) also stays on.
					await vi.waitFor(() => expect(scanFile).toHaveBeenCalled(), {
						timeout: HEAVY_IO_TIMEOUT_MS,
					});

					// The external-CLI scans are skipped…
					expect(knipAnalyze).not.toHaveBeenCalled();
					expect(jscpdEnsure).not.toHaveBeenCalled();
					// …with a visible degradation notice, never silently.
					expect(
						notify.mock.calls.some(([msg]) =>
							String(msg).includes("PI_LENS_ALLOW_SLOW_FS_SCAN=1"),
						),
					).toBe(true);
				} finally {
					await env.cleanup();
				}
			} finally {
				delete process.env.PI_LENS_FORCE_SLOW_FS;
				_resetSlowFsForTests();
			}
		});

		it("subagent light mode skips heavyweight CLI scans but keeps the later in-process scans (#449)", async () => {
			process.env.PI_SUBAGENT_CHILD = "1";
			_resetSubagentModeForTests();
			try {
				const {
					env,
					notify,
					scanFile,
					astGrepEnsure,
					knipAnalyze,
					jscpdEnsure,
					dbg,
				} = await runSessionStartPastExportsDefer("full", (tmpDir) => {
					createTempFile(
						tmpDir,
						"package.json",
						JSON.stringify({ type: "module" }),
					);
					createTempFile(tmpDir, "src/index.ts", "export const value = 1;\n");
				});

				try {
					// In-process scans (ast-grep-exports, todo) stay on — same contract
					// as the slow-FS gate above.
					await vi.waitFor(
						() => expect(astGrepEnsure).toHaveBeenCalledTimes(1),
						{
							timeout: HEAVY_IO_TIMEOUT_MS,
						},
					);
					await vi.waitFor(() => expect(scanFile).toHaveBeenCalled(), {
						timeout: HEAVY_IO_TIMEOUT_MS,
					});

					// The external-CLI scans are skipped…
					expect(knipAnalyze).not.toHaveBeenCalled();
					expect(jscpdEnsure).not.toHaveBeenCalled();
					// …with a visible degradation notice, never silently.
					expect(
						notify.mock.calls.some(([msg]) =>
							String(msg).includes("PI_LENS_SUBAGENT_FULL=1"),
						),
					).toBe(true);
					// The LSP pre-warm is also skipped in light mode — the dbg log line
					// is the only cheaply observable signal here (the LSP service mock's
					// supportsLSP:false already makes touchFile call-count useless as a
					// discriminator between "skipped" and "ran but found no LSP-backed
					// file to warm").
					expect(
						dbg.mock.calls.some(([msg]) =>
							String(msg).includes("skipping pre-warm (subagent session)"),
						),
					).toBe(true);
					expect(mockTouchFile).not.toHaveBeenCalled();
				} finally {
					await env.cleanup();
				}
			} finally {
				delete process.env.PI_SUBAGENT_CHILD;
				_resetSubagentModeForTests();
			}
		});

		it("PI_LENS_SUBAGENT_FULL=1 restores full behavior inside a subagent session (#449)", async () => {
			process.env.PI_SUBAGENT_CHILD = "1";
			process.env.PI_LENS_SUBAGENT_FULL = "1";
			_resetSubagentModeForTests();
			try {
				const { env, notify, knipAnalyze, jscpdEnsure } = await runSessionStart(
					"full",
					(tmpDir) => {
						createTempFile(
							tmpDir,
							"package.json",
							JSON.stringify({ type: "module" }),
						);
						createTempFile(tmpDir, "src/index.ts", "export const value = 1;\n");
					},
				);

				try {
					await vi.waitFor(() => expect(knipAnalyze).toHaveBeenCalledTimes(1), {
						timeout: HEAVY_IO_TIMEOUT_MS,
					});
					expect(jscpdEnsure).toHaveBeenCalledTimes(1);
					expect(
						notify.mock.calls.some(([msg]) =>
							String(msg).includes("PI_LENS_SUBAGENT_FULL=1"),
						),
					).toBe(false);
				} finally {
					await env.cleanup();
				}
			} finally {
				delete process.env.PI_SUBAGENT_CHILD;
				delete process.env.PI_LENS_SUBAGENT_FULL;
				_resetSubagentModeForTests();
			}
		});

		it("startupModeOverride:'full' on first call gets full mode (MCP host path, #546)", async () => {
			// Simulate the MCP host: first call of the process, no PI_LENS_STARTUP_MODE
			// set in env, but deps.startupModeOverride = "full". The dbg log line
			// "startup mode: full" is the cheapest reliable discriminant — it's
			// emitted synchronously for every startup mode before the quick/full
			// branch diverges.
			const env = setupTestEnvironment("pi-lens-mcp-startup-mode-");
			const globals = globalThis as unknown as {
				__piLensFirstSessionDone?: boolean;
				__piLensWarmupScheduled?: boolean;
			};
			const prevFirst = globals.__piLensFirstSessionDone;
			const prevWarmup = globals.__piLensWarmupScheduled;
			globals.__piLensFirstSessionDone = false;
			globals.__piLensWarmupScheduled = false;
			delete process.env.PI_LENS_STARTUP_MODE;
			const dbg = vi.fn();
			try {
				await handleSessionStart(
					withResidentBootstrap({
						ctxCwd: env.tmpDir,
						startupModeOverride: "full",
						getFlag: (name: string) => name === "no-lsp",
						notify: () => {},
						dbg,
						log: () => {},
						runtime: {
							sessionGeneration: 1,
							isCurrentSession: () => true,
							markStartupScanInFlight: () => {},
							clearStartupScanInFlight: () => {},
							complexityBaselines: new Set(),
							resetForSession: () => {},
							projectRoot: "",
							projectRulesScan: { hasCustomRules: false, rules: [] },
							cachedExports: new Map(),
							errorDebtBaseline: { testsPassed: true, buildPassed: true },
						},
						cacheManager: { writeCache: () => {}, readCache: () => null },
						todoScanner: {
							scanDirectory: () => ({ items: [] }),
							scanFile: () => [],
						},
						astGrepClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
							scanExports: async () => new Map(),
						},
						biomeClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						ruffClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						knipClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
							analyze: async () => ({
								success: true,
								issues: [],
								unusedExports: [],
								unusedFiles: [],
								unusedDeps: [],
								unlistedDeps: [],
								summary: "skipped",
							}),
						},
						jscpdClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						depChecker: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						testRunnerClient: {
							detectRunner: () => ({ runner: "vitest", config: null }),
							runTestFile: () => ({ failed: 1, error: false }),
						},
						goClient: { isGoAvailableAsync: async () => false },
						rustClient: { isAvailableAsync: async () => false },
						ensureTool: async () => null,
						cleanStaleTsBuildInfo: () => [],
						resetDispatchBaselines: () => {},
						resetLSPService: () => {},
					}) as any,
				);
				// dbg records the resolved startup mode synchronously
				expect(
					dbg.mock.calls.some(([msg]) =>
						String(msg).includes("startup mode: full"),
					),
				).toBe(true);
				// quick-mode emits a "skipping slow tool probes" dbg line; full does not
				expect(
					dbg.mock.calls.some(([msg]) =>
						String(msg).includes("quick mode active"),
					),
				).toBe(false);
			} finally {
				globals.__piLensFirstSessionDone = prevFirst;
				globals.__piLensWarmupScheduled = prevWarmup;
				env.cleanup();
			}
		});

		it("plain/TUI first call (no startupModeOverride) still gets quick mode (#546 non-regression)", async () => {
			// Ensure the TUI path is unchanged: first call with no override → quick.
			const env = setupTestEnvironment("pi-lens-tui-startup-mode-");
			const globals = globalThis as unknown as {
				__piLensFirstSessionDone?: boolean;
				__piLensWarmupScheduled?: boolean;
			};
			const prevFirst = globals.__piLensFirstSessionDone;
			const prevWarmup = globals.__piLensWarmupScheduled;
			globals.__piLensFirstSessionDone = false;
			globals.__piLensWarmupScheduled = false;
			delete process.env.PI_LENS_STARTUP_MODE;
			const dbg = vi.fn();
			try {
				await handleSessionStart(
					withResidentBootstrap({
						ctxCwd: env.tmpDir,
						// no startupModeOverride → TUI heuristic applies → quick
						getFlag: (name: string) => name === "no-lsp",
						notify: () => {},
						dbg,
						log: () => {},
						runtime: {
							sessionGeneration: 1,
							isCurrentSession: () => true,
							markStartupScanInFlight: () => {},
							clearStartupScanInFlight: () => {},
							complexityBaselines: new Set(),
							resetForSession: () => {},
							projectRoot: "",
							projectRulesScan: { hasCustomRules: false, rules: [] },
							cachedExports: new Map(),
							errorDebtBaseline: { testsPassed: true, buildPassed: true },
						},
						cacheManager: { writeCache: () => {}, readCache: () => null },
						todoScanner: {
							scanDirectory: () => ({ items: [] }),
							scanFile: () => [],
						},
						astGrepClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
							scanExports: async () => new Map(),
						},
						biomeClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						ruffClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						knipClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
							analyze: async () => ({
								success: true,
								issues: [],
								unusedExports: [],
								unusedFiles: [],
								unusedDeps: [],
								unlistedDeps: [],
								summary: "skipped",
							}),
						},
						jscpdClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						depChecker: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						testRunnerClient: {
							detectRunner: () => ({ runner: "vitest", config: null }),
							runTestFile: () => ({ failed: 1, error: false }),
						},
						goClient: { isGoAvailableAsync: async () => false },
						rustClient: { isAvailableAsync: async () => false },
						ensureTool: async () => null,
						cleanStaleTsBuildInfo: () => [],
						resetDispatchBaselines: () => {},
						resetLSPService: () => {},
					}) as any,
				);
				expect(
					dbg.mock.calls.some(([msg]) =>
						String(msg).includes("startup mode: quick"),
					),
				).toBe(true);
				expect(
					dbg.mock.calls.some(([msg]) =>
						String(msg).includes("quick mode active"),
					),
				).toBe(true);
			} finally {
				globals.__piLensFirstSessionDone = prevFirst;
				globals.__piLensWarmupScheduled = prevWarmup;
				env.cleanup();
			}
		});

		it("explicit PI_LENS_STARTUP_MODE env wins over startupModeOverride (both hosts, #546)", async () => {
			// Even with startupModeOverride:"full", if PI_LENS_STARTUP_MODE=quick is
			// set, the env var takes precedence (highest priority rule).
			const env = setupTestEnvironment("pi-lens-env-override-startup-mode-");
			const globals = globalThis as unknown as {
				__piLensFirstSessionDone?: boolean;
				__piLensWarmupScheduled?: boolean;
			};
			const prevFirst = globals.__piLensFirstSessionDone;
			const prevWarmup = globals.__piLensWarmupScheduled;
			globals.__piLensFirstSessionDone = false;
			globals.__piLensWarmupScheduled = false;
			process.env.PI_LENS_STARTUP_MODE = "quick";
			const dbg = vi.fn();
			try {
				await handleSessionStart(
					withResidentBootstrap({
						ctxCwd: env.tmpDir,
						startupModeOverride: "full", // would normally force full for MCP host…
						getFlag: (name: string) => name === "no-lsp",
						notify: () => {},
						dbg,
						log: () => {},
						runtime: {
							sessionGeneration: 1,
							isCurrentSession: () => true,
							markStartupScanInFlight: () => {},
							clearStartupScanInFlight: () => {},
							complexityBaselines: new Set(),
							resetForSession: () => {},
							projectRoot: "",
							projectRulesScan: { hasCustomRules: false, rules: [] },
							cachedExports: new Map(),
							errorDebtBaseline: { testsPassed: true, buildPassed: true },
						},
						cacheManager: { writeCache: () => {}, readCache: () => null },
						todoScanner: {
							scanDirectory: () => ({ items: [] }),
							scanFile: () => [],
						},
						astGrepClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
							scanExports: async () => new Map(),
						},
						biomeClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						ruffClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						knipClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
							analyze: async () => ({
								success: true,
								issues: [],
								unusedExports: [],
								unusedFiles: [],
								unusedDeps: [],
								unlistedDeps: [],
								summary: "skipped",
							}),
						},
						jscpdClient: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						depChecker: {
							isAvailable: () => false,
							ensureAvailable: async () => false,
						},
						testRunnerClient: {
							detectRunner: () => ({ runner: "vitest", config: null }),
							runTestFile: () => ({ failed: 1, error: false }),
						},
						goClient: { isGoAvailableAsync: async () => false },
						rustClient: { isAvailableAsync: async () => false },
						ensureTool: async () => null,
						cleanStaleTsBuildInfo: () => [],
						resetDispatchBaselines: () => {},
						resetLSPService: () => {},
					}) as any,
				);
				// PI_LENS_STARTUP_MODE=quick wins → resolveStartupMode() returns "quick"
				// before the heuristic even runs (env var check skips the override branch)
				expect(
					dbg.mock.calls.some(([msg]) =>
						String(msg).includes("startup mode: quick"),
					),
				).toBe(true);
			} finally {
				globals.__piLensFirstSessionDone = prevFirst;
				globals.__piLensWarmupScheduled = prevWarmup;
				env.cleanup();
			}
		});

		it("limits deferred availability probes to relevant uncovered tools", async () => {
			const {
				env,
				biomeEnsure,
				ruffEnsure,
				depEnsure,
				astGrepEnsure,
				knipEnsure,
				knipAnalyze,
				jscpdEnsure,
			} = await runSessionStartPastExportsDefer("full", (tmpDir) => {
				createTempFile(
					tmpDir,
					"package.json",
					JSON.stringify({ type: "module" }),
				);
				createTempFile(tmpDir, "src/index.ts", "export const value = 1;\n");
			});

			try {
				// Exactly once: the startup madge scan ensures madge; a deferred madge
				// probe on top of it was the duplicate this test exists to catch.
				await vi.waitFor(() => expect(depEnsure).toHaveBeenCalledTimes(1), {
					timeout: HEAVY_IO_TIMEOUT_MS,
				});
				await vi.waitFor(() => expect(astGrepEnsure).toHaveBeenCalledTimes(1), {
					timeout: HEAVY_IO_TIMEOUT_MS,
				});

				// biome is covered by startup preinstall; ast-grep/knip/jscpd by startup
				// scans. ruff is irrelevant for this JS/TS-only project.
				expect(biomeEnsure).not.toHaveBeenCalled();
				expect(ruffEnsure).not.toHaveBeenCalled();
				expect(knipEnsure).not.toHaveBeenCalled();
				expect(knipAnalyze).toHaveBeenCalledTimes(1);
				expect(jscpdEnsure).toHaveBeenCalledTimes(1);
			} finally {
				await env.cleanup();
			}
		});
	},
);

// #1609 review F1: sweepOwnStagingFiles never recurses, so the session_start
// orphan sweep must list every atomic-write-writing directory explicitly.
// clients/installer/index.ts writes downloaded tool binaries into
// getGlobalPiLensDir()/bin and /tools (GITHUB_BIN_DIR / TOOLS_DIR) — a kill
// mid-install (this PR's own motivating scenario) can leave an orphaned
// staging file behind there, and unique pid-thread-seq staging names mean
// repeated kills ACCUMULATE orphans rather than overwriting one. Pre-fix,
// runtime-session.ts's sweep call omitted both directories entirely, so an
// orphan planted there was never reaped by session_start.
describe(
	"session_start orphan-stage sweep (#1609 review F1)",
	{
		timeout: TEST_BUDGET_MS,
	},
	() => {
		it("reaps a dead-pid orphan staging file in the installer's bin/ and tools/ dirs", async () => {
			const globalDir = getGlobalPiLensDir();
			const binDir = path.join(globalDir, "bin");
			const toolsDir = path.join(globalDir, "tools");
			fs.mkdirSync(binDir, { recursive: true });
			fs.mkdirSync(toolsDir, { recursive: true });
			const deadPid = findDeadPid();
			const binOrphan = path.join(binDir, `ktlint.tmp-${deadPid}-0-1`);
			const toolsOrphan = path.join(
				toolsDir,
				`package.json.tmp-${deadPid}-0-2`,
			);
			fs.writeFileSync(binOrphan, "orphan binary bytes");
			fs.writeFileSync(toolsOrphan, "orphan package.json bytes");

			const { env } = await runSessionStart("quick");
			try {
				// The sweep is fire-and-forget (void ...).catch(...)) inside
				// handleSessionStart, so poll for the orphans' removal rather than
				// asserting synchronously after the call returns.
				await vi.waitFor(
					() => {
						if (fs.existsSync(binOrphan) || fs.existsSync(toolsOrphan)) {
							throw new Error("orphan staging files not yet reaped");
						}
					},
					{ timeout: HEAVY_IO_TIMEOUT_MS },
				);
			} finally {
				fs.rmSync(binDir, { recursive: true, force: true });
				fs.rmSync(toolsDir, { recursive: true, force: true });
				await env.cleanup();
			}
		});
	},
);
