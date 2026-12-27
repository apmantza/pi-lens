/**
 * #6471 slice 1: one judge for a late language-server answer. Turn end, the
 * settle drain and the commit gate each composed "is this an answer yet?"
 * themselves and drifted: settle polled a dead or demoted server to its wall,
 * and turn end and settle held a rust finding on a publication backlog that
 * never closes.
 */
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
import { resetBoundedTelemetry } from "../../clients/bounded-telemetry.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import { normalizeLoggedPath } from "../../clients/path-utils.js";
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
	MAX_LATE_AUX_REARMS,
	peekPendingLatePrimaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import type { LSPDiagnostic } from "../../clients/lsp/client.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { setupTestEnvironment } from "./test-utils.js";
import { startFastClock } from "../support/fast-clock.js";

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
				row.filePath === normalizeLoggedPath(file) &&
				String((row.metadata as any)?.source).startsWith("late-"),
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
	// A server may publish less often than it is sent to, so its backlog may never
	// close; the empty answer releases (#6514 F1). Only a server that checks under
	// progress keeps the block (`late-primary-findings.test.ts`, EHS3F).
	"an empty answer inside the publication backlog": {
		entry: (mark) => ({ diags: [], publishedAt: mark + 1 }),
		backlog: true,
		want: [],
	},
	// Turn end consumes the pair and may still get more from the running check,
	// so it waits; the gate consumes nothing and settle reads for the last time.
	// Recurrence (#6489): a part of an answer retired the blockers it lacked.
	"an error under active progress": {
		entry: (mark) => ({
			diags: [diag("NEW")],
			publishedAt: mark + 1,
			progressActive: true,
		}),
		backlog: true,
		want: ["OLD", "NEW"],
	},
	"a warning under active progress": {
		entry: (mark) => ({
			diags: [{ ...diag("WARN"), severity: 2 }],
			publishedAt: mark + 1,
			progressActive: true,
		}),
		want: ["OLD"],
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
	beforeEach(() => {
		onTestFinished(startFastClock());
	});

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
			).toEqual(spec.want);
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
			getLSPService();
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

// Recurrence (#6489 F1): settle told a running check's first warnings, marked the
// pair delivered, and the warnings the same check published next were dropped.
describe("each reader tells what the pair has not told yet (#6471)", () => {
	let stopFastClock: () => void;
	beforeEach(() => {
		stopFastClock = startFastClock();
		onTestFinished(stopFastClock);
	});

	const warn = (code: string) => ({ ...diag(code), severity: 2 as const });
	const [W1, W2, W3, E1] = [warn("W1"), warn("W2"), warn("W3"), diag("E1")];
	interface Step {
		reader: "settle" | "turn end" | "commit gate";
		diags: unknown[];
		/** The check still runs, so more may follow. */
		running?: boolean;
		/** No publication since the last step. */
		silent?: boolean;
		/** What a running check publishes, finished, inside this read's wait. */
		lands?: unknown[];
		told: string[];
		/** Whether this settle polls to its wall (3000 ms) or returns at once. */
		waits?: boolean;
	}
	const partial: Step = {
		reader: "settle",
		diags: [W1],
		running: true,
		told: ["W1"],
	};
	const SEQUENCES: Record<string, Step[]> = {
		"settle tells a part, turn end the rest": [
			partial,
			{ reader: "turn end", diags: [W1, W2], told: ["W2"] },
		],
		"settle tells a part, the next settle the rest": [
			partial,
			{ reader: "settle", diags: [W1, W2], told: ["W2"] },
		],
		"settle tells each part of a check that never ends": [
			partial,
			{ reader: "settle", diags: [W1, W2], running: true, told: ["W2"] },
			{ reader: "turn end", diags: [W2, W1], told: [] },
		],
		"a part a check drops and publishes again is told once": [
			partial,
			{ reader: "settle", diags: [W2], running: true, told: ["W2"] },
			{ reader: "turn end", diags: [W1, W2], told: [] },
		],
		"settle waits for the rest of a running check": [
			partial,
			{
				reader: "settle",
				diags: [W1],
				running: true,
				silent: true,
				lands: [W1, W2],
				told: ["W2"],
			},
		],
		"a republish of the same part is told once": [
			partial,
			{ reader: "turn end", diags: [W1], told: [] },
		],
		"a clean end of the check tells nothing": [
			partial,
			{ reader: "turn end", diags: [], told: [] },
		],
		"turn end waits out a running check settle told a part of": [
			partial,
			{ reader: "turn end", diags: [W1, W2], running: true, told: [] },
			{ reader: "turn end", diags: [W1, W2], silent: true, told: ["W2"] },
		],
		// Recurrence (#6489 F4): any open progress of the server cost every later
		// settle 3 s on a pair whose finished check had told everything.
		"unrelated progress costs a finished, told answer no wait": [
			{ reader: "settle", diags: [W1], told: ["W1"], waits: false },
			{
				reader: "settle",
				diags: [W1],
				running: true,
				silent: true,
				told: [],
				waits: false,
			},
			{ reader: "settle", diags: [W1], silent: true, told: [], waits: false },
			{
				reader: "settle",
				diags: [W1, W2],
				running: true,
				told: ["W2"],
				waits: true,
			},
		],
		"a check that ends with nothing more ends the wait for it": [
			partial,
			{
				reader: "settle",
				diags: [W1],
				running: true,
				silent: true,
				told: [],
				waits: true,
			},
			{ reader: "settle", diags: [W1], silent: true, told: [], waits: false },
			{
				reader: "settle",
				diags: [W1],
				running: true,
				silent: true,
				told: [],
				waits: false,
			},
		],
		"a told warning that becomes an error is told again": [
			{ reader: "settle", diags: [W1], told: ["W1"] },
			{ reader: "settle", diags: [diag("W1")], told: ["W1"] },
		],
		"settle tells what a finished answer lacked": [
			{ reader: "settle", diags: [W1], told: ["W1"] },
			{ reader: "settle", diags: [W1, W2], told: ["W2"] },
		],
		"turn end tells a warning that joins a told blocker": [
			{ reader: "turn end", diags: [E1, W1], told: ["W1"] },
			{ reader: "turn end", diags: [E1, W1, W2], told: ["W2"] },
			{ reader: "turn end", diags: [E1, W1, W2], told: [] },
		],
		// Recurrence (#6489): turn end dropped a pair that told warnings only, so
		// what the check published next had no reader.
		"turn end keeps a pair that told warnings only": [
			partial,
			{ reader: "turn end", diags: [W1, W2], told: ["W2"] },
			{ reader: "turn end", diags: [W1, W2], told: [] },
			{ reader: "turn end", diags: [W1, W2, W3], told: ["W3"] },
			{ reader: "settle", diags: [W1, W2, W3], silent: true, told: [] },
		],
		"the commit gate's peek tells nothing and marks nothing": [
			{ reader: "commit gate", diags: [W1], running: true, told: [] },
			{ reader: "turn end", diags: [W1, W2], told: ["W1", "W2"] },
		],
	};

	it.each(Object.entries(SEQUENCES))(
		"%s",
		async (_name, steps) => {
			// `waits` bounds elapsed time, so these sequences run on the real clock.
			if (steps.some((step) => step.waits !== undefined)) stopFastClock();
			const args = fixture();
			let entry: Record<string, unknown> = {};
			let landing: (() => void) | undefined;
			await installLspServiceDouble({
				readCachedDiagnosticsForServers: async () => {
					const read = entry;
					landing?.();
					landing = undefined;
					return new Map([[SERVER, read]]);
				},
			});
			getLSPService();
			const mark = Date.now() - 2000;
			markPendingLatePrimaryCoverage(
				args.file,
				[SERVER],
				mark,
				undefined,
				args.sessionId,
			);
			let publishedAt = mark;
			const told: string[][] = [];
			const waited: Array<boolean | undefined> = [];
			for (const step of steps) {
				if (!step.silent) publishedAt += 10;
				entry = {
					diags: step.diags,
					publishedAt,
					progressActive: step.running === true,
				};
				const lands = step.lands;
				if (lands)
					landing = () => {
						publishedAt += 10;
						entry = { diags: lands, publishedAt };
					};
				args.runtime.beginTurn();
				args.cacheManager.writeCache(
					"turn-end-findings",
					{ content: "" },
					args.cwd,
				);
				const startedAt = Date.now();
				const result = await READERS[step.reader]!(args);
				waited.push(
					step.waits === undefined
						? undefined
						: Date.now() - startedAt >= LATE_AUX_SETTLE_BOUND_MS - 50,
				);
				const message =
					step.reader === "settle"
						? String(result ?? "")
						: (args.cacheManager.readCache<{ content?: string }>(
								"turn-end-findings",
								args.cwd,
							)?.data?.content ?? "");
				told.push(
					["W1", "W2", "W3"].filter((code) =>
						message.includes(["rustc:", code, "]"].join("")),
					),
				);
			}
			expect(told).toEqual(steps.map((step) => step.told));
			expect(waited).toEqual(steps.map((step) => step.waits));
			expect(await settleGapReasons(args.file)).toEqual([]);
		},
		20_000,
	);

	// Recurrence (#6514 F1): two sends, and the first one's empty answer arrives
	// after the mark. It releases the file's block, but the second send's error
	// still needs the pair; and if none comes, the clean file is no gap.
	it.each(["commit gate", "turn end"])(
		"an early empty answer read by %s leaves the pair for the next one",
		async (reader) => {
			for (const next of [[W1], []]) {
				const args = fixture();
				const mark = Date.now() - 2000;
				let entry = { diags: [] as unknown[], publishedAt: mark + 1 };
				await installLspServiceDouble({
					readCachedDiagnosticsForServers: async () =>
						new Map([[SERVER, entry]]),
				});
				getLSPService();
				markPendingLatePrimaryCoverage(
					args.file,
					[SERVER],
					mark,
					{ unpublished: 2, publishedAtMark: 0, readPublished: () => 1 },
					args.sessionId,
				);
				const contents: string[] = [];
				const end = async () => {
					args.runtime.beginTurn();
					await turnEnd(args);
					contents.push(
						args.cacheManager.readCache<{ content?: string }>(
							"turn-end-findings",
							args.cwd,
						)?.data?.content ?? "",
					);
				};
				await READERS[reader]!(args);
				if (next.length > 0) {
					entry = { diags: next, publishedAt: mark + 2 };
					await end();
					expect(contents.join("")).toContain("rustc:W1]");
				} else {
					await end();
					entry = { diags: [], publishedAt: mark };
					for (let turn = 0; turn <= MAX_LATE_AUX_REARMS; turn += 1)
						await end();
					expect(await settleGapReasons(args.file)).toEqual([]);
				}
			}
		},
		20_000,
	);

	// Recurrence: a check that outlives the re-arm ceiling dropped the findings
	// it had published, with a gap record in their place.
	it("turn end tells a running check's findings when it can keep the pair no longer", async () => {
		const args = fixture();
		const mark = Date.now() - 2000;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						SERVER,
						{ diags: [W1], publishedAt: mark + 1, progressActive: true },
					],
				]),
		});
		getLSPService();
		markPendingLatePrimaryCoverage(
			args.file,
			[SERVER],
			mark,
			undefined,
			args.sessionId,
		);
		const contents: string[] = [];
		for (let turn = 0; turn <= MAX_LATE_AUX_REARMS; turn += 1) {
			args.runtime.beginTurn();
			await turnEnd(args);
			contents.push(
				args.cacheManager.readCache<{ content?: string }>(
					"turn-end-findings",
					args.cwd,
				)?.data?.content ?? "",
			);
		}
		expect(contents.map((text) => text.includes("rustc:W1]"))).toEqual([
			...Array(MAX_LATE_AUX_REARMS).fill(false),
			true,
		]);
		expect(await settleGapReasons(args.file)).toEqual([]);
	}, 20_000);
});

describe("settle judges an unreachable server as turn end does (#6471)", () => {
	it.each([
		["a dead client", undefined, "late-auxiliary-client-gone-at-settle"],
		[
			"a scanner demoted after the mark",
			// After any mark: a time taken when the file loads is already past
			// when a slow shuffled run reaches this case.
			{
				diags: [],
				notifyStallDemoted: true,
				demotedAt: Number.MAX_SAFE_INTEGER,
			},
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
		getLSPService();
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
		getLSPService();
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
		getLSPService();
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
	beforeEach(() => {
		onTestFinished(startFastClock());
	});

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

	it.each([
		["turn end", false],
		["commit gate", false],
		["settle", false],
		["settle", true],
	])(
		"keeps the recorded blocker when no finding carries a line, read by %s (check running: %s)",
		async (reader, progressActive) => {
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
					progressActive,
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
		getLSPService();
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
		getLSPService();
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

	// Recurrence (#6489): a poll that starts just before the wall and ends on it
	// (an early timer, a slow read) was the last read but not judged as one, so
	// a running check's findings left no more than a gap record.
	it("still makes its last read when a poll ends on the wall", async () => {
		const args = fixture();
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const mark = Date.now() - 2000;
		const wall = Date.now() + LATE_AUX_SETTLE_BOUND_MS;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				if (Date.now() >= wall - 250) vi.setSystemTime(wall);
				return new Map([
					[
						SERVER,
						{
							diags: [diag("LAST_POLL")],
							publishedAt: mark + 1,
							progressActive: true,
						},
					],
				]);
			},
		});
		getLSPService();
		markPendingLatePrimaryCoverage(
			args.file,
			[SERVER],
			mark,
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

	// Recurrence (#6489): a slow read of another pair cut the pass at the wall,
	// and a pair whose server had published was recorded as "never published".
	it("records no missing answer for a published pair the wall cut", async () => {
		const args = fixture();
		const slow = path.join(args.cwd, "slow.rs");
		fs.writeFileSync(slow, "fn slow() {}\n");
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const mark = Date.now() - 2000;
		const wall = Date.now() + LATE_AUX_SETTLE_BOUND_MS;
		let polls = 0;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (file: string) => {
				if (file === slow && ++polls === 2) vi.setSystemTime(wall);
				return new Map([
					[
						SERVER,
						{
							diags: file === slow ? [] : [diag("CUT")],
							publishedAt: file === slow ? undefined : mark + 1,
							progressActive: true,
						},
					],
				]);
			},
		});
		getLSPService();
		for (const file of [slow, args.file])
			markPendingLatePrimaryCoverage(
				file,
				[SERVER],
				mark,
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
		expect(await settleGapReasons(args.file)).toEqual([]);
		expect(await settleGapReasons(slow)).toHaveLength(1);
	});

	// Recurrence (nightly run 51301931154): a pass began within the last
	// millisecond, the check before the read then saw the wall, and settle ended
	// without its last read: turn end told W1 and W2 together.
	it("still makes its last read when the wall falls between a pass and its read", async () => {
		const args = fixture();
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const mark = Date.now() - 2000;
		const wall = Date.now() + LATE_AUX_SETTLE_BOUND_MS;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						SERVER,
						{
							diags: [diag("LAST_POLL")],
							publishedAt: mark + 1,
							progressActive: true,
						},
					],
				]),
		});
		getLSPService();
		markPendingLatePrimaryCoverage(
			args.file,
			[SERVER],
			mark,
			undefined,
			args.sessionId,
		);
		// The switch is read once as the pass starts and once before each read.
		let atPassStart = true;
		const run = collectSettledLateAnswers({
			...args,
			isDeliveryEnabled: () => {
				if (Date.now() >= wall - 300 && Date.now() < wall) {
					vi.setSystemTime(atPassStart ? wall - 1 : wall);
					atPassStart = false;
				}
				return true;
			},
		});
		let done = false;
		void run.finally(() => {
			done = true;
		});
		while (!done) {
			await new Promise((resolve) => setImmediate(resolve));
			await vi.advanceTimersToNextTimerAsync();
		}
		expect(await run).toContain("LAST_POLL");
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
		getLSPService();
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
