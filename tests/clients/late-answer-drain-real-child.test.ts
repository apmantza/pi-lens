// flake-shape: real-process-spawn — a real LSPService.touchFile drives a fake LSP child over stdio, so the send time and pending mark are production ones
// flake-shape: ungoverned-wait-for — the publication comes from that child process; no fake clock delivers it
import * as fs from "node:fs";
import * as path from "node:path";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { REAL_CHILD_SPEED, startFastClock } from "../support/fast-clock.js";
import {
	collectSettledLateAnswers,
	LATE_AUX_SETTLE_BOUND_MS,
	recoverLateAnswer,
} from "../../clients/late-answer-drain.js";
import { resetBoundedTelemetry } from "../../clients/bounded-telemetry.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import { normalizeLoggedPath } from "../../clients/path-utils.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
	resetOncePerSessionPhases,
} from "../../clients/latency-logger.js";
import { _setServersForFileForTests } from "../../clients/lsp/config.js";
import { LSPService } from "../../clients/lsp/index.js";
import type { LSPProcess } from "../../clients/lsp/launch.js";
import {
	hasPendingAuxiliaryCoverage,
	markPendingLatePrimaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import { resetWorkspaceDiagnosticsCacheSession } from "../../clients/lsp/workspace-diagnostics-session.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { spawnFakeLspServer } from "../support/fake-lsp-server.js";
import { installLspService } from "../support/lsp-service-seam.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { setupTestEnvironment } from "./test-utils.js";

beforeEach(() => {
	vi.stubEnv("PI_LENS_TEST_MODE", "0");
	resetPendingAuxiliaryCoverage();
	resetBoundedTelemetry();
	resetDegradationLedger();
	resetOncePerSessionPhases();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	resetPendingAuxiliaryCoverage();
});

function fixture() {
	const env = setupTestEnvironment("pi-lens-settle-drain");
	const file = path.join(env.tmpDir, "code.py");
	fs.writeFileSync(file, "value = 1\n");
	const past = new Date(Date.now() - 10_000);
	fs.utimesSync(file, past, past);
	return {
		file,
		cwd: env.tmpDir,
		sessionId: "settle-test-session",
		signal: undefined,
		isCurrent: () => true,
		runtime: new RuntimeCoordinator(),
		cacheManager: new CacheManager(false),
		lensGuardEnabled: false,
	};
}

async function gaps() {
	await flushLatencyLog();
	const read = readNdjsonRows(getLatencyLogPath());
	expect(read.skipped).toBe(0);
	return read.rows.filter(
		(r) =>
			r.phase === "lsp_scanner_coverage_gap" &&
			String((r.metadata as any)?.source).startsWith("late-"),
	);
}

beforeEach(() => {
	onTestFinished(startFastClock(REAL_CHILD_SPEED));
});

describe("a real send's auxiliary allowance (#6369)", () => {
	let service: LSPService | undefined;
	afterEach(async () => {
		vi.useRealTimers();
		await service?.shutdown();
		_setServersForFileForTests(undefined);
	});

	/** A real LSPService whose one auxiliary is a wire-controlled child. */
	async function realAux(
		name: string,
		content: string,
		publishDelayMs: number,
		auxEnv: NodeJS.ProcessEnv = {},
	) {
		const base = fixture();
		const file = path.join(base.cwd, name);
		fs.writeFileSync(file, content);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(file, past, past);
		vi.stubEnv("PI_LENS_AUX_GRACE_MS", "100");
		const children = new Map<string, LSPProcess>();
		const server = (id: string, delayMs: number) => ({
			id,
			name: id,
			extensions: [path.extname(name)],
			idleEviction: "resident" as const,
			root: async () => base.cwd,
			spawn: async () => {
				const child = await spawnFakeLspServer({
					cwd: base.cwd,
					env: {
						...process.env,
						FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
						FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:0",
						FAKE_LSP_PUSH_DIAGNOSTIC_DELAY_MS: String(delayMs),
						...(id === "opengrep" ? auxEnv : {}),
					},
				});
				children.set(id, child);
				return { process: child, source: "direct" as const };
			},
		});
		// A with-auxiliary touch needs a primary; it answers at once.
		_setServersForFileForTests(() => [
			{ ...server("fake-primary", 0), role: "language" as const },
			{ ...server("opengrep", publishDelayMs), role: "auxiliary" as const },
		]);
		const real = installLspService(new LSPService());
		service = real;
		const touch = (body = content) =>
			real.touchFile(file, body, {
				clientScope: "with-auxiliary",
				auxiliaryServerIds: ["opengrep"],
				collectDiagnostics: true,
				sessionId: base.sessionId,
			});
		await touch();
		expect(hasPendingAuxiliaryCoverage(file, "opengrep", base.sessionId)).toBe(
			true,
		);
		const published = () =>
			vi.waitFor(async () => {
				const cached = await real.readCachedDiagnosticsForServers(
					file,
					new Set(["opengrep"]),
				);
				expect(cached.get("opengrep")?.publishedAt).toBeDefined();
			});
		return {
			args: { ...base, file },
			touch,
			published,
			service: real,
			children,
		};
	}

	/** Fake the clock and timers, then move the clock only. */
	function passTime(ms: number): void {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		vi.setSystemTime(Date.now() + ms);
	}

	/** The file's language server has a pair too, read once and not waited for (#6094). */
	const readsOfOpengrep = (probe: {
		mock: { calls: [string, ReadonlySet<string>][] };
	}): number =>
		probe.mock.calls.filter(([, servers]) => servers.has("opengrep")).length;

	const realSetTimeout = setTimeout;
	const pause = (timer: typeof setTimeout, ms: number) =>
		new Promise((resolve) => timer(resolve, ms));

	/** Drain real IO and any poll timer until the settle resolves. */
	async function runToEnd<T>(run: Promise<T>): Promise<T> {
		let done = false;
		void run.then(() => {
			done = true;
		});
		while (!done) {
			await pause(realSetTimeout, 10);
			if (!done) await vi.advanceTimersToNextTimerAsync();
		}
		return run;
	}

	const reasons = async (file: string) =>
		(await gaps())
			.filter((row) => row.filePath === normalizeLoggedPath(file))
			.map((row) => (row.metadata as any).reason);

	it.each([
		["code.py", "value = 1\n"],
		["code.ts", "export const value = 1;\n"],
	])("does not wait again for a spent allowance (%s)", async (name, body) => {
		const { args, service } = await realAux(name, body, 120_000);
		passTime(LATE_AUX_SETTLE_BOUND_MS);
		const probe = vi.spyOn(service, "readCachedDiagnosticsForServers");
		expect(await runToEnd(collectSettledLateAnswers(args))).toBeUndefined();
		// Read once; a renewed clock would poll again.
		expect(readsOfOpengrep(probe)).toBe(1);
		expect(await reasons(args.file)).toEqual([
			"late-auxiliary-send-allowance-spent-at-settle",
		]);
		expect(
			hasPendingAuxiliaryCoverage(args.file, "opengrep", args.sessionId),
		).toBe(true);
	});

	// #6471: settle polled a dead auxiliary to its wall, about 3 s, while
	// turn end drops the same pair at once.
	it("does not wait for an auxiliary whose process is dead (#6471)", async () => {
		const { args, service, children } = await realAux(
			"code.py",
			"value = 1\n",
			120_000,
		);
		children.get("opengrep")?.process.kill("SIGKILL");
		await vi.waitFor(async () => {
			const cached = await service.readCachedDiagnosticsForServers(
				args.file,
				new Set(["opengrep"]),
			);
			expect(cached.has("opengrep")).toBe(false);
		});
		expect(await settlePolls(service, args)).toBe(1);
		expect(await reasons(args.file)).toEqual([
			"late-auxiliary-client-gone-at-settle",
		]);
	}, 20_000);

	it("waits only the remaining time and delivers a finding that lands in it", async () => {
		const { args, published } = await realAux("code.py", "value = 1\n", 600);
		await published();
		expect(await collectSettledLateAnswers(args)).toContain(
			"finding after a multibyte glyph",
		);
		expect(await reasons(args.file)).toEqual([]);
	});

	it("delivers a cached answer after the allowance is spent", async () => {
		const { args, published } = await realAux("code.py", "value = 1\n", 300);
		await published();
		passTime(LATE_AUX_SETTLE_BOUND_MS * 2);
		expect(await runToEnd(collectSettledLateAnswers(args))).toContain(
			"finding after a multibyte glyph",
		);
		expect(await reasons(args.file)).toEqual([]);
	});

	it("delivers a spent pair's answer while settle waits on another pair (#6460 F1)", async () => {
		// Both publish 4100 ms after their send: A inside B's wait, B after it.
		const { args, service } = await realAux("code.py", "value = 1\n", 4_100);
		await new Promise((resolve) => setTimeout(resolve, 2_600));
		const other = path.join(args.cwd, "other.py");
		fs.writeFileSync(other, "value = 2\n");
		await service.touchFile(other, "value = 2\n", {
			clientScope: "with-auxiliary",
			auxiliaryServerIds: ["opengrep"],
			collectDiagnostics: true,
			sessionId: args.sessionId,
		});
		// A's allowance is now spent; B has most of its own left.
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(await collectSettledLateAnswers(args)).toContain("code.py");
		expect(await reasons(args.file)).toEqual([]);
		expect(await reasons(other)).toEqual([
			"late-auxiliary-send-allowance-spent-at-settle",
		]);
	}, 20_000);

	/** Let the send's allowance run out on the real clock. */
	const spendAllowance = () =>
		new Promise((resolve) => setTimeout(resolve, LATE_AUX_SETTLE_BOUND_MS));

	/** Settle and count its polls: a spent allowance is read once. */
	async function settlePolls(
		real: LSPService,
		args: Parameters<typeof collectSettledLateAnswers>[0],
	) {
		const probe = vi.spyOn(real, "readCachedDiagnosticsForServers");
		await collectSettledLateAnswers(args);
		return readsOfOpengrep(probe);
	}

	// Recurrence (#6514 review): the pass past the wall gave each pair its own
	// 100 ms, so 40 slow reads held the host's hook past its 3.5 s limit.
	it("bounds the pass past the wall as a whole, however many pairs it reads", async () => {
		const args = fixture();
		service = installLspService(new LSPService());
		_setServersForFileForTests(() => [
			{
				id: "slow-root",
				name: "slow-root",
				extensions: [".py"],
				role: "language" as const,
				idleEviction: "resident" as const,
				root: async () => {
					await new Promise((resolve) => setTimeout(resolve, 150));
					return args.cwd;
				},
				spawn: async () => undefined,
			},
		]);
		for (let n = 0; n < 40; n += 1)
			markPendingLatePrimaryCoverage(
				path.join(args.cwd, `slow-${n}.py`),
				["slow-root"],
				Date.now() - 2_000,
				undefined,
				args.sessionId,
			);
		passTime(0);
		let hostLimit = false;
		setTimeout(() => {
			hostLimit = true;
		}, 3_500);
		await runToEnd(collectSettledLateAnswers(args));
		expect(hostLimit).toBe(false);
	});

	it("waits for a new send of changed content", async () => {
		const { args, touch, service } = await realAux(
			"code.py",
			"value = 1\n",
			120_000,
		);
		await spendAllowance();
		fs.writeFileSync(args.file, "value = 2\n");
		await touch("value = 2\n");
		expect(await settlePolls(service, args)).toBeGreaterThan(1);
	}, 20_000);

	// #6460 F4: a timed-out write recorded no send time, so the new content's
	// pair inherited the previous send's spent deadline.
	it("waits for a send whose write is still in flight", async () => {
		vi.stubEnv("PI_LENS_LSP_NOTIFY_BUDGET_MS", "200");
		const { args, touch, service } = await realAux(
			"code.py",
			"value = 1\n",
			120_000,
			{ FAKE_LSP_WEDGE_STDIN_AFTER_INIT: "1" },
		);
		await spendAllowance();
		// Larger than any pipe buffer, so the write cannot complete.
		const big = "value = 2\n".concat("# pad\n".repeat(1_500_000));
		fs.writeFileSync(args.file, big);
		await touch(big);
		expect(await settlePolls(service, args)).toBeGreaterThan(1);
	}, 20_000);

	// #6460 V1: a recovery send, then a touch that sent nothing, put the
	// original send's spent deadline back and settle did not wait.
	it("keeps a recovery send's allowance over a touch that sends nothing", async () => {
		const trace = path.join(fixture().cwd, "aux-wire.log");
		const { args, touch, service } = await realAux(
			"code.py",
			"value = 1\n",
			120_000,
			{ FAKE_LSP_TRACE_FILE: trace },
		);
		// As below: the open's watched-files batch voids the debounce.
		await vi.waitFor(() =>
			expect(fs.readFileSync(trace, "utf-8")).toMatch(/^watched .*code\.py/m),
		);
		resetWorkspaceDiagnosticsCacheSession();
		await spendAllowance();
		const recovery = await recoverLateAnswer({
			service,
			filePath: args.file,
			serverId: "opengrep",
			content: "value = 1\n",
			readStamp: performance.now(),
			deadline: Date.now() + 5000,
			signal: undefined,
			hook: "turn_end",
		});
		expect(recovery.recovered).toBe(true);
		const sends = () =>
			fs
				.readFileSync(trace, "utf-8")
				.match(/^recv textDocument\/did(Open|Change) /gm)?.length;
		// The open and the recovery send; the child logs them after the fact.
		await vi.waitFor(() => expect(sends()).toBe(2));
		await touch();
		expect(await settlePolls(service, args)).toBeGreaterThan(1);
		expect(sends()).toBe(2);
	}, 20_000);
});
