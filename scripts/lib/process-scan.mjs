// Process-table access for BOTH trees, in two halves.
//
// The PURE half (#476, Layer B assertion 3: zero surviving LSP-server child
// processes after pi exits — the #472 orphan class) answers "does this
// command line look like a leaked LSP server, and is it NEW since the
// baseline snapshot", and is unit-testable with fake process tables.
//
// The IMPURE half is the platform listing itself: `buildProcessQuery` (the
// one place a Windows CIM/WQL or POSIX `ps` command is composed),
// `parseProcessTable` (the one place its output is read back), and
// `snapshotProcesses` (the scripts-side bounded spawn around the pair).
//
// #2443 folded the LAST copies in here. Before it there were five: this
// file's two scripts/ callers plus `clients/instance-reaper.ts` (three
// queries) and `clients/resource-sampler.ts` (two) — the same projection,
// the same fail-to-an-empty-table shape, written out five times, which is
// why PR #2438's exit-code hardening (a `ps` that prints a partial table and
// then dies must not read as a complete one) reached one copy and not the
// rest. `tests/config/process-table-seam.test.ts` is the guard that keeps it
// at one.
//
// WHY THE SEAM LIVES IN scripts/ AND NOT IN clients/ (#2443 boundary
// decision). The obvious alternative — a `clients/process-snapshot.ts`
// compiled to `.js` and imported by scripts/ — is how ~20 other scripts
// consume client code, and it was rejected for ONE reason: `clients/*.js` is
// gitignored build output, and `scripts/prune-agent-worktrees.mjs` is a
// SessionStart/SubagentStop hook that runs inside freshly created agent
// worktrees, which have neither `node_modules` nor a build yet. A hygiene
// hook that throws ERR_MODULE_NOT_FOUND is strictly worse than the
// duplication it removes. This file therefore stays dependency-free (node:
// builtins only) and clients/ reaches it through
// `clients/process-snapshot.ts`, the single crossing point, typed by the
// sibling `process-scan.d.mts`.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Read the platform LIVE rather than as a module-load constant, so both the
 * Windows CIM branch and the POSIX `ps` branch of `buildProcessQuery` are
 * exercisable in unit tests regardless of the host OS (the same reasoning
 * `clients/resource-sampler.ts` states for its own platform check — the
 * Windows half of this seam ships to machines no POSIX CI runner can cover,
 * and vice versa).
 */
function runningOnWindows() {
	return process.platform === "win32";
}

/** Default ceiling for one process listing. */
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 4_000;

/**
 * @typedef {"pid" | "ppid" | "ageMs" | "rssBytes" | "cpuTimeMs" | "cpuKernel100ns" | "cpuUser100ns" | "startedAt" | "pgid" | "command"} ProcessField
 * @typedef {{ pid: number, ppid: number, command: string, ageMs?: number, rssBytes?: number, cpuTimeMs?: number, cpuKernel100ns?: number, cpuUser100ns?: number, startedAt?: string, pgid?: number, cwd?: string }} ProcRow
 * @typedef {{ column: "ProcessId" | "Name" | "CommandLine", op: "eq" | "like", values: ReadonlyArray<string|number> }} ProcessFilter
 */

/**
 * Per-field platform column names and token shapes. `ps`'s `args` and CIM's
 * `CommandLine` are the same question asked twice; keeping the mapping in one
 * table is what lets a caller say `["pid", "command"]` and get the right
 * query, and the right parse, on both platforms.
 *
 * `ps: null` marks a field the POSIX listing cannot answer. Asking for one on
 * POSIX THROWS rather than yielding a silently absent column — the callers
 * that need those fields (the resource sampler's CPU/RSS query) are
 * Windows-only by construction, and a wrong-shaped `ps` invocation would
 * return zero rows, which reads exactly like "no such process". `wmi: null`
 * is the same refusal the other way round: Windows has no process groups, so
 * `pgid` (#5985, the reaper's group-member lookup) throws there.
 */
const FIELD_COLUMNS = Object.freeze({
	pid: { wmi: "ProcessId", ps: "pid", token: "int" },
	ppid: { wmi: "ParentProcessId", ps: "ppid", token: "int" },
	ageMs: { wmi: "CreationDate", ps: "etime", token: "age" },
	// POSIX `ps rss` is KiB; `time` is cumulative [[dd-]hh:]mm:ss[.cc] or total
	// mm:ss[.cc] past 59 minutes.
	rssBytes: { wmi: "WorkingSetSize", ps: "rss", token: "int" },
	cpuTimeMs: { wmi: null, ps: "time", token: "cputime" },
	cpuKernel100ns: { wmi: "KernelModeTime", ps: null, token: "int" },
	cpuUser100ns: { wmi: "UserModeTime", ps: null, token: "int" },
	startedAt: { wmi: "CreationDate", ps: "lstart", token: "lstart" },
	pgid: { wmi: null, ps: "pgid", token: "int" },
	command: { wmi: "CommandLine", ps: "args", token: "tail" },
});

/**
 * The canonical column ORDER, which every parser assumes. `command` is LAST
 * because it is the only column that can contain the delimiter — both parsers
 * take it as the tail of the line. Derived from `FIELD_COLUMNS` rather than
 * written out again, so a field cannot exist in one list and not the other.
 */
const FIELD_ORDER = Object.freeze(Object.keys(FIELD_COLUMNS));

/**
 * The DEFAULT projection: the three columns every platform can answer, which
 * is what a caller that names no fields gets. It is deliberately NOT the full
 * field set — `cpuKernel100ns`/`cpuUser100ns` exist only on Windows and `pgid`
 * only on POSIX, so defaulting to them would make an unprojected listing throw
 * on the other platform instead of doing the obvious thing.
 */
export const ALL_PROCESS_FIELDS = Object.freeze(["pid", "ppid", "command"]);

/** Columns a filter may name. A closed set, so the column half of a WQL
 *  clause can never carry caller-supplied text. */
const FILTERABLE_COLUMNS = new Set(["ProcessId", "Name", "CommandLine"]);

/**
 * Absolute path to a System32 executable. Windows resolves a bare
 * `powershell.exe` through PATH, which a caller can shadow; the callers spawn
 * this to decide what to KILL, so the interpreter is named absolutely.
 * `path.win32`, not the host `path`: the result is a Windows path whatever
 * host builds it, so a test that stubs the platform reads the same string a
 * Windows host does. Every pi-lens spawn of a System32 executable
 * (`taskkill`, `cmd`, `chcp`, `tar`, `powershell`) names it through here.
 *
 * @param {string} name
 * @returns {string}
 */
export function windowsExe(name) {
	return path.win32.join(
		process.env.SystemRoot ?? path.win32.join("C:", "Windows"),
		"System32",
		name,
	);
}

/**
 * Absolute path to POSIX `ps` (S4036: never spawn via a bare PATH lookup) —
 * the same reasoning as `windowsExe` applied to the other platform, since
 * this listing decides what gets killed. Prefers `/bin/ps`, then
 * `/usr/bin/ps`, and falls back to `/bin/ps` when neither probe succeeds, so
 * the spawn fails CLOSED instead of quietly resolving through a PATH a caller
 * can shadow. (#2443 adopted the reaper's stricter form over this file's
 * earlier bare-`ps` fallback: one seam, the safer of the two behaviours.)
 *
 * @returns {string}
 */
export function posixPsPath() {
	try {
		if (fs.existsSync("/bin/ps")) return "/bin/ps";
		if (fs.existsSync("/usr/bin/ps")) return "/usr/bin/ps";
	} catch {
		/* unreadable filesystem — fall through to the absolute default */
	}
	return "/bin/ps";
}

/**
 * Normalize and order a requested field list. `pid` is always present (it is
 * the row identity) and the order always follows `ALL_PROCESS_FIELDS`, so the
 * parser never has to be told the layout it is reading.
 *
 * @param {ReadonlyArray<ProcessField>|null|undefined} fields
 * @returns {ProcessField[]}
 */
export function normalizeProcessFields(fields) {
	const requested = new Set(
		(fields ?? ALL_PROCESS_FIELDS).filter((field) => field in FIELD_COLUMNS),
	);
	requested.add("pid");
	return FIELD_ORDER.filter((field) => requested.has(field));
}

/**
 * Escape a value for embedding in a WQL LIKE clause: WQL uses `'` as the
 * string delimiter (doubled to escape) and `%`/`_` as wildcards — a marker is
 * an opaque path string, so escape all three before interpolating.
 *
 * @param {string|number} value
 * @returns {string}
 */
export function escapeWqlLikeValue(value) {
	return String(value)
		.replaceAll("'", "''")
		.replaceAll(/[%_]/g, (ch) => `[${ch}]`);
}

/**
 * Escape a value for a WQL EQUALITY comparison: only the string delimiter
 * needs escaping — `%`/`_` are literal outside `LIKE`.
 *
 * @param {string|number} value
 * @returns {string}
 */
export function escapeWqlStringValue(value) {
	return String(value).replaceAll("'", "''");
}

/**
 * A pid about to be interpolated into a query, validated as a positive
 * integer so the numeric branch can never carry query text.
 *
 * @param {string|number} value
 * @returns {number}
 */
function assertPid(value) {
	const pid = Number(value);
	if (!Number.isInteger(pid) || pid <= 0) {
		throw new Error(`process filter: invalid pid ${String(value)}`);
	}
	return pid;
}

/**
 * One WQL boolean expression for a filter. `ProcessId` is compared
 * numerically (every value validated as a positive integer first, so nothing
 * caller-supplied reaches the query text); every other column is compared as
 * an escaped string.
 *
 * @param {ProcessFilter} filter
 * @returns {string}
 */
function wqlFilterExpression(filter) {
	const { column, op, values } = filter;
	if (!FILTERABLE_COLUMNS.has(column)) {
		throw new Error(`process filter: unsupported column ${String(column)}`);
	}
	const list = [...values];
	if (list.length === 0) {
		throw new Error(`process filter: ${column} filter has no values`);
	}
	if (column === "ProcessId") {
		return list.map((value) => `ProcessId=${assertPid(value)}`).join(" OR ");
	}
	if (op === "like") {
		return list
			.map((value) => `${column} LIKE '%${escapeWqlLikeValue(value)}%'`)
			.join(" OR ");
	}
	return list
		.map((value) => `${column} = '${escapeWqlStringValue(value)}'`)
		.join(" OR ");
}

/**
 * The `-Query` argument. A string filter carries a caller's value, so that
 * query travels as base64 and PowerShell decodes it: the value is never part
 * of the program text. A pid filter holds validated integers only.
 *
 * @param {string} wql
 * @param {ProcessFilter|undefined} filter
 */
function queryArgument(wql, filter) {
	if (!filter || filter.column === "ProcessId") return `"${wql}"`;
	const data = Buffer.from(wql, "utf8").toString("base64");
	return `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')))`;
}

/**
 * Compose the platform command that lists processes.
 *
 * Windows uses `Get-CimInstance` through `powershell -NoProfile` with an
 * explicit WQL projection (measured ~316ms for the query vs ~570ms for the
 * unprojected form on the #2435 box, plus ~208ms powershell startup) —
 * `tasklist` exposes no parent pid and no command line, and `wmic` is gone
 * from Windows 11. POSIX uses `ps`, either `-eo <cols>` (every process) or
 * `-p <pids> -o <cols>` when the filter is a pid set, which is the only
 * filter `ps` can apply server-side.
 *
 * `serverSideFiltered` reports whether the platform actually applied the
 * filter. A `Name`/`CommandLine` filter has no `ps` equivalent, so on POSIX
 * the caller gets the whole table and must narrow it itself — said out loud
 * here rather than left as a per-caller assumption.
 *
 * `ageMs` on Windows is computed IN PowerShell as a millisecond delta, never
 * exported as `CreationDate.Ticks`: `Ticks` is the LOCAL-time representation,
 * so subtracting the Unix epoch in JS produced an age wrong by the machine's
 * UTC offset (#1857 — measured on a UTC+3 host as -8358s for a process
 * started 40 minutes earlier). A delta computed on one side of the boundary
 * has no timezone to get wrong. The explicit `[datetime]` test matters too:
 * subtracting `$null` from `(Get-Date)` yields a two-thousand-year TimeSpan,
 * which would read as "ancient" and defeat a spawn-grace guard exactly where
 * the data is missing.
 *
 * @param {ReadonlyArray<ProcessField>} [fields]
 * @param {{ filter?: ProcessFilter, excludeSelfPid?: boolean }} [options]
 * @returns {{ command: string, args: string[], tabSeparated: boolean, fields: ProcessField[], serverSideFiltered: boolean }}
 */
export function buildProcessQuery(fields = ALL_PROCESS_FIELDS, options = {}) {
	const layout = normalizeProcessFields(fields);
	const filter = options.filter;
	if (runningOnWindows()) {
		const windowsless = layout.filter((field) => !FIELD_COLUMNS[field].wmi);
		if (windowsless.length > 0) {
			throw new Error(
				`process query: ${windowsless.join(", ")} has no Windows CIM column`,
			);
		}
		const columns = [
			...new Set(layout.map((field) => FIELD_COLUMNS[field].wmi)),
		];
		const where = filter ? ` WHERE ${wqlFilterExpression(filter)}` : "";
		// A CommandLine filter's own marker is embedded in the command line of
		// the powershell.exe running the query, so the search would match
		// itself. `$PID` is the only identity that can exclude it, and it is
		// knowable only inside the child.
		const excludeSelf = options.excludeSelfPid
			? " | Where-Object { $_.ProcessId -ne $PID }"
			: "";
		const prelude =
			(layout.includes("ageMs")
				? "$age = if ($_.CreationDate -is [datetime]) { [int64]((Get-Date) - $_.CreationDate).TotalMilliseconds } else { '' }; "
				: "") +
			(layout.includes("startedAt")
				? "$st = if ($_.CreationDate -is [datetime]) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }; "
				: "");
		// Each field is emitted as UTF-8 base64 so a value (a CommandLine can
		// hold newlines and tabs) cannot start a new row or shift a column.
		const encoded = (expression) =>
			`$([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string](${expression}))))`;
		const row = layout
			.map((field) => {
				if (field === "ageMs") return encoded("$age");
				if (field === "startedAt") return encoded("$st");
				return encoded(`$_.${FIELD_COLUMNS[field].wmi}`);
			})
			.join("`t");
		return {
			command: windowsExe("WindowsPowerShell\\v1.0\\powershell.exe"),
			args: [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`Get-CimInstance -Query ${queryArgument(`SELECT ${columns.join(",")} FROM Win32_Process${where}`, filter)}${excludeSelf} |ForEach-Object { ${prelude}"${row}" }`,
			],
			tabSeparated: true,
			fields: layout,
			serverSideFiltered: Boolean(filter),
		};
	}
	const unsupported = layout.filter((field) => !FIELD_COLUMNS[field].ps);
	if (unsupported.length > 0) {
		throw new Error(
			`process query: ${unsupported.join(", ")} has no POSIX ps column`,
		);
	}
	if (layout.includes("startedAt") && process.platform === "linux") {
		// procps prints `lstart` as boot time plus ticks, and the kernel moves
		// boot time when the wall clock is stepped, so one process can print two
		// start times. Linux reads the ticks themselves: readLinuxProcessStart.
		throw new Error(
			"process query: startedAt on Linux is read from /proc, not ps",
		);
	}
	const columns = layout
		.map((field) => `${FIELD_COLUMNS[field].ps}=`)
		.join(",");
	const pidFilter =
		filter && filter.column === "ProcessId" && filter.op === "eq"
			? [...filter.values].map((value) => assertPid(value))
			: null;
	return {
		command: posixPsPath(),
		args: pidFilter
			? ["-p", pidFilter.join(","), "-o", columns]
			: ["-eo", columns],
		tabSeparated: false,
		fields: layout,
		serverSideFiltered: Boolean(pidFilter),
		// BSD `ps` formats `lstart` with strftime("%c") in the local zone, so
		// two readers with different locales or zones would print one process
		// two ways. Pinned, every reader prints the same text.
		...(layout.includes("startedAt") ? { env: posixStartEnv() } : {}),
	};
}

/** The environment a POSIX start-time query runs in (see buildProcessQuery). */
function posixStartEnv() {
	return { ...process.env, LC_ALL: "C", TZ: "UTC0" };
}

/**
 * Linux: a process's start time as the kernel keeps it, in clock ticks since
 * boot (`/proc/<pid>/stat` field 22), qualified by the boot it belongs to:
 * `<ticks>@<boot_id>`. Ticks restart at every boot and `instances.json`
 * survives one, so ticks alone could name a process from an earlier boot.
 * The kernel adds the READER's time-namespace boottime offset to field 22,
 * so this reader's offset is subtracted: the value never changes for the life
 * of the process, and (pid, start) names one process across every reader
 * (#3538 review R4-F1). Undefined when the pid does not exist, or any of the
 * three files cannot be read or parsed.
 *
 * @param {number} pid
 * @returns {string|undefined}
 */
export function readLinuxProcessStart(pid) {
	try {
		const ticks = parseLinuxStatStart(
			fs.readFileSync(`/proc/${assertPid(pid)}/stat`, "utf8"),
		);
		const boot = fs
			.readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
			.trim();
		const offset = readBoottimeOffsetTicks();
		// An empty or bound-over boot_id would name every process under a boot
		// no record or tag carries (#3538 review R3-F1): unknown, not a start.
		return ticks === undefined ||
			offset === undefined ||
			!/^[0-9a-f-]{36}$/.test(boot)
			? undefined
			: `${Number(ticks) - offset}@${boot}`;
	} catch {
		return undefined;
	}
}

/** Linux USER_HZ: the unit of `/proc/<pid>/stat` times on every architecture
 *  Node runs on (it is 1024 only on alpha and ia64). */
const USER_HZ = 100;
const NSEC_PER_TICK = 1_000_000_000 / USER_HZ;
const LINUX_DEFAULT_PAGE_SIZE = 4096;

/**
 * This reader's time-namespace boottime offset, in clock ticks: 0 when the
 * kernel has no time namespaces (`/proc/self/timens_offsets` is absent), and
 * undefined when the file cannot be read or parsed, or the offset is not a
 * whole number of ticks. Field 22 is the kernel's rounding of
 * (start + offset), which can only be undone exactly for a whole-tick offset;
 * an off-by-one would read as another process on the same boot.
 *
 * @returns {number|undefined}
 */
function readBoottimeOffsetTicks() {
	let text;
	try {
		text = fs.readFileSync("/proc/self/timens_offsets", "utf8");
	} catch (error) {
		return /** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT"
			? 0
			: undefined;
	}
	const match = /^boottime\s+(-?\d+)\s+(\d+)\s*$/m.exec(String(text));
	if (!match) return undefined;
	const nsec = Number(match[2]);
	if (nsec % NSEC_PER_TICK !== 0) return undefined;
	return Number(match[1]) * USER_HZ + nsec / NSEC_PER_TICK;
}

/**
 * Parse `/proc/<pid>/stat` fields after the parenthesized command name (field 2).
 * The command name may contain spaces or `) `, so counting starts after the LAST ")".
 *
 * @param {string} stat
 * @returns {string[]|undefined}
 */
function parseLinuxStatFields(stat) {
	const text = String(stat ?? "");
	const close = text.lastIndexOf(")");
	if (close < 0) return undefined;
	const tail = text.slice(close + 1).trim();
	return tail.length > 0 ? tail.split(/\s+/) : undefined;
}

/**
 * Field 22 (starttime) of a `/proc/<pid>/stat` line, or undefined. The
 * command name (field 2) is parenthesised and may itself contain ") ", so
 * the fields are counted from the LAST ")".
 *
 * @param {string} stat
 * @returns {string|undefined}
 */
export function parseLinuxStatStart(stat) {
	const fields = parseLinuxStatFields(stat);
	const start = fields?.[19];
	return /^\d+$/.test(start ?? "") ? start : undefined;
}

/**
 * Parse CPU ticks (`utime + stime`), resident set pages (`rss`), and process
 * start ticks (`starttime`) from a Linux `/proc/<pid>/stat` line, or undefined
 * when malformed or missing required non-negative integer fields.
 *
 * @param {string} stat
 * @returns {{ cpuTicks: number, rssPages: number, startTime: string }|undefined}
 */
export function parseLinuxStatUsage(stat) {
	const fields = parseLinuxStatFields(stat);
	if (!fields || fields.length <= 21) return undefined;
	const utimeTicks = parseNonNegativeInt(fields[11]);
	const stimeTicks = parseNonNegativeInt(fields[12]);
	const startTime = fields[19];
	const rssPages = parseNonNegativeInt(fields[21]);
	if (
		utimeTicks === undefined ||
		stimeTicks === undefined ||
		!/^\d+$/.test(startTime ?? "") ||
		rssPages === undefined
	) {
		return undefined;
	}
	return {
		cpuTicks: utimeTicks + stimeTicks,
		rssPages,
		startTime,
	};
}

/**
 * Parse Linux `AT_PAGESZ` (6) and `AT_CLKTCK` (17) from `/proc/self/auxv`,
 * falling back to standard Linux `CLK_TCK=100` and `PAGESIZE=4096` defaults when
 * unreadable or absent.
 *
 * @param {Buffer|Uint8Array} buf
 * @param {string} [arch]
 * @param {boolean} [bigEndian]
 * @returns {{ clkTck: number, pageSize: number }}
 */
export function parseLinuxAuxv(
	buf,
	arch = process.arch,
	bigEndian = os.endianness() === "BE",
) {
	const view = Buffer.isBuffer(buf)
		? buf
		: Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
	const is32Bit =
		arch === "arm" || arch === "ia32" || arch === "mips" || arch === "mipsel";
	const ptrSize = is32Bit ? 4 : 8;
	let clkTck = USER_HZ;
	let pageSize = LINUX_DEFAULT_PAGE_SIZE;
	for (
		let offset = 0;
		offset + ptrSize * 2 <= view.byteLength;
		offset += ptrSize * 2
	) {
		const key =
			ptrSize === 8
				? Number(
						bigEndian
							? view.readBigUInt64BE(offset)
							: view.readBigUInt64LE(offset),
					)
				: bigEndian
					? view.readUInt32BE(offset)
					: view.readUInt32LE(offset);
		if (key === 0) break;
		const value =
			ptrSize === 8
				? Number(
						bigEndian
							? view.readBigUInt64BE(offset + ptrSize)
							: view.readBigUInt64LE(offset + ptrSize),
					)
				: bigEndian
					? view.readUInt32BE(offset + ptrSize)
					: view.readUInt32LE(offset + ptrSize);
		if (key === 6 && Number.isFinite(value) && value > 0) pageSize = value;
		if (key === 17 && Number.isFinite(value) && value > 0) clkTck = value;
	}
	return { clkTck, pageSize };
}

/**
 * Linux: the pid namespace a process lives in (`/proc/<pid>/ns/pid`, e.g.
 * `pid:[4026531836]`), or undefined when it cannot be read. A pid, and a
 * pid named inside an owner tag, only means something within one namespace:
 * a container's pid 1 is not the host's.
 *
 * @param {number} pid
 * @returns {string|undefined}
 */
export function readLinuxPidNamespace(pid) {
	try {
		return fs.readlinkSync(`/proc/${assertPid(pid)}/ns/pid`);
	} catch {
		return undefined;
	}
}

/**
 * Linux: one variable from a process's initial environment, telling a pid
 * that is gone from one whose environment this process may not read
 * (#5985 B2): another user's process, or one that made itself non-dumpable.
 * "ok" carries the value, undefined when the variable is absent.
 *
 * @param {number} pid
 * @param {string} name
 * @returns {{ status: "ok", value: string | undefined } | { status: "gone" } | { status: "unreadable" }}
 */
export function readLinuxEnvironmentVariable(pid, name) {
	let environ;
	try {
		environ = fs.readFileSync(`/proc/${assertPid(pid)}/environ`, "utf8");
	} catch (error) {
		const code = /** @type {NodeJS.ErrnoException} */ (error).code;
		return code === "ENOENT" || code === "ESRCH"
			? { status: "gone" }
			: { status: "unreadable" };
	}
	const prefix = `${name}=`;
	const entry = environ.split("\0").find((item) => item.startsWith(prefix));
	return {
		status: "ok",
		value: entry === undefined ? undefined : entry.slice(prefix.length),
	};
}

/**
 * Linux: the running members of process group `pgid`, read from
 * `/proc/<pid>/stat` with no spawn, so an exit handler may call it (#5985).
 * A zombie is left out: it holds the group's number but runs nothing, and no
 * signal reaches it. A pid whose stat read fails with ENOENT or ESRCH ended
 * mid-walk and is in no group.
 *
 * The walk answers only when it read every entry (#5985 r3): a listing that
 * fails (EMFILE under descriptor exhaustion, EACCES) or any other failed stat
 * read is `ok: false`, never a shorter member list, and never a throw into the
 * exit or signal handler that asked.
 *
 * @param {number} pgid
 * @returns {{ ok: true, members: number[] } | { ok: false, code: string }}
 */
export function readLinuxGroupMembers(pgid) {
	const group = assertPid(pgid);
	const members = [];
	try {
		for (const name of fs.readdirSync("/proc")) {
			if (!/^\d+$/.test(name)) continue;
			let stat;
			try {
				stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
			} catch (error) {
				const code = /** @type {NodeJS.ErrnoException} */ (error).code;
				if (code === "ENOENT" || code === "ESRCH") continue;
				throw error;
			}
			// After the command's closing parenthesis: state, ppid, pgrp.
			const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (Number(pgrp) === group && state !== "Z") members.push(Number(name));
		}
	} catch (error) {
		const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
		return { ok: false, code: code ?? String(error) };
	}
	return { ok: true, members };
}

/**
 * macOS and the BSDs: the query that prints each pid's command line followed
 * by its environment (`ps -E`; the kernel shows it for the caller's own
 * processes only). Read back with `parseEnvironmentVariable`.
 *
 * @param {ReadonlyArray<number>} pids
 * @returns {{ command: string, args: string[] }}
 */
export function buildEnvironmentQuery(pids) {
	return {
		command: posixPsPath(),
		args: [
			"-E",
			"-ww",
			"-p",
			pids.map((pid) => assertPid(pid)).join(","),
			"-o",
			"pid=,command=",
		],
	};
}

/**
 * Read one variable per pid out of `buildEnvironmentQuery` output. `ps -E`
 * joins the arguments and the environment with spaces, so the value is the
 * token after `<name>=`. A pid listed twice is dropped from `values` and
 * reported in `duplicates`: never last-writer-wins, which would let one row
 * forge an owner tag.
 *
 * @param {string} out
 * @param {string} name
 * @returns {{ values: Map<number, string>, duplicates: number[] }}
 */
export function parseEnvironmentVariable(out, name) {
	const values = new Map();
	const seen = new Set();
	const duplicates = new Set();
	const pattern = new RegExp(`(?:^|\\s)${name}=(\\S+)`);
	for (const line of String(out ?? "").split(/\r?\n/)) {
		const row = /^\s*(\d+)\s+(.*)$/.exec(line);
		if (!row) continue;
		const pid = Number(row[1]);
		if (duplicates.has(pid)) continue;
		if (seen.has(pid)) {
			values.delete(pid);
			duplicates.add(pid);
			continue;
		}
		seen.add(pid);
		const value = pattern.exec(row[2]);
		if (value) values.set(pid, value[1]);
	}
	return { values, duplicates: [...duplicates] };
}

/**
 * Parse a non-negative integer token, rejecting anything else. A nonsensical
 * value means the value is UNKNOWN, not zero — a caller reasoning from a
 * fabricated 0 is how the #1857 local-time age bug stayed invisible.
 *
 * @param {string|undefined} raw
 * @returns {number|undefined}
 */
function parseNonNegativeInt(raw) {
	const token = String(raw ?? "").trim();
	if (!/^\d+$/.test(token)) return undefined;
	const value = Number(token);
	return Number.isFinite(value) ? value : undefined;
}

/**
 * Parse a `ps -o time` token: `[[dd-]hh:]mm:ss[.cc]` or total
 * `mm:ss[.cc]` with minutes past 59. Returns undefined for any shape the
 * column did not produce (a `ps` without the column emits the command line
 * where the token was expected).
 *
 * @param {string} raw
 * @returns {number|undefined}
 */
export function cpuTimeMsFromPosixTime(raw) {
	const token = String(raw ?? "").trim();
	const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)(?:\.(\d{1,2}))?$/.exec(
		token,
	);
	if (!match) return undefined;
	const [, daysText, hoursText, minutesText, secondsText, fractionText] = match;
	if (daysText !== undefined && hoursText === undefined) return undefined;
	const days = daysText === undefined ? 0 : Number(daysText);
	const hours = hoursText === undefined ? 0 : Number(hoursText);
	const minutes = Number(minutesText);
	const seconds = Number(secondsText);
	const fraction =
		fractionText === undefined ? 0 : Number(fractionText.padEnd(2, "0")) * 10;
	// Apple's ps prints cumulative CPU as total minutes (`60:00.00`,
	// `125:03.40`), not clock minutes; bound the minute field only when an
	// explicit hour or day component makes it a clock field (`HH:MM:SS`).
	const clockMinutes = hoursText !== undefined || daysText !== undefined;
	if (
		![days, hours, minutes, seconds, fraction].every(Number.isFinite) ||
		(clockMinutes && minutes >= 60) ||
		seconds >= 60
	)
		return undefined;
	return (
		(((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000 + fraction
	);
}

export function ageMsFromPosixEtime(raw) {
	const token = String(raw ?? "").trim();
	if (!/^(?:\d+-)?(?:\d+:)?\d+:\d+$/.test(token)) return undefined;
	let days = 0;
	let rest = token;
	const dash = rest.indexOf("-");
	if (dash >= 0) {
		days = Number(rest.slice(0, dash));
		rest = rest.slice(dash + 1);
	}
	const parts = rest.split(":").map(Number);
	if (parts.some((part) => !Number.isFinite(part))) return undefined;
	const [hours, minutes, seconds] =
		parts.length === 3 ? parts : [0, parts[0], parts[1]];
	return ((days * 24 + hours) * 60 * 60 + minutes * 60 + seconds) * 1000;
}

/**
 * POSIX token pattern per field: every column but the trailing command is a
 * single whitespace-delimited token, and `etime` is not purely numeric.
 *
 * @param {ProcessField} field
 * @returns {string}
 */
function posixTokenPattern(field) {
	const token = FIELD_COLUMNS[field].token;
	if (token === "age") return "(\\S+)";
	if (token === "cputime") return "(\\S+)";
	// `lstart` in the C locale: "Sat Sep 26 09:26:02 2026", five tokens.
	if (token === "lstart")
		return "(\\S+\\s+\\S+\\s+\\d+\\s+\\d+:\\d+:\\d+\\s+\\d+)";
	return "(\\d+)";
}

const LSTART_MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

/**
 * A C-locale, UTC `lstart` token as an ISO-8601 string, or undefined for any
 * other shape. ISO carries no spaces, so it can travel inside an owner tag.
 *
 * @param {string} raw
 * @returns {string|undefined}
 */
export function isoFromLstart(raw) {
	const match =
		/^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(
			String(raw ?? "").trim(),
		);
	if (!match) return undefined;
	const month = LSTART_MONTHS.indexOf(match[1]);
	if (month === -1) return undefined;
	const [day, hours, minutes, seconds, year] = [2, 3, 4, 5, 6].map((i) =>
		Number(match[i]),
	);
	return new Date(
		Date.UTC(year, month, day, hours, minutes, seconds),
	).toISOString();
}

/**
 * Parse a platform listing into rows.
 *
 * Windows CIM emits tab-joined fields, one per requested column. `ps` emits
 * whitespace-aligned columns whose LAST field (`args`) contains spaces, so it
 * is parsed positionally with the tail taken whole.
 *
 * `pid`, `ppid` and `command` are always present on the row at their zero
 * value (`ppid: 0`, `command: ""`) so consumers see one row shape regardless
 * of the projection; every other field appears only when it was requested,
 * and is `undefined` when the platform emitted a value that could not be
 * trusted.
 *
 * @param {string} out
 * @param {boolean} tabSeparated
 * @param {ReadonlyArray<ProcessField>} [fields]
 * @returns {ProcRow[]}
 */
export function parseProcessTable(
	out,
	tabSeparated,
	fields = ALL_PROCESS_FIELDS,
) {
	return parseProcessTableWithCompleteness(out, tabSeparated, fields).rows;
}

/**
 * Same parse plus the count of non-empty lines that looked like table rows
 * but could not be parsed. A malformed table is never complete evidence.
 *
 * Each `tabSeparated` field is base64 and decoded before the command-tail
 * join. A pid seen more than once in one table is dropped, both of its rows,
 * and counted in `duplicates`: never last-writer-wins.
 *
 * @param {string} out
 * @param {boolean} tabSeparated
 * @param {ReadonlyArray<ProcessField>} [fields]
 * @returns {{ rows: ProcRow[], malformed: number, duplicates: number }}
 */
export function parseProcessTableWithCompleteness(
	out,
	tabSeparated,
	fields = ALL_PROCESS_FIELDS,
) {
	const layout = normalizeProcessFields(fields);
	const commandIndex = layout.indexOf("command");
	const positional = tabSeparated
		? null
		: new RegExp(
				`^\\s*${layout
					.filter((field) => field !== "command")
					.map((field) => posixTokenPattern(field))
					.join("\\s+")}${commandIndex === -1 ? "\\s*$" : "\\s+(.*)$"}`,
			);
	const rows = [];
	let malformed = 0;
	for (const line of String(out ?? "").split(/\r?\n/)) {
		if (!line.trim()) continue;
		/** @type {string[]} */
		let parts;
		if (tabSeparated) {
			const split = line
				.split("\t")
				.map((token) => Buffer.from(token, "base64").toString("utf8"));
			if (split.length < layout.length - (commandIndex === -1 ? 0 : 1)) {
				malformed++;
				continue;
			}
			// The command is the tail: it may itself contain tabs.
			parts =
				commandIndex === -1
					? split
					: [
							...split.slice(0, commandIndex),
							split.slice(commandIndex).join("\t"),
						];
		} else {
			const match = positional?.exec(line);
			if (!match) {
				malformed++;
				continue;
			}
			parts = match.slice(1);
		}
		const value = (field) => {
			const at = layout.indexOf(field);
			return at === -1 ? undefined : parts[at];
		};
		const pidText = String(value("pid") ?? "").trim();
		// Windows Win32_Process includes the System Idle Process as a
		// well-formed PID 0 row; it is not a process to track and is not a
		// malformed row. Other non-positive or non-integer pids still are.
		if (pidText === "0") continue;
		const pid = Number(pidText);
		if (!Number.isInteger(pid) || pid <= 0) {
			malformed++;
			continue;
		}
		const ppid = Number(value("ppid"));
		/** @type {ProcRow} */
		const row = {
			pid,
			ppid: Number.isInteger(ppid) && ppid > 0 ? ppid : 0,
			command: value("command") ?? "",
		};
		for (const field of layout) {
			if (field === "pid" || field === "ppid" || field === "command") continue;
			const raw = value(field);
			if (field === "ageMs") {
				row.ageMs = tabSeparated
					? parseNonNegativeInt(raw)
					: ageMsFromPosixEtime(raw ?? "");
			} else if (field === "startedAt") {
				row.startedAt = tabSeparated
					? String(raw ?? "").trim()
					: isoFromLstart(raw ?? "");
			} else if (field === "rssBytes") {
				const kib = parseNonNegativeInt(raw);
				row.rssBytes = tabSeparated || kib === undefined ? kib : kib * 1024;
			} else if (field === "cpuTimeMs") {
				row.cpuTimeMs = tabSeparated
					? parseNonNegativeInt(raw)
					: cpuTimeMsFromPosixTime(raw ?? "");
			} else {
				row[field] = parseNonNegativeInt(raw);
			}
		}
		rows.push(row);
	}
	const counts = new Map();
	for (const row of rows) counts.set(row.pid, (counts.get(row.pid) ?? 0) + 1);
	let duplicates = 0;
	for (const count of counts.values()) if (count > 1) duplicates++;
	return {
		rows: rows.filter((row) => counts.get(row.pid) === 1),
		malformed,
		duplicates,
	};
}

/**
 * Snapshot the process table, for scripts/ — one bounded spawn around
 * `buildProcessQuery` plus `parseProcessTable`.
 *
 * clients/ does NOT call this: it needs the extension's own spawn rails (an
 * unref'd child and piped stdout, a tree-kill-and-verify timeout handler, the
 * degradation ledger), so `clients/process-snapshot.ts` composes the same two
 * halves over `spawnCollectStdoutResult` instead. The QUERY and the PARSE are
 * shared; only the spawn differs, and it differs for a reason.
 *
 * Never rejects. Returns `{ rows, ok }`: `ok` is false when the listing
 * failed, timed out, never spawned, or EXITED NON-ZERO — the last of which
 * used to be ignored (PR #2438 review S5), so a `ps` that printed a partial
 * table and then died read as a complete one. `ok` is the only evidence a
 * caller has that an ABSENCE from the table means anything. Bounded by
 * `timeoutMs` so a hook can never hang a session on a wedged WMI service.
 *
 * The timed-out child is killed through the HELD HANDLE, never by spawning a
 * killer (#234: spawning during teardown aborts libuv on Windows).
 *
 * @param {ReadonlyArray<ProcessField>} [fields]
 * @param {number} [timeoutMs]
 * @param {{ filter?: ProcessFilter, excludeSelfPid?: boolean }} [options]
 * @returns {Promise<{ rows: ProcRow[], ok: boolean }>}
 */
export function snapshotProcesses(
	fields = ALL_PROCESS_FIELDS,
	timeoutMs = DEFAULT_SNAPSHOT_TIMEOUT_MS,
	options = {},
) {
	let query;
	try {
		query = buildProcessQuery(fields, options);
	} catch {
		// An unbuildable query (a Windows-only column asked for on POSIX, an
		// empty filter) is a caller bug, not a runtime outage — but this seam's
		// contract is never to throw at a best-effort caller, so it reports the
		// same not-ok empty table every other failure reports.
		return Promise.resolve({ rows: [], ok: false });
	}
	return new Promise((resolve) => {
		let settled = false;
		const finish = (rows, ok) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ rows, ok });
		};
		let child;
		const timer = setTimeout(() => {
			try {
				child?.kill();
			} catch {
				/* already gone */
			}
			finish([], false);
		}, timeoutMs);
		try {
			child = spawn(query.command, query.args, {
				shell: false,
				windowsHide: true,
				stdio: ["ignore", "pipe", "ignore"],
				env: query.env,
			});
		} catch {
			finish([], false);
			return;
		}
		let out = "";
		child.stdout.on("data", (chunk) => {
			out += chunk.toString();
		});
		child.once("error", () => finish([], false));
		// A non-zero exit (or a signal) means the listing is PARTIAL at best.
		// Whatever it printed is not evidence of what is NOT running, which is
		// exactly the question the orphan predicate asks of it.
		child.once("close", (code, signal) => {
			const parsed = parseProcessTableWithCompleteness(
				out,
				query.tabSeparated,
				query.fields,
			);
			finish(
				parsed.rows,
				code === 0 &&
					!signal &&
					parsed.malformed === 0 &&
					parsed.duplicates === 0,
			);
		});
	});
}

/**
 * Command-line substrings that identify an LSP server process we launch.
 * Deliberately narrow — matching on the distinctive binary/module name, not
 * a generic "node" or "language-server" fragment, so the scan doesn't flag
 * unrelated node processes on a shared CI runner.
 */
export const LSP_PROCESS_MARKERS = [
	"typescript-language-server",
	"ast-grep lsp",
	"ast-grep-lsp",
	"pyright-langserver",
	"vscode-json-languageserver",
];

/**
 * @typedef {{ pid: number, command: string }} ProcessRow
 */

/**
 * True iff `command` looks like one of the LSP servers pi-lens spawns.
 *
 * @param {string} command
 */
export function isLspServerCommand(command) {
	const lower = command.toLowerCase();
	return LSP_PROCESS_MARKERS.some((marker) =>
		lower.includes(marker.toLowerCase()),
	);
}

/**
 * Diff a `before` and `after` process snapshot and return the LSP-server
 * rows that are NEW in `after` (i.e. survived/spawned during the run and are
 * still alive after pi exited — the orphan class #472 fixed). Matches by pid
 * — a row present in both snapshots with the same pid is presumed to be an
 * unrelated pre-existing process, not something this run leaked.
 *
 * @param {ProcessRow[]} before
 * @param {ProcessRow[]} after
 * @returns {ProcessRow[]}
 */
export function diffSurvivingLspProcesses(before, after) {
	const beforePids = new Set(before.map((r) => r.pid));
	return after.filter(
		(row) => !beforePids.has(row.pid) && isLspServerCommand(row.command),
	);
}

/**
 * @typedef {{ rows: ProcessRow[], ok: boolean }} ProcessSnapshot
 */

/**
 * The "no surviving LSP process" assertion (compat-smoke-behavioral.mjs,
 * Layer B assertion 3), extracted so it is unit-testable without spawning a
 * real `ps`/CIM listing.
 *
 * An absence of a row from `after` only means something when BOTH snapshots
 * are known-complete: `snapshotProcesses`'s `ok` is the only evidence of
 * that (see its doc comment). A failed or timed-out listing yields an empty
 * table, which must never read as "no leak" — that is silence, not
 * evidence, and would make a caller-side outage report a false pass
 * (PR #2438 review round 4, F-A).
 *
 * @param {ProcessSnapshot} before
 * @param {ProcessSnapshot} after
 * @returns {{ id: string, pass: boolean, detail: string }}
 */
export function evaluateNoSurvivingLspProcesses(before, after) {
	const id = "no-surviving-lsp-processes";
	if (!before.ok || !after.ok) {
		return {
			id,
			pass: false,
			detail: `process listing unavailable (before.ok=${before.ok}, after.ok=${after.ok}); cannot verify no LSP process survived`,
		};
	}
	const surviving = diffSurvivingLspProcesses(before.rows, after.rows);
	return {
		id,
		pass: surviving.length === 0,
		detail:
			surviving.length === 0
				? "no new LSP-server processes survived pi's exit"
				: `${surviving.length} surviving process(es): ${surviving.map((p) => `pid=${p.pid} ${p.command.slice(0, 80)}`).join("; ")}`,
	};
}
