/**
 * The extension runtime's door onto the ONE process-table seam (#2443).
 *
 * `scripts/lib/process-scan.mjs` owns what a process listing IS: the field →
 * platform-column table, the Windows CIM/WQL and POSIX `ps` command
 * composition, the WQL escaping, and the row parser. This module owns how
 * clients/ RUNS one, which is genuinely different from how a script runs one
 * and stays different on purpose:
 *
 * - the child and its stdout pipe are `unref`'d (#1155) so a one-shot
 *   `pi --print` can settle without waiting on a CIM query;
 * - a child that blows its timeout is terminated through the caller's own
 *   tree-kill-and-verify machinery (#1864 F3), injected as `onTimeout` — a
 *   sweep that leaks its own scanner is the defect the sweep exists to fix;
 * - the outcome carries a `SpawnCollectStatus`, so "the table is empty" and
 *   "the query never ran" stay distinguishable and the caller can record the
 *   degradation (#1857).
 *
 * WHY THE SEAM IS IMPORTED FROM scripts/ RATHER THAN LIVING HERE: the .mjs
 * header argues it in full. Short version — `scripts/prune-agent-worktrees.mjs`
 * is a SessionStart/SubagentStop hook that runs inside freshly created agent
 * worktrees, where `clients/*.js` (gitignored build output) does not exist
 * yet, so the shared half has to be the side that needs no build. This file
 * is the single crossing point; nothing else in clients/ imports scripts/.
 */

import type { ChildProcess } from "node:child_process";
import {
	type SpawnCollectStatus,
	type SpawnTimeoutKill,
	spawnCollectStdoutResult,
} from "./child-unref.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import { createGenerationSource } from "./generation-guard.js";
import { logLatency } from "./latency-logger.js";
import { basenameForShape } from "./path-utils.js";
import { getProcessSingleton } from "./process-singletons.js";
import {
	buildEnvironmentQuery,
	buildProcessQuery,
	parseEnvironmentVariable,
	parseProcessTableWithCompleteness,
	type ProcessField,
	type ProcessFilter,
	type ProcRow,
	readLinuxPidNamespace,
	readLinuxEnvironmentVariable,
	readLinuxGroupMembers,
	readLinuxProcessStart,
} from "../scripts/lib/process-scan.mjs";
/**
 * Re-exported, not redefined. `windowsExe` resolves an absolute System32
 * interpreter path for a spawn this process is about to make (a bare
 * `powershell.exe`/`taskkill.exe` is resolvable through a PATH a caller can
 * shadow, and these spawns decide what gets killed) — one definition of that
 * rule is the whole point of the seam.
 */
export {
	type LinuxAuxvConstants,
	type ProcessField,
	parseLinuxAuxv,
	parseLinuxStatUsage,
	windowsExe,
} from "../scripts/lib/process-scan.mjs";

export interface ProcessTableRequest {
	/** Columns to project. `pid` is always included. */
	fields: readonly ProcessField[];
	/** Optional platform-side narrowing; see `serverSideFiltered` below. */
	filter?: ProcessFilter;
	/** Windows only: exclude the querying powershell.exe itself. */
	excludeSelfPid?: boolean;
}

export type ProcessSnapshotPurpose =
	| "discovery"
	| "usage"
	| "identity"
	| "signal"
	| "child";

export interface ProcessTableOptions {
	/** Hard wall-clock bound on this caller's wait. The shared scanner uses
	 * the largest waiting caller's budget, never the first caller's, and a
	 * caller joins a running flight only when its own deadline fits within
	 * the flight's. */
	timeoutMs: number;
	onTimeout?: (child: ChildProcess) => Promise<SpawnTimeoutKill>;
	purpose?: ProcessSnapshotPurpose;
	/** Epoch-ms lower bound: observation must have begun at or after this. */
	observedAfter?: number;
	/** Optional caller abort; leaves the shared acquisition running. */
	signal?: AbortSignal;
}

export interface ProcessTableResult {
	rows: ProcRow[];
	/** `ok` only when the child ran, exited zero, and the whole table parsed
	 *  and fit the bound. Anything else means absence is not evidence. */
	status: SpawnCollectStatus;
	exitCode?: number | null;
	timeoutKill?: SpawnTimeoutKill;
	/** Whether the platform applied `filter` itself. False means the caller
	 *  holds the WHOLE table and must narrow it in JS. */
	serverSideFiltered: boolean;
	complete: boolean;
	truncated: boolean;
	begunAt: number;
	settledAt: number;
	generation: number;
}

const SNAPSHOT_REUSE_MS = 250;
const MAX_SNAPSHOT_ROWS = 4096;
const MAX_SNAPSHOT_WAITERS = 4096;
const DEFAULT_SCANNER_TIMEOUT_MS = 5_000;
const SNAPSHOT_FAMILY = "process-snapshot.scheduler";
const SNAPSHOT_VERSION = 1;
const snapshotGeneration = createGenerationSource(
	"process-snapshot-scheduler",
	() => schedulerState(),
);
const WINDOWS_FULL_FIELDS: readonly ProcessField[] = [
	"pid",
	"ppid",
	"ageMs",
	"rssBytes",
	"cpuKernel100ns",
	"cpuUser100ns",
	"startedAt",
	"command",
];

interface SnapshotRecord {
	generation: number;
	rows: ProcRow[];
	fields: readonly ProcessField[];
	excludeSelfPid: boolean;
	filter?: ProcessFilter | undefined;
	status: SpawnCollectStatus;
	exitCode?: number | null | undefined;
	timeoutKill?: SpawnTimeoutKill | undefined;
	serverSideFiltered: boolean;
	complete: boolean;
	truncated: boolean;
	begunAt: number;
	settledAt: number;
}

interface Waiter {
	fields: readonly ProcessField[];
	excludeSelfPid: boolean;
	filter?: ProcessFilter | undefined;
	purpose: ProcessSnapshotPurpose;
	timeoutMs: number;
	deadline?: number | undefined;
	onTimeout?: ProcessTableOptions["onTimeout"];
	observedAfter: number;
	resolve: (result: ProcessTableResult) => void;
	done: boolean;
	timer?: NodeJS.Timeout | undefined;
	detach?: (() => void) | undefined;
}

interface SnapshotFlight {
	generation: number;
	begunAt: number;
	fields: readonly ProcessField[];
	excludeSelfPid: boolean;
	filter?: ProcessFilter | undefined;
	waiters: Waiter[];
	timeoutMs: number;
	deadline: number;
	onTimeout?: ProcessTableOptions["onTimeout"];
}

interface SnapshotSchedulerState {
	generation: number;
	snapshot: SnapshotRecord | null;
	flight: SnapshotFlight | null;
	pending: Waiter[];
	microtaskQueued: boolean;
	ownStart: Promise<string | undefined> | null;
	ownStartValue?: string | undefined;
	/** #5703: a spawn already waited for the start in vain. */
	ownStartWaitSpent?: boolean;
}

function schedulerState(): SnapshotSchedulerState {
	return getProcessSingleton<SnapshotSchedulerState>(
		SNAPSHOT_FAMILY,
		SNAPSHOT_VERSION,
		() => ({
			generation: 0,
			snapshot: null,
			flight: null,
			pending: [],
			microtaskQueued: false,
			ownStart: null,
			ownStartValue: undefined,
		}),
	);
}

/** TEST-ONLY: clear the shared snapshot, flight, pending batch and own-start memo. */
export function __resetProcessSnapshotForTests(): void {
	const state = schedulerState();
	snapshotGeneration.bump();
	state.snapshot = null;
	state.flight = null;
	state.pending = [];
	state.microtaskQueued = false;
	state.ownStart = null;
	state.ownStartValue = undefined;
	state.ownStartWaitSpent = false;
}

/**
 * #5703: one wait for this process's start per process. After a wait ends
 * without it, later spawns do not wait; they tag once a read has landed.
 */
export function ownStartWaitSpent(): boolean {
	return schedulerState().ownStartWaitSpent === true;
}
export function spendOwnStartWait(): void {
	schedulerState().ownStartWaitSpent = true;
}

function unavailableResult(
	generation: number,
	status: SpawnCollectStatus = "unavailable",
	begunAt = Date.now(),
): ProcessTableResult {
	return {
		rows: [],
		status,
		serverSideFiltered: false,
		complete: false,
		truncated: false,
		begunAt,
		settledAt: Date.now(),
		generation,
	};
}

function fieldsCover(
	acquired: readonly ProcessField[],
	requested: readonly ProcessField[],
): boolean {
	const have = new Set(acquired);
	return requested.every((field) => field === "pid" || have.has(field));
}

function sameFilter(
	a: ProcessFilter | undefined,
	b: ProcessFilter | undefined,
): boolean {
	if (a === undefined || b === undefined) return a === b;
	return (
		a.column === b.column &&
		a.op === b.op &&
		a.values.length === b.values.length &&
		a.values.every((value, index) => String(value) === String(b.values[index]))
	);
}

function covers(
	acquiredFields: readonly ProcessField[],
	acquiredFilter: ProcessFilter | undefined,
	requestFields: readonly ProcessField[],
	requestFilter: ProcessFilter | undefined,
): boolean {
	if (!fieldsCover(acquiredFields, requestFields)) return false;
	if (acquiredFilter === undefined) return true;
	return sameFilter(acquiredFilter, requestFilter);
}

function processImageName(command: string): string {
	const trimmed = command.trimStart();
	let token: string;
	if (trimmed.startsWith('"')) {
		const end = trimmed.indexOf('"', 1);
		token = end >= 0 ? trimmed.slice(1, end) : trimmed.slice(1);
	} else {
		token = trimmed.split(/\s+/, 1)[0] ?? "";
	}
	const name = basenameForShape(token).toLowerCase();
	return process.platform !== "win32" || name.includes(".")
		? name
		: `${name}.exe`;
}

function filterRows(
	rows: readonly ProcRow[],
	filter: ProcessFilter | undefined,
): ProcRow[] {
	if (filter === undefined) return [...rows];
	if (filter.column === "ProcessId") {
		const pids = new Set(filter.values.map((value) => Number(value)));
		return rows.filter((row) => pids.has(row.pid));
	}
	if (filter.column === "Name") {
		const wanted = filter.values.map((value) => String(value).toLowerCase());
		return rows.filter((row) => {
			const name = processImageName(row.command);
			return filter.op === "like"
				? wanted.some((value) => name.includes(value))
				: wanted.includes(name);
		});
	}
	const needles = filter.values.map((value) => String(value).toLowerCase());
	return rows.filter((row) => {
		const command = row.command.toLowerCase();
		return filter.op === "like"
			? needles.some((value) => command.includes(value))
			: needles.includes(command);
	});
}

function projectRow(row: ProcRow, fields: readonly ProcessField[]): ProcRow {
	const out: ProcRow = { pid: row.pid, ppid: row.ppid, command: row.command };
	for (const field of fields) {
		if (field === "pid" || field === "ppid" || field === "command") continue;
		if (field === "ageMs" && row.ageMs !== undefined) out.ageMs = row.ageMs;
		else if (field === "rssBytes" && row.rssBytes !== undefined)
			out.rssBytes = row.rssBytes;
		else if (field === "cpuTimeMs" && row.cpuTimeMs !== undefined)
			out.cpuTimeMs = row.cpuTimeMs;
		else if (field === "cpuKernel100ns" && row.cpuKernel100ns !== undefined)
			out.cpuKernel100ns = row.cpuKernel100ns;
		else if (field === "cpuUser100ns" && row.cpuUser100ns !== undefined)
			out.cpuUser100ns = row.cpuUser100ns;
		else if (field === "startedAt" && row.startedAt !== undefined)
			out.startedAt = row.startedAt;
		else if (field === "pgid" && row.pgid !== undefined) out.pgid = row.pgid;
	}
	return out;
}

function projectResult(
	snapshot: SnapshotRecord,
	waiter: Waiter,
): ProcessTableResult {
	const applyLocalFilter =
		process.platform === "win32" ||
		snapshot.filter === undefined ||
		snapshot.serverSideFiltered;
	const selected = applyLocalFilter
		? filterRows(snapshot.rows, waiter.filter)
		: [...snapshot.rows];
	return {
		rows: selected.map((row) => projectRow(row, waiter.fields)),
		status: snapshot.status,
		exitCode: snapshot.exitCode,
		timeoutKill: snapshot.timeoutKill,
		serverSideFiltered:
			snapshot.filter !== undefined &&
			sameFilter(snapshot.filter, waiter.filter) &&
			snapshot.serverSideFiltered,
		complete: snapshot.complete,
		truncated: snapshot.truncated,
		begunAt: snapshot.begunAt,
		settledAt: snapshot.settledAt,
		generation: snapshot.generation,
	};
}

function settleWaiter(waiter: Waiter, result: ProcessTableResult): void {
	if (waiter.done) return;
	waiter.done = true;
	if (waiter.timer) clearTimeout(waiter.timer);
	waiter.detach?.();
	waiter.resolve(result);
}

function recordCap(subject: string, reason: string): void {
	incrementDegradationCount({
		kind: "process-snapshot-cap-reached",
		subject,
		reason,
	});
}

function totalWaiters(state: SnapshotSchedulerState): number {
	return state.pending.length + (state.flight?.waiters.length ?? 0);
}

function attachWaiterToFlight(flight: SnapshotFlight, waiter: Waiter): void {
	flight.waiters.push(waiter);
}

function acquireSnapshot(
	request: ProcessTableRequest,
	options: ProcessTableOptions,
	purpose: ProcessSnapshotPurpose,
): Promise<ProcessTableResult> {
	const state = schedulerState();
	const now = Date.now();
	const observedAfter =
		options.observedAfter ??
		(purpose === "discovery" || purpose === "usage" ? 0 : now);
	const fields = request.fields.includes("pid")
		? [...request.fields]
		: (["pid", ...request.fields] as ProcessField[]);
	const filter = request.filter;
	const ttlOnly = purpose === "discovery" || purpose === "usage";
	if (options.signal?.aborted)
		return Promise.resolve(unavailableResult(snapshotGeneration.current()));
	if (
		process.platform === "win32" &&
		!fieldsCover(WINDOWS_FULL_FIELDS, fields)
	) {
		recordCap(
			"fields",
			"Windows process snapshot does not cover the requested fields",
		);
		return Promise.resolve(unavailableResult(snapshotGeneration.current()));
	}

	if (ttlOnly && state.snapshot) {
		const snapshot = state.snapshot;
		const reuseWindowMs = now - snapshot.begunAt;
		if (
			snapshot.complete &&
			snapshot.status === "ok" &&
			reuseWindowMs >= 0 &&
			reuseWindowMs <= SNAPSHOT_REUSE_MS &&
			snapshot.begunAt >= observedAfter &&
			snapshot.excludeSelfPid === (request.excludeSelfPid === true) &&
			covers(snapshot.fields, snapshot.filter, fields, filter)
		) {
			const waiter: Waiter = {
				fields,
				excludeSelfPid: request.excludeSelfPid === true,
				filter,
				purpose,
				timeoutMs: options.timeoutMs,
				onTimeout: options.onTimeout,
				observedAfter,
				resolve: () => {},
				done: false,
			};
			return Promise.resolve(projectResult(snapshot, waiter));
		}
		if (reuseWindowMs > SNAPSHOT_REUSE_MS || reuseWindowMs < 0)
			state.snapshot = null;
	}

	return new Promise<ProcessTableResult>((resolve) => {
		const waiter: Waiter = {
			fields,
			excludeSelfPid: request.excludeSelfPid === true,
			filter,
			purpose,
			timeoutMs: options.timeoutMs,
			onTimeout: options.onTimeout,
			observedAfter,
			resolve,
			done: false,
		};
		const flight = state.flight;
		const waiterHasBudget =
			Number.isFinite(waiter.timeoutMs) && waiter.timeoutMs > 0;
		// The join rule compares ABSOLUTE deadlines, never configured
		// durations: a caller whose deadline outlives the flight's would be
		// cut short by the flight's earlier teardown, so it queues for the
		// next acquisition and keeps its own admission timer (#6405 F10).
		const waiterDeadline = now + waiter.timeoutMs;
		const compatible =
			flight !== null &&
			flight.begunAt >= waiter.observedAfter &&
			waiter.excludeSelfPid === flight.excludeSelfPid &&
			covers(flight.fields, flight.filter, fields, filter) &&
			(!waiterHasBudget || waiterDeadline <= flight.deadline);
		if (totalWaiters(state) >= MAX_SNAPSHOT_WAITERS) {
			recordCap(
				"waiters",
				`process snapshot waiter bound (${MAX_SNAPSHOT_WAITERS}) reached; request unavailable`,
			);
			settleWaiter(waiter, unavailableResult(snapshotGeneration.current()));
			return;
		}
		const signal = options.signal;
		const abort = () =>
			settleWaiter(waiter, unavailableResult(snapshotGeneration.current()));
		waiter.detach = () => {
			const pendingIndex = state.pending.indexOf(waiter);
			if (pendingIndex >= 0) state.pending.splice(pendingIndex, 1);
			const flightWaiters = state.flight?.waiters;
			const flightIndex = flightWaiters?.indexOf(waiter) ?? -1;
			if (flightIndex >= 0) flightWaiters?.splice(flightIndex, 1);
			signal?.removeEventListener("abort", abort);
			if (pendingIndex >= 0 && state.pending.length === 0) {
				logLatency({
					type: "phase",
					phase: "process_snapshot_query",
					filePath: "",
					durationMs: Date.now() - now,
					metadata: {
						generation: snapshotGeneration.current(),
						platform: process.platform,
						outcome: signal?.aborted ? "aborted" : "timeout",
						queried: false,
						waiters: 0,
					},
				});
			}
		};
		signal?.addEventListener("abort", abort, { once: true });
		if (waiterHasBudget) {
			waiter.deadline = waiterDeadline;
			waiter.timer = setTimeout(() => {
				const active = state.flight;
				// The scanner deadline owns teardown for its longest caller: a
				// timeout is one kill, verify and report transition. A shorter
				// caller leaves at its own deadline without releasing the slot.
				if (
					active?.waiters.includes(waiter) &&
					active.deadline <= (waiter.deadline ?? now)
				)
					return;
				settleWaiter(
					waiter,
					unavailableResult(snapshotGeneration.current(), "timeout", now),
				);
			}, waiter.timeoutMs);
			waiter.timer.unref?.();
		}
		if (compatible && flight) {
			attachWaiterToFlight(flight, waiter);
			return;
		}
		state.pending.push(waiter);
		if (!state.microtaskQueued && state.flight === null) {
			state.microtaskQueued = true;
			queueMicrotask(() => {
				state.microtaskQueued = false;
				flushPending(state);
			});
		}
	});
}

function flushPending(state: SnapshotSchedulerState): void {
	if (state.flight || state.pending.length === 0) return;
	const first = state.pending[0];
	if (!first) return;
	const windows = process.platform === "win32";
	const shapeFields: readonly ProcessField[] = windows
		? WINDOWS_FULL_FIELDS
		: first.fields;
	const shapeFilter = windows ? undefined : first.filter;
	const shapeExcludeSelfPid = first.excludeSelfPid;
	const batch: Waiter[] = [];
	const remaining: Waiter[] = [];
	for (const waiter of state.pending) {
		if (waiter.done) continue;
		if (
			waiter.excludeSelfPid === shapeExcludeSelfPid &&
			covers(shapeFields, shapeFilter, waiter.fields, waiter.filter)
		)
			batch.push(waiter);
		else remaining.push(waiter);
	}
	state.pending = remaining;
	if (batch.length === 0) {
		if (remaining.length > 0) queueMicrotask(() => flushPending(state));
		return;
	}
	const generation = snapshotGeneration.bump();
	const flightHandle = snapshotGeneration.capture();
	const begunAt = Date.now();
	const waiterTimeouts = batch.map((waiter) =>
		Number.isFinite(waiter.timeoutMs) && waiter.timeoutMs > 0
			? waiter.timeoutMs
			: 0,
	);
	const timeoutMs =
		Math.max(0, ...waiterTimeouts) > 0
			? Math.max(...waiterTimeouts)
			: DEFAULT_SCANNER_TIMEOUT_MS;
	const deadlines = batch
		.map((waiter) => waiter.deadline)
		.filter((deadline): deadline is number => deadline !== undefined);
	const deadline =
		deadlines.length > 0
			? Math.max(...deadlines)
			: begunAt + DEFAULT_SCANNER_TIMEOUT_MS;
	const scanTimeoutMs = Math.max(1, deadline - begunAt);
	const timeoutOwner =
		batch.find((w) => w.timeoutMs === timeoutMs && w.onTimeout) ??
		batch.find((w) => w.onTimeout);
	const flight: SnapshotFlight = {
		generation,
		begunAt,
		fields: shapeFields,
		excludeSelfPid: shapeExcludeSelfPid,
		filter: shapeFilter,
		waiters: [],
		timeoutMs,
		deadline: begunAt + scanTimeoutMs,
		onTimeout: timeoutOwner?.onTimeout,
	};
	state.flight = flight;
	for (const waiter of batch) attachWaiterToFlight(flight, waiter);

	void runAcquisition(
		shapeFields,
		shapeFilter,
		scanTimeoutMs,
		flight.onTimeout,
		shapeExcludeSelfPid,
	).then((raw) => {
		const finishedAt = Date.now();
		const snapshot: SnapshotRecord = {
			generation,
			rows: raw.rows,
			fields: shapeFields,
			excludeSelfPid: shapeExcludeSelfPid,
			filter: shapeFilter,
			status: raw.status,
			exitCode: raw.exitCode,
			timeoutKill: raw.timeoutKill,
			serverSideFiltered: windows ? false : raw.serverSideFiltered,
			complete: raw.complete,
			truncated: raw.truncated,
			begunAt,
			settledAt: finishedAt,
		};
		if (flightHandle.isCurrent() && raw.status === "ok" && raw.complete) {
			state.snapshot = snapshot;
		}
		const purposes: Record<string, number> = {};
		for (const waiter of flight.waiters) {
			purposes[waiter.purpose] = (purposes[waiter.purpose] ?? 0) + 1;
		}
		logLatency({
			type: "phase",
			phase: "process_snapshot_query",
			filePath: "",
			durationMs: finishedAt - begunAt,
			metadata: {
				generation,
				platform: process.platform,
				purposes,
				rows: raw.rows.length,
				status: raw.status,
				complete: raw.complete,
				truncated: raw.truncated,
				queryStartedAt: begunAt,
				querySettledAt: finishedAt,
				waiters: flight.waiters.length,
				outcome: raw.complete ? "ok" : raw.status,
				queried: true,
				teardown: raw.timeoutKill ?? null,
			},
		});
		for (const waiter of flight.waiters.slice()) {
			if (waiter.done) continue;
			settleWaiter(waiter, projectResult(snapshot, waiter));
		}
		if (state.flight === flight) state.flight = null;
		if (state.pending.length > 0) queueMicrotask(() => flushPending(state));
	});
}

interface RawAcquisition {
	rows: ProcRow[];
	status: SpawnCollectStatus;
	exitCode?: number | null;
	timeoutKill?: SpawnTimeoutKill;
	serverSideFiltered: boolean;
	truncated: boolean;
	complete: boolean;
}

async function runAcquisition(
	fields: readonly ProcessField[],
	filter: ProcessFilter | undefined,
	timeoutMs: number,
	onTimeout: ProcessTableOptions["onTimeout"],
	excludeSelfPid: boolean,
): Promise<RawAcquisition> {
	let query: ReturnType<typeof buildProcessQuery>;
	try {
		query = buildProcessQuery(fields, {
			...(filter ? { filter } : {}),
			...(process.platform === "win32" &&
			(excludeSelfPid || filter !== undefined)
				? { excludeSelfPid: true }
				: {}),
		});
	} catch {
		return {
			rows: [],
			status: "spawn-error",
			serverSideFiltered: false,
			truncated: false,
			complete: false,
		};
	}
	const result = await spawnCollectStdoutResult(
		query.command,
		query.args,
		{
			shell: false,
			windowsHide: true,
			stdio: ["ignore", "pipe", "ignore"],
			env: query.env,
		},
		{ timeoutMs, ...(onTimeout ? { onTimeout } : {}) },
	);
	const parsed = parseProcessTableWithCompleteness(
		result.stdout,
		query.tabSeparated,
		query.fields,
	);
	if (parsed.duplicates > 0) {
		recordDegradationOnce({
			kind: "process-snapshot-duplicate-pid",
			subject: "table",
			reason: `process table carried ${parsed.duplicates} duplicate pid(s); acquisition unavailable`,
		});
	}
	let status: SpawnCollectStatus = result.status;
	let rows = parsed.rows;
	let complete =
		result.status === "ok" &&
		!result.truncated &&
		parsed.malformed === 0 &&
		parsed.duplicates === 0;
	if (rows.length > MAX_SNAPSHOT_ROWS) {
		recordCap(
			"rows",
			`process snapshot row bound (${MAX_SNAPSHOT_ROWS}) exceeded; acquisition unavailable`,
		);
		rows = [];
		status = "unavailable";
		complete = false;
	} else if (result.status === "ok" && !complete) {
		status = "unavailable";
	}
	return {
		rows,
		status,
		exitCode: result.exitCode,
		timeoutKill: result.timeoutKill,
		serverSideFiltered: query.serverSideFiltered,
		truncated: result.truncated,
		complete,
	};
}

/**
 * Query the process table through the shared acquisition owner.
 * Discovery and usage callers reuse a compatible complete observation for up
 * to 250 ms; every other caller asks for a fresh observation.
 */
export function queryProcessTable(
	request: ProcessTableRequest,
	options: ProcessTableOptions,
): Promise<ProcessTableResult> {
	return acquireSnapshot(request, options, options.purpose ?? "discovery");
}

/**
 * Who a process is: its command line and its OS start time (#3538). A pid
 * alone names whichever process holds it now; (pid, start) names one process
 * for its whole life. `start` is undefined when the platform did not report
 * it, and an unknown start never matches a recorded one.
 *
 * The start is an opaque, per-platform string, compared only for equality
 * against a value read the same way: Linux clock ticks since boot
 * (`/proc/<pid>/stat`) qualified by the boot id, macOS `lstart` in the C
 * locale and UTC, Windows
 * `CreationDate` in UTC (ISO-8601, so it also orders).
 */
export interface ProcessIdentity {
	command: string;
	start?: string | undefined;
}

/** `pids` without duplicates and without anything that is not a pid. */
function validPids(pids: readonly number[]): number[] {
	return [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
}

/**
 * The identity of each live pid in `pids`, in one query. Pids that are gone
 * are absent. A non-ok or incomplete table is never a clean absence.
 */
export async function queryProcessIdentities(
	pids: readonly number[],
	options: ProcessTableOptions,
): Promise<{
	identities: Map<number, ProcessIdentity>;
	status: SpawnCollectStatus;
	complete: boolean;
}> {
	const valid = validPids(pids);
	const identities = new Map<number, ProcessIdentity>();
	if (valid.length === 0) return { identities, status: "ok", complete: true };
	const linux = process.platform === "linux";
	const result = await acquireSnapshot(
		{
			fields: linux ? ["pid", "command"] : ["pid", "startedAt", "command"],
			filter: { column: "ProcessId", op: "eq", values: valid },
		},
		{
			...options,
			purpose: options.purpose ?? "identity",
			observedAfter: options.observedAfter ?? Date.now(),
		},
		options.purpose ?? "identity",
	);
	for (const row of result.rows) {
		const start = linux ? readLinuxProcessStart(row.pid) : row.startedAt;
		identities.set(row.pid, {
			command: row.command,
			start: start ? start : undefined,
		});
	}
	return { identities, status: result.status, complete: result.complete };
}

/**
 * The environment variable an LSP child carries naming the pi-lens process
 * that spawned it: `<pid>:<start>` (#3539). An orphan keeps it after its
 * owner dies, and on POSIX, where the orphan is reparented and its ppid says
 * nothing about the owner, it is the only record of who owned it.
 */
export const OWNER_TAG_ENV = "PI_LENS_OWNER";

export interface OwnerTag {
	pid: number;
	start: string;
}

export function formatOwnerTag(tag: OwnerTag): string {
	return `${tag.pid}:${tag.start}`;
}

/**
 * Undefined for anything that is not `<positive pid>:<start>`, where the
 * start has a shape this module writes: Linux clock ticks with the boot id
 * (`<ticks>@<boot_id>`), or an ISO-8601 UTC instant (macOS). Anything longer (say, a later `pid:start:namespace` form)
 * is no tag at all rather than a tag whose start never matches, which would
 * read as a dead owner.
 */
export function parseOwnerTag(value: string | undefined): OwnerTag | undefined {
	const match =
		/^(\d+):(\d+@[0-9a-f-]{36}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)$/.exec(
			value ?? "",
		);
	if (!match) return undefined;
	const [, pidText = "", start = ""] = match;
	const pid = Number(pidText);
	return pid > 0 ? { pid, start } : undefined;
}

/**
 * The value of `OWNER_TAG_ENV` for a child this process spawns, or undefined
 * when there is none to give. Windows gets none: its backstop reads the
 * ppid, and reading this process's start there would put a CIM query on the
 * LSP spawn path.
 */
export async function ownerTagForChildren(
	options: ProcessTableOptions,
): Promise<string | undefined> {
	if (process.platform === "win32") return undefined;
	const start = await ownProcessStart(options);
	return start === undefined
		? undefined
		: formatOwnerTag({ pid: process.pid, start });
}

/**
 * The owner tag each pid carries. POSIX only: Linux reads
 * `/proc/<pid>/environ`, macOS asks `ps -E`. Windows has no way to read
 * another process's environment without native code, so it returns none and
 * its backstop judges ownership from the ppid instead.
 *
 * Linux returns no tag for a process in another pid namespace (a container,
 * a rootless podman or Flatpak sandbox): the pid inside its tag names a
 * process in THAT namespace, and read from this one it names some other
 * process or none, which would judge a live owner dead (#3539 review F1).
 */
export async function readOwnerTags(
	pids: readonly number[],
	options: ProcessTableOptions,
): Promise<{
	tags: Map<number, OwnerTag>;
	status: SpawnCollectStatus;
	/** Linux: the pids whose environment could not be read (#5985 B2). */
	unreadable?: readonly number[];
}> {
	const tags = new Map<number, OwnerTag>();
	const valid = validPids(pids);
	if (valid.length === 0 || process.platform === "win32")
		return { tags, status: "ok" };
	if (process.platform === "linux")
		return { ...readLinuxOwnerTags(valid), status: "ok" };
	const query = buildEnvironmentQuery(valid);
	const result = await spawnCollectStdoutResult(
		query.command,
		query.args,
		{ shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
		options,
	);
	const parsed = parseEnvironmentVariable(result.stdout, OWNER_TAG_ENV);
	for (const [pid, value] of parsed.values) {
		const tag = parseOwnerTag(value);
		if (tag) tags.set(pid, tag);
	}
	// `ps -p` exits non-zero when a requested pid is gone, which is a clean
	// answer for that pid (no tag), not a failed read of the others.
	return {
		tags,
		status: result.status === "exit-error" ? "ok" : result.status,
		...(parsed.duplicates.length > 0 ? { unreadable: parsed.duplicates } : {}),
	};
}

/**
 * Linux, synchronous, spawn-free (an exit handler may call it): the owner tag
 * each pid carries, the pids whose environment this process may not read
 * (another user's, or a non-dumpable process, #5985 B2), and the pids that
 * exited before the read answered (gone). A pid in another pid namespace
 * carries no tag here (#3539 review F1).
 */
export function readLinuxOwnerTags(pids: readonly number[]): {
	tags: Map<number, OwnerTag>;
	unreadable: number[];
	gone: number[];
} {
	const tags = new Map<number, OwnerTag>();
	const unreadable: number[] = [];
	const gone: number[] = [];
	const own = ownPidNamespace();
	for (const pid of pids) {
		const read = readLinuxEnvironmentVariable(pid, OWNER_TAG_ENV);
		if (read.status === "gone") {
			gone.push(pid);
			continue;
		}
		if (read.status === "unreadable") {
			unreadable.push(pid);
			continue;
		}
		const namespace = readLinuxPidNamespace(pid);
		if (namespace === undefined) {
			// The pid can exit between the environment read and the namespace
			// read. Ask again: a gone answer drops the member, while a readable
			// environment means the namespace, not the process, is unreadable.
			if (readLinuxEnvironmentVariable(pid, OWNER_TAG_ENV).status === "gone")
				gone.push(pid);
			else unreadable.push(pid);
			continue;
		}
		if (namespace !== own) continue;
		const tag = parseOwnerTag(read.value);
		if (tag) tags.set(pid, tag);
	}
	return { tags, unreadable, gone };
}

/**
 * Whose a process group is, judged from its members (#5985): the one owner
 * rule every group signal past a dead leader uses. "owned" when a member
 * carries `owner`'s tag; "foreign" when every member was read and none does,
 * or when `self` (the judging process) is a member, since a signal would
 * reach it; "unconfirmed" when none proves it and some member could not be
 * read. Only "owned" may be signalled.
 */
export function judgeGroupOwner(
	group: {
		members: readonly number[];
		tags: ReadonlyMap<number, OwnerTag>;
		unreadable: readonly number[];
	},
	owner: OwnerTag,
	self: number = process.pid,
): "owned" | "foreign" | "unconfirmed" {
	const { members, tags, unreadable } = group;
	if (members.includes(self)) return "foreign";
	const proven = members.some((pid) => {
		const tag = tags.get(pid);
		return tag?.pid === owner.pid && tag.start === owner.start;
	});
	if (proven) return "owned";
	return members.some((pid) => unreadable.includes(pid))
		? "unconfirmed"
		: "foreign";
}

/**
 * Linux, synchronous, spawn-free (an exit handler may call it): whose process
 * group `pgid` is, by `judgeGroupOwner` over its running members, or "empty"
 * when none runs (a zombie runs nothing and takes no signal). With no `owner`
 * (this process's start could not be read, so its children carry no tag)
 * nothing is proven. A walk of /proc that could not read every entry proves
 * nothing either (#5985 r3): "unconfirmed", so the caller holds the group
 * and sends no signal, with one record per session.
 */
export function judgeLinuxGroup(
	pgid: number,
	owner: OwnerTag | undefined,
): "owned" | "foreign" | "unconfirmed" | "empty" {
	const walk = readLinuxGroupMembers(pgid);
	if (!walk.ok) {
		recordDegradationOnce({
			kind: "process-group-walk-failed",
			subject: "linux-proc",
			reason: `the /proc walk for process group ${pgid} failed (${walk.code}); the group is held and not signalled`,
		});
		return "unconfirmed";
	}
	const { members } = walk;
	if (members.length === 0) return "empty";
	if (owner === undefined) return "unconfirmed";
	const { tags, unreadable, gone } = readLinuxOwnerTags(members);
	const live = members.filter((pid) => !gone.includes(pid));
	if (live.length === 0) return "empty";
	return judgeGroupOwner({ members: live, tags, unreadable }, owner);
}

/**
 * Whether a registry entry's pid means something in `namespace` (#3539
 * review F1). An entry with no namespace (an older writer, or not Linux) is
 * taken as this one's, as every entry was before.
 */
export function isInPidNamespace(
	entry: { pidNamespace?: string | undefined },
	namespace: string | undefined,
): boolean {
	return entry.pidNamespace === undefined || entry.pidNamespace === namespace;
}

/**
 * This process's pid namespace (Linux), or undefined elsewhere or when it
 * cannot be read. A pid means something only inside its namespace.
 */
export function ownPidNamespace(): string | undefined {
	return process.platform === "linux"
		? readLinuxPidNamespace(process.pid)
		: undefined;
}

/**
 * This process's OS start time, read once. Linux reads it synchronously; the
 * other platforms query the process table the first time. A failed read is
 * not remembered, so the next caller tries again.
 */
export function ownProcessStart(
	options: ProcessTableOptions,
): Promise<string | undefined> {
	if (process.platform === "linux")
		return Promise.resolve(readLinuxProcessStart(process.pid));
	const state = schedulerState();
	if (state.ownStartValue !== undefined)
		return Promise.resolve(state.ownStartValue);
	if (state.ownStart) return state.ownStart;
	const promise = readProcessStart(process.pid, {
		...options,
		purpose: "identity",
		observedAfter: 0,
	}).then((start) => {
		if (start === undefined) state.ownStart = null;
		else {
			state.ownStartValue = start;
			state.ownStart = promise;
		}
		return start;
	});
	state.ownStart = promise;
	return promise;
}

/** One pid's OS start time, or undefined when it cannot be read. */
export async function readProcessStart(
	pid: number,
	options: ProcessTableOptions,
): Promise<string | undefined> {
	if (process.platform === "linux") return readLinuxProcessStart(pid);
	const result = await queryProcessIdentities([pid], {
		...options,
		purpose: options.purpose ?? "identity",
		observedAfter: options.observedAfter ?? Date.now(),
	});
	return result.identities.get(pid)?.start;
}

/** This process's start if it is already known, without waiting. */
export function ownProcessStartIfKnown(): string | undefined {
	if (process.platform === "linux") return readLinuxProcessStart(process.pid);
	return schedulerState().ownStartValue;
}
