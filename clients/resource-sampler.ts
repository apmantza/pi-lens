/**
 * Cross-platform CPU/RSS sampling (#620), used two ways:
 *
 * 1. **Long-lived processes** (this host process + the LSP children recorded
 *    in clients/instance-registry.ts): `sampleProcesses` takes a snapshot of
 *    a pid set at heartbeat cadence (clients/quiet-window.ts /
 *    clients/runtime-turn.ts already call `updateHeartbeat` at that cadence —
 *    this module doesn't own a timer of its own).
 * 2. **Transient analyzer children** (jscpd/knip/madge/gitleaks/etc., spawned
 *    via clients/safe-spawn.ts's `safeSpawnAsync`): `SpawnUsageSampler`
 *    brackets a single spawn with a short-interval poll (started right after
 *    `spawn()`, stopped at `child.on("close", ...)`), tracking peak/average
 *    CPU% and RSS for that one invocation.
 *
 * On **Linux** it reads `/proc/<pid>/stat` directly via `fs.promises.readFile`
 * (using the shared parser in `clients/process-snapshot.ts` →
 * `scripts/lib/process-scan.mjs`) instead of `pidusage`: `pidusage`'s
 * procfile helper leaks freshly opened `/proc/<pid>/stat` file descriptors
 * whenever a read errors, gradually accumulating unclosed descriptors in
 * long-lived host processes. On **macOS** (remaining POSIX) it uses
 * `pidusage` (`ps`), a small pure-JS package (one transitive dep,
 * `safe-buffer`) that bundles cleanly without needing an EXTERNAL entry in
 * `scripts/bundle-dist.mjs`.
 *
 * On **Windows** it does NOT use `pidusage`: pidusage's Windows path shells out
 * to `gwmi` via an internal `spawn(..., { shell: "powershell.exe" })` that has
 * NO try/catch, and it runs that spawn from inside a ChildProcess `close`
 * callback (a detached async context). Under real Windows handle/commit
 * pressure that `spawn()` can throw `spawn UNKNOWN` (errno -4094)
 * **synchronously in that detached callback**, which no `try { await pidusage }
 * catch {}` at the call site can catch → uncaughtException → the pi host
 * crashes (#620, #533). pidusage 4.0.1 exposes no option to avoid the gwmi
 * path. So on Windows this module asks the shared, fully guarded process-table
 * seam (`clients/process-snapshot.ts` over `scripts/lib/process-scan.mjs`,
 * #2443) for the CPU/RSS columns instead, and computes CPU% from the same
 * KernelModeTime/UserModeTime delta-over-elapsed formula gwmi uses — so a
 * spawn failure can only ever lose a data point, never throw.
 *
 * Every export here is best-effort: a sampling failure (pid already exited,
 * `pidusage` throwing, permission denied, etc.) must never throw into the
 * caller and must never block/slow the operation it's measuring — this
 * module only ever "loses a data point", matching the repo's existing
 * instrumentation-must-never-fail-the-operation-it-measures convention (see
 * clients/latency-logger.ts's fire-and-forget `logLatency` calls).
 *
 * The accumulation math (peak/average over a stream of samples) is split out
 * as a PURE class (`UsageAccumulator`) so it's unit-testable without any real
 * process/pidusage involvement — mirrors the pure/impure split in
 * clients/instance-reaper.ts (`decideOrphanReaping` vs `sweepOrphans`).
 */

import { readFile } from "node:fs/promises";
import pidusage from "pidusage";
import { timerDelay } from "./env-utils.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import { terminateScannerChild } from "./instance-reaper.js";
import {
	type LinuxAuxvConstants,
	parseLinuxAuxv,
	parseLinuxStatUsage,
	queryProcessTable,
} from "./process-snapshot.js";

export const RESOURCE_SAMPLE_QUERY_TIMEOUT_MS = 2_000;

/**
 * ONE ledger subject for every spawn sampler in the session (#2968). The
 * per-spawn identity (pid, command) is NOT the subject: a subject is a
 * `tallies` key, and one key per spawn would make the ledger grow with the
 * session's spawn count — catalog shape 9, the same leak this fix exists to
 * close. The command that was sampled is already on the `spawn_resource_usage`
 * latency row; what the ledger answers is "did sampling hit its bounds, and
 * how often", which is a per-session tally.
 */
const SPAWN_SAMPLER_LEDGER_SUBJECT = "spawn-usage-sampler";

function recordQueryFailure(
	subject: string,
	status: string,
	exitCode?: number | null,
): void {
	const exitReason =
		status === "exit-error" ? ` (exit code ${exitCode ?? "unknown"})` : "";
	recordDegradationOnce({
		kind: "resource-sampler-query-failed",
		subject,
		reason: `process-table query ${status}${exitReason}`,
	});
}

// Read the platform live (not a module-load const) so Windows, Linux, and
// remaining POSIX sampling paths are exercisable in unit tests regardless of the host OS.
function runningOnWindows(): boolean {
	return process.platform === "win32";
}

function runningOnLinux(): boolean {
	return process.platform === "linux";
}

export interface ProcessUsage {
	rssBytes: number;
	cpuPercent: number;
}

/**
 * PURE BFS over a (pid, parentPid) snapshot: every live descendant of
 * `rootPid`, however deep. Split out from `findDescendantPidsWindows` so the
 * tree-walk itself is unit-testable with a fake pid/ppid table — no real CIM
 * query/spawn involved (mirrors clients/instance-reaper.ts's pure/impure
 * split). Cycle-guarded (`visited`) in case a malformed/racy snapshot ever
 * produced a loop — a live process tree never actually has one, but a
 * best-effort sampler must not hang if the data is ever wrong.
 */
export function walkDescendantPids(
	rootPid: number,
	pairs: Array<[number, number]>,
): number[] {
	const childrenByParent = new Map<number, number[]>();
	for (const [pid, ppid] of pairs) {
		const list = childrenByParent.get(ppid);
		if (list) list.push(pid);
		else childrenByParent.set(ppid, [pid]);
	}

	const descendants: number[] = [];
	const queue = [rootPid];
	const visited = new Set<number>([rootPid]);
	while (queue.length > 0) {
		const current = queue.shift() as number;
		for (const child of childrenByParent.get(current) ?? []) {
			if (visited.has(child)) continue;
			visited.add(child);
			descendants.push(child);
			queue.push(child);
		}
	}
	return descendants;
}

/**
 * Windows-only descendant-pid resolution (best-effort; `[]` on any failure).
 *
 * WHY THIS EXISTS: `clients/safe-spawn.ts` spawns with `shell: true` on
 * Windows (needed for `.cmd`-shimmed tools like pyright/biome — see its
 * `buildWindowsShellCommand` docstring), so `child.pid` there is `cmd.exe`'s
 * pid, not the real tool's. `cmd.exe` itself does almost no work — sampling
 * only its pid would report ~0% CPU / minimal RSS for the entire spawn,
 * which is a misleading answer on the platform this repo primarily runs on.
 * Resolving the live descendant tree (cmd.exe's children, and THEIR
 * children — covers e.g. `npx` re-spawning `node`) via one CIM query per poll
 * tick lets the sampler aggregate the pids that are actually doing the work.
 * Mirrors the identity-verification CIM queries in clients/instance-reaper.ts.
 */
async function findDescendantPidsWindows(
	rootPid: number,
): Promise<number[] | null> {
	if (!runningOnWindows() || !Number.isFinite(rootPid) || rootPid <= 0)
		return [];
	// One query pulls every process's (pid, parentPid) pair; walk the BFS in
	// JS rather than issuing N queries for N tree levels. The listing itself is
	// the shared seam (#2443), which also supplies the fire-and-forget spawn
	// rails this call has always needed (#1155): the child AND its piped stdout
	// are unref'd, so this one-shot query can never keep a settled
	// `pi --print` process alive past its own close, and a scanner child that
	// blows the timeout is tree-killed and verified rather than abandoned. The
	// result status keeps a failed query distinct from a successful empty
	// process table.
	const result = await queryProcessTable(
		{ fields: ["pid", "ppid"] },
		{
			timeoutMs: RESOURCE_SAMPLE_QUERY_TIMEOUT_MS,
			onTimeout: (child) =>
				terminateScannerChild(child, {
					kind: "resource-sampler-scanner-escalated",
					timeoutMs: RESOURCE_SAMPLE_QUERY_TIMEOUT_MS,
				}),
		},
	);
	if (result.status !== "ok") {
		recordQueryFailure(
			"windows-descendant-process-table",
			result.status,
			result.exitCode,
		);
		return null;
	}

	return walkDescendantPids(
		rootPid,
		result.rows.map((row) => [row.pid, row.ppid] as [number, number]),
	);
}

/**
 * Per-pid CPU-time history shared by the Windows CIM and Linux procfs samplers.
 * CPU% is a rate, so it needs two observations: `cpuMs` = cumulative kernel+user
 * CPU time (ms) and `ts` = the wall clock (`Date.now()`, ms) of that observation.
 * The next sample computes `cpu% = ΔcpuMs / ΔwallMs * 100`. Entries older than
 * `CPU_HISTORY_MAX_AGE_MS` are pruned each tick so the map cannot grow without
 * bound as pids come and go.
 */
interface CpuHistoryEntry {
	processIdentity: string;
	cpuMs: number;
	ts: number;
}
const cpuHistory = new Map<string, CpuHistoryEntry>();
const CPU_HISTORY_MAX_AGE_MS = 60_000;
const CPU_HISTORY_MAX_ENTRIES = 4_096;
let linuxSystemConstantsPromise: Promise<LinuxAuxvConstants> | undefined;

/**
 * TEST-ONLY: clear the CPU%-history (and cached Linux auxv constants) so a
 * test's two-sample CPU% assertion starts from a known-empty state
 * (module-level state otherwise persists across tests in the same worker).
 */
export function __resetCpuHistoryForTests(): void {
	cpuHistory.clear();
	linuxSystemConstantsPromise = undefined;
}

export function __cpuHistorySizeForTests(): number {
	return cpuHistory.size;
}

export function __cpuHistoryHasForTests(
	pid: number,
	processIdentity: string,
): boolean {
	return cpuHistory.has(`${pid}:${processIdentity}`);
}

function recordCpuSample(
	samples: Map<number, ProcessUsage>,
	seen: Set<number>,
	pid: number,
	processIdentity: string,
	cpuMs: number,
	rssBytes: number,
	now: number,
): void {
	const historyKey = `${pid}:${processIdentity}`;
	// A reused PID must start a fresh rate window. Drop every prior identity
	// for this PID before looking up the current one.
	for (const [key, prior] of cpuHistory) {
		if (
			prior.processIdentity !== processIdentity &&
			key.startsWith(`${pid}:`)
		) {
			cpuHistory.delete(key);
		}
	}
	const prev = cpuHistory.get(historyKey);
	if (prev && cpuMs < prev.cpuMs) {
		// A counter reset is not a flat sample. Retire the baseline so the
		// next valid observation starts a new rate window.
		cpuHistory.delete(historyKey);
		return;
	}
	let cpuPercent = 0;
	if (prev) {
		const wallMs = now - prev.ts;
		if (wallMs > 0) {
			cpuPercent = ((cpuMs - prev.cpuMs) / wallMs) * 100;
			if (!Number.isFinite(cpuPercent) || cpuPercent < 0) cpuPercent = 0;
		}
	}
	cpuHistory.set(historyKey, { processIdentity, cpuMs, ts: now });
	seen.add(pid);
	samples.set(pid, { rssBytes, cpuPercent });
}

function pruneCpuHistory(seen: Set<number>, now: number): void {
	// Prune stale history so pids that have gone away don't accumulate.
	for (const [key, entry] of cpuHistory) {
		const pid = Number(key.slice(0, key.indexOf(":")));
		if (!seen.has(pid) && now - entry.ts > CPU_HISTORY_MAX_AGE_MS) {
			cpuHistory.delete(key);
		}
	}
	while (cpuHistory.size > CPU_HISTORY_MAX_ENTRIES) {
		let oldestKey: string | undefined;
		let oldestTs = Number.POSITIVE_INFINITY;
		for (const [key, entry] of cpuHistory) {
			if (entry.ts < oldestTs) {
				oldestKey = key;
				oldestTs = entry.ts;
			}
		}
		if (oldestKey === undefined) break;
		cpuHistory.delete(oldestKey);
	}
}

function errnoCode(err: unknown): string | undefined {
	if (typeof err !== "object" || err === null || !("code" in err)) {
		return undefined;
	}
	const { code } = err as { code?: unknown };
	return typeof code === "string" ? code : undefined;
}

async function getLinuxSystemConstants(): Promise<LinuxAuxvConstants> {
	if (!linuxSystemConstantsPromise) {
		linuxSystemConstantsPromise = readFile("/proc/self/auxv")
			.then((buf) => parseLinuxAuxv(buf))
			.catch(() => {
				// none: non-Linux test hosts or restricted /proc fall back to standard Linux CLK_TCK=100 and PAGESIZE=4096.
				return { clkTck: 100, pageSize: 4096 };
			});
	}
	return await linuxSystemConstantsPromise;
}

/**
 * Linux-only CPU%/RSS sampling directly via `/proc/<pid>/stat` (`fs.promises.readFile`),
 * avoiding `pidusage`'s `procfile.js` FD leak on failed reads and spawning zero
 * child processes. Exited (`ENOENT`/`ESRCH`) and inaccessible (`EACCES`/`EPERM`)
 * pids remain absent without recording a failure; unexpected read errors record
 * a single `linux-procfs-process-table` degradation event.
 */
async function sampleProcessesLinux(
	valid: number[],
): Promise<Map<number, ProcessUsage> | null> {
	const samples = new Map<number, ProcessUsage>();
	if (valid.length === 0) return samples;

	const { clkTck, pageSize } = await getLinuxSystemConstants();
	const reads = await Promise.all(
		valid.map(async (pid) => {
			try {
				const raw = await readFile(`/proc/${pid}/stat`, "utf8");
				return { pid, raw };
			} catch (err: unknown) {
				// none: classified deterministically below alongside parsed stat results.
				return { pid, err };
			}
		}),
	);

	const now = Date.now();
	const seen = new Set<number>();
	let hasUnexpectedReadError = false;
	for (const entry of reads) {
		if ("err" in entry) {
			const code = errnoCode(entry.err);
			if (
				code === "ENOENT" ||
				code === "ESRCH" ||
				code === "EACCES" ||
				code === "EPERM"
			) {
				continue;
			}
			hasUnexpectedReadError = true;
			continue;
		}
		const parsed = parseLinuxStatUsage(entry.raw);
		if (!parsed) continue;
		const cpuMs = (parsed.cpuTicks * 1000) / clkTck;
		const rssBytes = parsed.rssPages * pageSize;
		recordCpuSample(
			samples,
			seen,
			entry.pid,
			parsed.startTime,
			cpuMs,
			rssBytes,
			now,
		);
	}
	pruneCpuHistory(seen, now);

	if (hasUnexpectedReadError) {
		recordQueryFailure("linux-procfs-process-table", "read-error");
		if (samples.size === 0) return null;
	}
	return samples;
}

/**
 * Windows-only CPU%/RSS sampling through the FULLY GUARDED process-table
 * seam (mirrors `findDescendantPidsWindows`): a synchronous throw from
 * `spawn` (the `spawn UNKNOWN` crash vector, #620), a `child` `error` event,
 * or a non-zero/garbage exit all resolve to an errored/absent map — this
 * function can NEVER throw or reject. Deliberately does NOT call `pidusage`,
 * whose unguarded internal `gwmi` spawn is the crash we're fixing.
 *
 * RSS comes from `WorkingSetSize` (`rssBytes`); CPU% from `KernelModeTime`
 * plus `UserModeTime` (both in 100 ns units → ms via `/1e4`) differenced
 * against this pid's prior sample over the elapsed wall time — the same
 * computation pidusage's gwmi path uses. The first time a pid is seen it has
 * no prior sample, so CPU% is reported as 0 for that tick and a real rate
 * lands on the next one. The process creation date (`startedAt`) is the
 * pid-reuse discriminator: a recycled pid must not inherit the previous
 * process's CPU baseline.
 */
async function sampleProcessesWindows(
	valid: number[],
): Promise<Map<number, ProcessUsage> | null> {
	const samples = new Map<number, ProcessUsage>();
	if (valid.length === 0) return samples;

	// pids are pre-validated finite positive integers, and the seam validates
	// them again before they reach the query text, so the filter is
	// injection-safe. The seam also supplies the fire-and-forget spawn rails
	// (#1155: the child and its piped stdout are unref'd, so this one-shot
	// query cannot keep a settled `pi --print` alive past its own close) and
	// absorbs every failure mode this function used to guard inline — a
	// synchronous `spawn` throw (the `spawn UNKNOWN` crash vector, #620), an
	// async `error` event, a timeout, or a non-zero exit — reporting each
	// through `status` rather than as an indistinguishable empty table.
	const query = await queryProcessTable(
		{
			fields: [
				"pid",
				"rssBytes",
				"cpuKernel100ns",
				"cpuUser100ns",
				"startedAt",
			],
			filter: { column: "ProcessId", op: "eq", values: valid },
		},
		{
			timeoutMs: RESOURCE_SAMPLE_QUERY_TIMEOUT_MS,
			onTimeout: (child) =>
				terminateScannerChild(child, {
					kind: "resource-sampler-scanner-escalated",
					timeoutMs: RESOURCE_SAMPLE_QUERY_TIMEOUT_MS,
				}),
		},
	);
	if (query.status !== "ok") {
		recordQueryFailure("windows-process-table", query.status, query.exitCode);
		return null;
	}
	try {
		const now = Date.now();
		const seen = new Set<number>();
		for (const row of query.rows) {
			const pid = row.pid;
			const workingSet = row.rssBytes;
			const kernel100ns = row.cpuKernel100ns;
			const user100ns = row.cpuUser100ns;
			const processIdentity = row.startedAt ?? "";
			// The seam already rejects a non-integer or negative column as
			// UNKNOWN (undefined), so an absent value here means the row cannot
			// be sampled — never that the process used zero.
			if (
				workingSet === undefined ||
				kernel100ns === undefined ||
				user100ns === undefined ||
				processIdentity.length === 0
			)
				continue;

			const cpuMs = Math.round(kernel100ns / 1e4) + Math.round(user100ns / 1e4);
			recordCpuSample(
				samples,
				seen,
				pid,
				processIdentity,
				cpuMs,
				workingSet,
				now,
			);
		}
		pruneCpuHistory(seen, now);
	} catch {
		// Parsing must never throw into the caller; best-effort.
	}
	return samples;
}

/**
 * Sample CPU%/RSS for a set of pids. Best-effort: a pid that can't be resolved
 * (already exited, permission denied, spawn failed, etc.) is simply absent
 * from the returned map — callers MUST treat "absent" as "unsampled this
 * tick", never as zero usage.
 *
 * On Windows this uses a guarded CIM query (`sampleProcessesWindows`) and
 * never touches `pidusage`, whose unguarded internal spawn could crash the
 * host (#620, #533). On Linux it reads `/proc/<pid>/stat` directly via
 * `fs.promises.readFile`, avoiding `pidusage`'s FD leak. On remaining POSIX
 * platforms (macOS) it uses `pidusage`.
 */
export async function sampleProcesses(
	pids: number[],
): Promise<Map<number, ProcessUsage> | null> {
	const result = new Map<number, ProcessUsage>();
	const valid = [...new Set(pids.filter((p) => Number.isFinite(p) && p > 0))];
	if (valid.length === 0) return result;

	if (runningOnWindows()) {
		// Fully guarded; cannot throw/reject.
		return await sampleProcessesWindows(valid);
	}
	if (runningOnLinux()) {
		return await sampleProcessesLinux(valid);
	}

	try {
		// pidusage rejects with this exact message when the batch has no live pid
		// to report: on Linux only a one-pid batch whose pid already exited (a lone
		// short-lived child) rejects, a larger batch resolves with the dead pids
		// absent; the macOS `ps` path rejects for any all-dead batch. That is the
		// "absent, unsampled" outcome this function documents, not a failed
		// process-table query (#5261).
		const stats = await pidusage(valid).catch((err: unknown) => {
			// none: every pid exited is the documented unsampled outcome, no failure.
			if (err instanceof Error && err.message === "No matching pid found") {
				return {} as Awaited<ReturnType<typeof pidusage>>;
			}
			throw err;
		});
		for (const pid of valid) {
			const stat = stats[String(pid)];
			if (!stat) continue; // pidusage couldn't resolve this pid — leave absent
			if (
				!Number.isFinite(stat.cpu) ||
				stat.cpu < 0 ||
				!Number.isFinite(stat.memory) ||
				stat.memory < 0
			)
				continue;
			result.set(pid, {
				rssBytes: stat.memory,
				cpuPercent: stat.cpu,
			});
		}
	} catch {
		recordQueryFailure("posix-pidusage-process-table", "spawn-error");
		// Best-effort: sampling failure loses this tick's data for every pid in
		// the batch, but must never throw into the heartbeat/spawn path.
		return null;
	}
	return result;
}

/**
 * PURE peak/average accumulator over a stream of {cpuPercent, rssBytes}
 * samples. No I/O, no timers — unit-testable by feeding it samples directly.
 */
export class UsageAccumulator {
	private sampleCount = 0;
	private cpuSum = 0;
	private rssSum = 0;
	private cpuPeak = 0;
	private rssPeak = 0;

	addSample(usage: ProcessUsage): void {
		this.sampleCount++;
		this.cpuSum += usage.cpuPercent;
		this.rssSum += usage.rssBytes;
		if (usage.cpuPercent > this.cpuPeak) this.cpuPeak = usage.cpuPercent;
		if (usage.rssBytes > this.rssPeak) this.rssPeak = usage.rssBytes;
	}

	get count(): number {
		return this.sampleCount;
	}

	summarize(): {
		sampleCount: number;
		avgCpuPercent: number;
		peakCpuPercent: number;
		avgRssBytes: number;
		peakRssBytes: number;
	} | null {
		if (this.sampleCount === 0) return null;
		return {
			sampleCount: this.sampleCount,
			avgCpuPercent: this.cpuSum / this.sampleCount,
			peakCpuPercent: this.cpuPeak,
			avgRssBytes: this.rssSum / this.sampleCount,
			peakRssBytes: this.rssPeak,
		};
	}
}

export interface SpawnUsageSummary {
	sampleCount: number;
	avgCpuPercent: number;
	peakCpuPercent: number;
	avgRssBytes: number;
	peakRssBytes: number;
}

export interface ProcessTreeCpuSample {
	/** True when the process tree burned CPU above the liveness floor. */
	busy: boolean;
	/** True when at least one CPU sample resolved (a real measurement). */
	measured: boolean;
	/** Highest summed CPU% across pid + descendants, or null when unmeasurable. */
	cpuPercent: number | null;
}

/**
 * #2358: sample a live process tree twice across a short window and answer
 * whether it burned CPU above `floorPercent`.
 *
 * The notify-stall breaker uses this to tell a BUSY server (burning a core
 * while it drains a burst) from a genuinely DEAD input path (flat CPU), and
 * only tears the latter down. It reuses the same platform machinery as
 * `startSpawnUsageSampler`: on Windows the direct child may be a `cmd`/`.cmd`
 * shim that does no work itself, so the live descendant tree resolves once per
 * read and CPU% is summed across it.
 *
 * Best-effort like every other export here: a failed query loses a data point,
 * it never throws, and it never blocks for longer than the query timeouts plus
 * `windowMs`. The target itself must resolve for `measured` to be true;
 * missing descendants are partial but valid evidence. An unmeasurable target
 * answers `{ busy: false, measured: false }` for the caller to classify.
 */
export async function sampleProcessTreeCpuPercent(
	pid: number | undefined,
	windowMs = 1200,
	floorPercent = 10,
): Promise<ProcessTreeCpuSample> {
	if (!Number.isFinite(pid) || (pid as number) <= 0) {
		return { busy: false, measured: false, cpuPercent: null };
	}
	const targetPid = pid as number;
	const readOnce = async (): Promise<{
		cpuPercent: number;
		measured: boolean;
	} | null> => {
		try {
			const descendants = runningOnWindows()
				? await findDescendantPidsWindows(targetPid)
				: [];
			if (descendants === null) return null;
			const pids = runningOnWindows()
				? [targetPid, ...descendants]
				: [targetPid];
			const usageByPid = await sampleProcesses(pids);
			if (usageByPid === null) return null;
			const targetUsage = usageByPid.get(targetPid);
			if (!targetUsage) return { cpuPercent: 0, measured: false };
			let cpuPercent = 0;
			for (const usage of usageByPid.values()) cpuPercent += usage.cpuPercent;
			return { cpuPercent, measured: true };
		} catch {
			return null;
		}
	};
	// The FIRST read is a BASELINE, not evidence: it re-anchors this pid's CPU
	// history (Windows' own map, pidusage's on POSIX) so the second read is a
	// rate over `windowMs` and nothing else. Both reads must retain the target;
	// disappearance or query failure is explicitly unmeasured, never flat.
	const first = await readOnce();
	const second = await new Promise<{
		cpuPercent: number;
		measured: boolean;
	} | null>((resolve) => {
		// Capped at the timer ceiling: Node arms a longer delay as 1 ms (#4907).
		const timer = setTimeout(() => {
			void readOnce().then(resolve);
		}, timerDelay(windowMs));
		timer.unref?.();
	});
	if (first === null && second === null) {
		return { busy: false, measured: false, cpuPercent: null };
	}
	if (
		first === null ||
		second === null ||
		!first.measured ||
		!second.measured
	) {
		return { busy: false, measured: false, cpuPercent: null };
	}
	// #2358 (post-#2382): the verdict is the WINDOW read alone. Whatever the
	// baseline read reports is a rate since the LAST caller's observation —
	// clients/quiet-window.ts's heartbeat samples every recorded LSP child once
	// per tick, and pidusage keeps 60 s of per-pid history — so folding it in
	// (`Math.max(first, second)`) let CPU the process had already stopped
	// burning vote "busy". A scanner that drained its burst and then wedged (the
	// issue's own opengrep evidence) was therefore deferred as progressing and
	// died at the hard cap, misrecorded as `cap-exceeded`, instead of being torn
	// down on its budget as `budget-exceeded-cpu-flat`.
	const observed = second.cpuPercent;
	return {
		busy: observed > floorPercent,
		measured: true,
		cpuPercent: observed,
	};
}

/**
 * Base poll cadence — inside #620's suggested 500ms-1s band, cheap enough not
 * to become measurable overhead for the (usually sub-few-second) analyzer
 * children this brackets.
 */
const SPAWN_SAMPLE_INTERVAL_MS = 750;

/**
 * #2968: how many ticks keep the full `intervalMs` cadence before the backoff
 * starts. 8 × 750ms = the first 6 seconds, which covers the short-lived
 * analyzer children the short interval exists for; a child still running past
 * that is not short-lived and does not need sub-second resolution.
 */
const SPAWN_SAMPLE_FULL_RATE_TICKS = 8;

/**
 * #2968: backoff ceiling, as a multiple of `intervalMs` (16 × 750ms = 12s).
 * Past the full-rate window the delay doubles each tick up to this, so a
 * long-lived child costs a bounded ~5 polls/minute instead of 80.
 */
const SPAWN_SAMPLE_MAX_INTERVAL_MULTIPLIER = 16;

/**
 * Brackets one transient spawn with a short-interval poll. Usage:
 *
 *   const sampler = startSpawnUsageSampler(child.pid, interval, capMs);
 *   child.on("close", () => {
 *     const usage = sampler.stop(); // null if never got a single sample
 *   });
 *
 * Best-effort: a poll tick that throws (pid already gone, sampling error) is
 * silently skipped — it never stops the polling or the spawn early, and
 * `stop()` is always safe to call even if zero samples ever landed.
 *
 * Windows note: `clients/safe-spawn.ts` spawns with `shell: true` on Windows,
 * so `pid` here is `cmd.exe`'s pid, not the real tool's — sampling it alone
 * would report near-zero usage for the whole invocation. Each Windows tick
 * resolves `pid`'s live descendant tree (`findDescendantPidsWindows`) and
 * sums usage across `pid` + every descendant, so a `node`/`npx`-wrapped tool
 * (or one that re-execs itself) is actually captured. POSIX spawns are
 * unwrapped (`shell: false`), so `pid` there is already the real tool.
 *
 * ## Backpressure: three bounds, three axes (#2968, external report)
 *
 * A Windows tick is not free — it is TWO `powershell.exe` CIM queries (the
 * descendant walk plus the usage read), and a query that blows
 * `RESOURCE_SAMPLE_QUERY_TIMEOUT_MS` adds a `taskkill.exe`. With a `setInterval`
 * that neither waited for its own tick nor ever expired, four children that
 * hung for 5-6 hours left 234 live `powershell.exe`/`taskkill.exe` processes
 * (~10GB) parented by the host. Each bound below closes one axis; catalog
 * shape 9 is exactly the shape where closing only one of them is not a fix:
 *
 * 1. CONCURRENCY — a tick never starts while the previous one is unsettled
 *    (`inFlight`). The old `setInterval` fired regardless, so a query slower
 *    than the interval stacked one more pair of children every tick.
 * 2. RATE — past `SPAWN_SAMPLE_FULL_RATE_TICKS` the delay doubles per tick up
 *    to `SPAWN_SAMPLE_MAX_INTERVAL_MULTIPLIER × intervalMs`. The short
 *    interval exists to catch short-lived children; a 180s runner (the
 *    longest spawn timeout in the tree) costs ~26 polls instead of 240.
 * 3. LIFETIME — polling stops for good at `lifetimeCapMs`, measured from
 *    start. `stop()` still returns everything gathered up to that point; a
 *    capped sampler loses resolution, never the reading it already had. The
 *    cap is read at TICK granularity, so the last poll can land up to one
 *    backed-off interval (≤ 12s by default) before polling ends — the tick
 *    that discovers the cap does no sampling and arms nothing.
 *
 * Ticks skipped for (1) and the cap in (3) are both recorded, bounded, on the
 * degradation ledger — a sampler that quietly stops sampling is the #1863 /
 * #2132 shape one level up.
 *
 * `lifetimeCapMs` has no default ON PURPOSE: an unbounded sampler is the whole
 * defect, so the bound is the caller's to state rather than something a future
 * call site can forget. The cadence keeps its default, which is policy this
 * module owns.
 */
export function startSpawnUsageSampler(
	pid: number | undefined,
	intervalMs = SPAWN_SAMPLE_INTERVAL_MS,
	lifetimeCapMs: number,
): { stop: () => SpawnUsageSummary | null } {
	if (!Number.isFinite(pid) || (pid as number) <= 0) {
		return { stop: () => null };
	}
	const targetPid = pid as number;
	const accumulator = new UsageAccumulator();
	const startedAt = Date.now();
	let stopped = false;
	let inFlight = false;
	let tickCount = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const tick = async () => {
		if (stopped) return;
		try {
			const descendants = runningOnWindows()
				? await findDescendantPidsWindows(targetPid)
				: [];
			if (descendants === null) return;
			const pids = runningOnWindows()
				? [targetPid, ...descendants]
				: [targetPid];
			const usageByPid = await sampleProcesses(pids);
			if (usageByPid === null) return;
			if (stopped || usageByPid.size === 0) return;
			let rssBytes = 0;
			let cpuPercent = 0;
			for (const usage of usageByPid.values()) {
				rssBytes += usage.rssBytes;
				cpuPercent += usage.cpuPercent;
			}
			accumulator.addSample({ rssBytes, cpuPercent });
		} catch {
			// Best-effort: a failed poll tick just misses one sample.
		}
	};

	const releaseInFlight = (): void => {
		inFlight = false;
	};

	/**
	 * Delay before the NEXT tick, given how many have already run. Full rate
	 * through the short-lived window, then doubling to the ceiling (#2968).
	 */
	const nextDelayMs = (): number => {
		if (tickCount <= SPAWN_SAMPLE_FULL_RATE_TICKS) return intervalMs;
		const grown = intervalMs * 2 ** (tickCount - SPAWN_SAMPLE_FULL_RATE_TICKS);
		return Math.min(grown, intervalMs * SPAWN_SAMPLE_MAX_INTERVAL_MULTIPLIER);
	};

	const arm = (delayMs: number): void => {
		timer = setTimeout(runTick, delayMs);
		// Never let this timer keep the process alive on its own.
		timer.unref?.();
	};

	function runTick(): void {
		timer = undefined;
		if (stopped) return;
		if (Date.now() - startedAt >= lifetimeCapMs) {
			// LIFETIME bound: deliberately NOT re-armed. The accumulator is kept,
			// so `stop()` still answers with everything gathered before the cap.
			incrementDegradationCount({
				kind: "resource-sampler-lifetime-capped",
				subject: SPAWN_SAMPLER_LEDGER_SUBJECT,
				reason: `spawn sampler stopped polling at its ${lifetimeCapMs}ms lifetime cap; the child was still running`,
			});
			return;
		}
		tickCount++;
		if (inFlight) {
			// CONCURRENCY bound: the previous tick's process-table queries have
			// not settled, so starting another would stack a second set of
			// children on top of them (#2968's Windows pile-up).
			incrementDegradationCount({
				kind: "resource-sampler-tick-overlapped",
				subject: SPAWN_SAMPLER_LEDGER_SUBJECT,
				reason: `spawn sampler skipped a poll tick: the previous sample was still in flight after ${intervalMs}ms`,
			});
		} else {
			inFlight = true;
			// `tick` never rejects (it is fully guarded), but settle BOTH ways
			// anyway: a rejection that escaped would otherwise latch `inFlight`
			// true and silently end all sampling.
			void tick().then(releaseInFlight, releaseInFlight);
		}
		arm(nextDelayMs());
	}

	// Fire one tick immediately (short-lived children can exit before the
	// first interval elapses) plus a recurring poll.
	tickCount = 1;
	inFlight = true;
	void tick().then(releaseInFlight, releaseInFlight);
	arm(nextDelayMs());

	return {
		stop(): SpawnUsageSummary | null {
			if (stopped) return accumulator.summarize();
			stopped = true;
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
			return accumulator.summarize();
		},
	};
}
