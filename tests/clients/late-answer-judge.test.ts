/**
 * #6471 slice 1: one judge for a late language-server answer. Turn end, the
 * settle drain and the commit gate each composed "is this an answer yet?"
 * themselves and drifted: settle polled a dead or demoted server to its wall,
 * and turn end and settle held a rust finding on a publication backlog that
 * never closes.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBoundedTelemetry } from "../../clients/bounded-telemetry.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import { convertLspDiagnostics } from "../../clients/dispatch/utils/lsp-diagnostics.js";
import {
	absorbLatePrimaryBlockers,
	collectSettledLateAnswers,
	LATE_AUX_SETTLE_BOUND_MS,
	recordLatePrimaryBlockers,
} from "../../clients/late-answer-drain.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
	resetOncePerSessionPhases,
} from "../../clients/latency-logger.js";
import { getLSPService } from "../../clients/lsp/capabilities.js";
import {
	drainPendingAuxiliaryCoverage,
	hasPendingAuxiliaryCoverage,
	markPendingAuxiliaryCoverage,
	markPendingLatePrimaryCoverage,
	peekPendingLatePrimaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import type { LSPDiagnostic } from "../../clients/lsp/client.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { setupTestEnvironment } from "./test-utils.js";

const SERVER = "rust-analyzer";
const SESSION = "judge-session";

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
	const env = setupTestEnvironment("pi-lens-late-judge");
	const file = path.join(env.tmpDir, "main.rs");
	fs.writeFileSync(file, "fn main() {}\n");
	const past = new Date(Date.now() - 10_000);
	fs.utimesSync(file, past, past);
	const runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: SESSION });
	return {
		file,
		cwd: env.tmpDir,
		sessionId: SESSION,
		signal: undefined,
		isCurrent: () => true,
		runtime,
		cacheManager: new CacheManager(false),
		lensGuardEnabled: false,
	};
}
type Fixture = ReturnType<typeof fixture>;

const diag = (code: string, anchored = true) => ({
	severity: 1 as const,
	code,
	message: code,
	source: "rustc",
	...(anchored && {
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 1 },
		},
	}),
});

async function settleGapReasons(file: string): Promise<string[]> {
	await flushLatencyLog();
	const read = readNdjsonRows(getLatencyLogPath());
	expect(read.skipped).toBe(0);
	return read.rows
		.filter(
			(row) =>
				row.phase === "lsp_scanner_coverage_gap" &&
				row.filePath === file &&
				String((row.metadata as any)?.identity).startsWith("settle:"),
		)
		.map((row) => (row.metadata as any).reason);
}

/** A turn end with one edited file, so it runs past the quiet-turn exit. */
const turnEnd = (args: Fixture) => {
	const edited = path.join(args.cwd, "edited.py");
	fs.writeFileSync(edited, "value = 1\n");
	args.cacheManager.addModifiedRange(
		edited,
		{ start: 1, end: 1 },
		false,
		args.cwd,
		args.sessionId,
	);
	return handleTurnEnd({
		ctxCwd: args.cwd,
		sessionId: args.sessionId,
		getFlag: () => false,
		dbg: () => {},
		runtime: args.runtime,
		cacheManager: args.cacheManager,
		knipClient: {
			ensureAvailable: async () => false,
			analyze: async () => ({
				success: true,
				issues: [],
				unusedExports: [],
				unusedFiles: [],
				unusedDeps: [],
				summary: "skipped",
			}),
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
	} as any);
};

const READERS: Record<string, (args: Fixture) => Promise<unknown>> = {
	"turn end": turnEnd,
	settle: (args) => collectSettledLateAnswers(args),
	"commit gate": (args) =>
		absorbLatePrimaryBlockers(args.runtime, args.cwd, args.sessionId),
};

interface Row {
	entry: (mark: number) => Record<string, unknown> | undefined;
	/** Mark with a publication backlog the server has not published past. */
	backlog?: boolean;
	/** The blockers the file holds after the reader, starting from ["OLD"]. */
	want: string[];
	/** What settle, which only consumes, holds instead. */
	settleWants?: string[];
}

const ROWS: Record<string, Row> = {
	"a newer error": {
		entry: (mark) => ({ diags: [diag("NEW")], publishedAt: mark + 1 }),
		want: ["NEW"],
	},
	"a newer clean answer": {
		entry: (mark) => ({ diags: [], publishedAt: mark + 1 }),
		want: [],
	},
	"a publish still in the quiet window": {
		entry: (mark) => ({
			diags: [diag("NEW")],
			publishedAt: mark + 1,
			publishPending: true,
		}),
		want: ["OLD"],
	},
	"an empty answer under active progress": {
		entry: (mark) => ({
			diags: [],
			publishedAt: mark + 1,
			progressActive: true,
		}),
		want: ["OLD"],
	},
	"nothing newer than the mark": {
		entry: (mark) => ({ diags: [diag("NEW")], publishedAt: mark }),
		want: ["OLD"],
	},
	// Measured with rust-analyzer 1.99: it publishes less often than it is
	// sent to, so the backlog of a primary pair with findings never closes.
	"an error inside the publication backlog": {
		entry: (mark) => ({ diags: [diag("NEW")], publishedAt: mark + 1 }),
		backlog: true,
		want: ["NEW"],
	},
	"an empty answer inside the publication backlog": {
		entry: (mark) => ({ diags: [], publishedAt: mark + 1 }),
		backlog: true,
		want: ["OLD"],
	},
	// Only the gate consumes nothing, so only it (turn end runs it first) acts
	// on a finding while the check that may add to it still runs.
	"an error under active progress": {
		entry: (mark) => ({
			diags: [diag("NEW")],
			publishedAt: mark + 1,
			progressActive: true,
		}),
		backlog: true,
		want: ["NEW"],
		settleWants: ["OLD"],
	},
	"a dead client": { entry: () => undefined, want: ["OLD"] },
	"a demoted client": {
		entry: () => ({
			diags: [],
			notifyStallDemoted: true,
			demotedAt: Date.now(),
		}),
		want: ["OLD"],
	},
};

describe("the three readers judge one cache entry alike (#6471)", () => {
	const cells = Object.entries(ROWS).flatMap(([row, spec]) =>
		Object.keys(READERS).map((reader) => [row, reader, spec] as const),
	);
	it.each(cells)(
		"%s, read by %s",
		async (_row, reader, spec) => {
			const args = fixture();
			const mark = Date.now() - 2000;
			recordLatePrimaryBlockers(
				args.runtime,
				args.file,
				SERVER,
				convertLspDiagnostics([diag("OLD") as never], args.file),
				mark,
				fs.readFileSync(args.file),
				args.sessionId,
			);
			const entry = spec.entry(mark);
			await installLspServiceDouble({
				readCachedDiagnosticsForServers: async () =>
					new Map(entry ? [[SERVER, entry]] : []),
			});
			getLSPService();
			markPendingLatePrimaryCoverage(
				args.file,
				[SERVER],
				mark,
				spec.backlog
					? { unpublished: 1, publishedAtMark: 0, readPublished: () => 0 }
					: undefined,
				args.sessionId,
			);
			await READERS[reader](args);
			expect(
				(
					args.runtime.blockers.getInlineBlockerDiagnostics(args.file) ?? []
				).map((d) => d.rule?.split(":")[1]),
			).toEqual((reader === "settle" && spec.settleWants) || spec.want);
		},
		20_000,
	);
});

// A warning under a running check: delivering it would consume the pair, and the
// errors the check publishes later would have no reader.
describe("turn end keeps the pair while the check may add findings (#6471)", () => {
	it.each([
		["a check is running", { progressActive: true }, 5000],
		["a check may still begin", {}, 100],
	])(
		"%s",
		async (_name, state, age) => {
			const args = fixture();
			const mark = Date.now() - age;
			await installLspServiceDouble({
				readCachedDiagnosticsForServers: async () =>
					new Map([
						[
							"rust",
							{
								diags: [{ ...diag("WARN"), severity: 2 }],
								publishedAt: mark + 1,
								...state,
							},
						],
					]),
			});
			markPendingLatePrimaryCoverage(
				args.file,
				["rust"],
				mark,
				undefined,
				args.sessionId,
			);
			await turnEnd(args);
			expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		},
		20_000,
	);
});

describe("settle judges an unreachable server as turn end does (#6471)", () => {
	it.each([
		["a dead client", undefined, "late-auxiliary-client-gone-at-settle"],
		[
			"a scanner demoted after the mark",
			{ diags: [], notifyStallDemoted: true, demotedAt: Date.now() + 60_000 },
			"late-auxiliary-notify-stall-demoted-at-settle",
		],
		[
			"a mark made after the teardown",
			{ diags: [], notifyStallDemoted: true, demotedAt: 1 },
			"late-auxiliary-client-gone-at-settle",
		],
	])("reads %s once and keeps the pair", async (_name, entry, reason) => {
		const args = fixture();
		const probe = vi.fn(
			async () => new Map(entry ? [["opengrep", entry]] : []),
		);
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: probe,
		});
		markPendingAuxiliaryCoverage(
			args.file,
			["opengrep"],
			Date.now() - 2000,
			undefined,
			undefined,
			undefined,
			undefined,
			args.sessionId,
		);
		await collectSettledLateAnswers(args);
		expect(probe).toHaveBeenCalledTimes(1);
		expect(await settleGapReasons(args.file)).toEqual([reason]);
		expect(
			hasPendingAuxiliaryCoverage(args.file, "opengrep", args.sessionId),
		).toBe(true);
	});

	it("names a dead primary's own reason", async () => {
		const args = fixture();
		const probe = vi.fn(async () => new Map());
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: probe,
		});
		markPendingLatePrimaryCoverage(
			args.file,
			[SERVER],
			Date.now() - 2000,
			undefined,
			args.sessionId,
		);
		await collectSettledLateAnswers(args);
		expect(probe).toHaveBeenCalledTimes(1);
		expect(await settleGapReasons(args.file)).toEqual([
			"late-primary-client-gone-at-settle",
		]);
	});
});

// An unreachable pair leaves the poll list but stays claimed: an early exit
// that forgot it would drop it from the store.
describe("settle releases an unreachable pair on every exit (#6471)", () => {
	it.each(["abort", "delivery disabled"])("keeps it after %s", async (exit) => {
		const args = fixture();
		vi.useFakeTimers();
		const controller = new AbortController();
		let enabled = true;
		await installLspServiceDouble({
			// The auxiliary's client is dead; the primary still owes an answer.
			readCachedDiagnosticsForServers: async (
				_file: string,
				ids: Iterable<string>,
			) => new Map([...ids][0] === SERVER ? [[SERVER, { diags: [] }]] : []),
		});
		markPendingAuxiliaryCoverage(
			args.file,
			["opengrep"],
			Date.now() - 2000,
			undefined,
			undefined,
			undefined,
			undefined,
			args.sessionId,
		);
		markPendingLatePrimaryCoverage(
			args.file,
			[SERVER],
			Date.now(),
			undefined,
			args.sessionId,
		);
		const run = collectSettledLateAnswers({
			...args,
			signal: controller.signal,
			isDeliveryEnabled: () => enabled,
		});
		await vi.advanceTimersByTimeAsync(1);
		if (exit === "abort") controller.abort();
		else enabled = false;
		await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS);
		expect(await run).toBeUndefined();
		// Released like any owed pair: still stored, one re-arm spent.
		expect(
			drainPendingAuxiliaryCoverage().find(
				(pair) => pair.serverId === "opengrep",
			)?.rearmCount,
		).toBe(1);
		if (exit === "abort")
			expect(await settleGapReasons(args.file)).toContain(
				"late-auxiliary-client-gone-at-settle",
			);
	});
});

// Turn end and the absorb write on an answer they can act on. The absorb only
// peeks, so it also records nothing that turn end will record again.
describe("an answer a reader cannot act on writes nothing (#6471)", () => {
	async function absorb(
		args: Fixture,
		entry: Record<string, unknown>,
		reader = "commit gate",
	) {
		const probed = vi.fn(async () => new Map([[SERVER, entry]]));
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: probed,
		});
		// The absorb peeks the owned service; it never creates one.
		getLSPService();
		markPendingLatePrimaryCoverage(
			args.file,
			[SERVER],
			Date.now() - 2000,
			undefined,
			args.sessionId,
		);
		await READERS[reader]!(args);
		expect(probed).toHaveBeenCalled();
	}

	it.each(["turn end", "commit gate"])(
		"keeps the recorded blocker when no finding carries a line, read by %s",
		async (reader) => {
			const args = fixture();
			recordLatePrimaryBlockers(
				args.runtime,
				args.file,
				SERVER,
				convertLspDiagnostics([diag("OLD")] as LSPDiagnostic[], args.file),
				Date.now() - 2000,
				fs.readFileSync(args.file),
				args.sessionId,
			);
			await absorb(
				args,
				{
					diags: [{ message: "whole file", severity: 1 as const }],
					publishedAt: Date.now(),
				},
				reader,
			);
			expect(
				args.runtime.blockers.getInlineBlockerDiagnostics(args.file),
			).toHaveLength(1);
		},
	);

	it("writes no dropped-finding record for a deleted file", async () => {
		const args = fixture();
		fs.rmSync(args.file);
		await absorb(args, { diags: [diag("GONE")], publishedAt: Date.now() });
		await flushLatencyLog();
		expect(
			readNdjsonRows(getLatencyLogPath()).rows.filter(
				(row) => row.phase === "finding_dead_path_drop",
			),
		).toEqual([]);
	});
});

describe("settle sends no recovery at its wall (#6460 carry)", () => {
	it("leaves a recovery first owed at the wall unsent", async () => {
		const args = fixture();
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const wall = Date.now() + LATE_AUX_SETTLE_BOUND_MS;
		const recover = vi.fn(async () => true);
		await installLspServiceDouble({
			recoverUnattributedAnswer: recover,
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[SERVER, { diags: [], answerRecoveryOwed: Date.now() >= wall }],
				]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			[SERVER],
			Date.now() - 2000,
			undefined,
			args.sessionId,
		);
		let done = false;
		const run = collectSettledLateAnswers(args).finally(() => {
			done = true;
		});
		while (!done) {
			await new Promise((resolve) => setImmediate(resolve));
			await vi.advanceTimersToNextTimerAsync();
		}
		await run;
		expect(recover).not.toHaveBeenCalled();
	});
});

describe("settle reads once more at its wall (#6460 carry)", () => {
	it("delivers an answer that lands inside the last poll", async () => {
		const args = fixture();
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const landsAt = Date.now() + LATE_AUX_SETTLE_BOUND_MS - 100;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						SERVER,
						Date.now() >= landsAt
							? { diags: [diag("LAST_POLL")], publishedAt: landsAt }
							: { diags: [] },
					],
				]),
		});
		markPendingLatePrimaryCoverage(
			args.file,
			[SERVER],
			Date.now() - 2000,
			undefined,
			args.sessionId,
		);
		let done = false;
		const run = collectSettledLateAnswers(args).finally(() => {
			done = true;
		});
		while (!done) {
			await new Promise((resolve) => setImmediate(resolve));
			await vi.advanceTimersToNextTimerAsync();
		}
		expect(await run).toContain("LAST_POLL");
		expect(await settleGapReasons(args.file)).toEqual([]);
	});

	it("gives the read at the wall time to answer", async () => {
		const args = fixture();
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const landsAt = Date.now() + LATE_AUX_SETTLE_BOUND_MS - 100;
		await installLspServiceDouble({
			// A real cached read awaits root resolution before it answers.
			readCachedDiagnosticsForServers: async () => {
				const landed = Date.now() >= landsAt;
				if (landed) await new Promise((resolve) => setTimeout(resolve, 30));
				return new Map([
					[
						SERVER,
						landed
							? { diags: [diag("LAST_POLL")], publishedAt: landsAt }
							: { diags: [] },
					],
				]);
			},
		});
		markPendingLatePrimaryCoverage(
			args.file,
			[SERVER],
			Date.now() - 2000,
			undefined,
			args.sessionId,
		);
		let done = false;
		const run = collectSettledLateAnswers(args).finally(() => {
			done = true;
		});
		while (!done) {
			await new Promise((resolve) => setImmediate(resolve));
			await vi.advanceTimersToNextTimerAsync();
		}
		expect(await run).toContain("LAST_POLL");
		expect(await settleGapReasons(args.file)).toEqual([]);
	});
});
