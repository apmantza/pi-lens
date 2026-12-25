/**
 * Tests for scripts/lib/process-scan.mjs — the LSP-marker matching used by
 * scripts/compat-smoke-behavioral.mjs (#476, Layer B assertion 3: zero
 * surviving LSP-server processes after pi exits, the #472 orphan class), and
 * the one platform process listing both that script and
 * scripts/prune-agent-worktrees.mjs now share (PR #2438 review round 3, F2).
 */

import * as fs from "node:fs";
import fsModule from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { cimField, cimRow } from "../support/cim-row.js";
import { withPlatform } from "../support/platform-stub.js";
import {
	ageMsFromPosixEtime,
	buildProcessQuery,
	diffSurvivingLspProcesses,
	escapeWqlLikeValue,
	escapeWqlStringValue,
	evaluateNoSurvivingLspProcesses,
	isLspServerCommand,
	isoFromLstart,
	normalizeProcessFields,
	parseLinuxAuxv,
	parseLinuxStatStart,
	parseEnvironmentVariable,
	parseLinuxStatUsage,
	parseProcessTable,
	cpuTimeMsFromPosixTime,
	parseProcessTableWithCompleteness,
	posixPsPath,
	readLinuxProcessStart,
	snapshotProcesses,
	windowsExe,
	ALL_PROCESS_FIELDS,
	LSP_PROCESS_MARKERS,
} from "../../scripts/lib/process-scan.mjs";

/**
 * Both branches of `buildProcessQuery` ship — the Windows one to every user
 * on Windows, the POSIX one to every user on Linux/macOS — and neither CI
 * runner covers both. The seam reads `process.platform` live for exactly this
 * reason, so the tests drive it.
 */
describe("LSP_PROCESS_MARKERS", () => {
	it("is a non-empty array of distinctive command fragments", () => {
		expect(Array.isArray(LSP_PROCESS_MARKERS)).toBe(true);
		expect(LSP_PROCESS_MARKERS.length).toBeGreaterThan(0);
	});
});

describe("isLspServerCommand", () => {
	it("matches typescript-language-server command lines", () => {
		expect(
			isLspServerCommand(
				"/usr/local/bin/node /usr/local/lib/node_modules/typescript-language-server/lib/cli.mjs --stdio",
			),
		).toBe(true);
	});

	it("matches ast-grep lsp invocations", () => {
		expect(
			isLspServerCommand("ast-grep lsp --sgconfig /tmp/sgconfig-1234.yml"),
		).toBe(true);
	});

	it("is case-insensitive (Windows command lines often differ in case)", () => {
		expect(
			isLspServerCommand(
				"C:\\Windows\\node.exe TYPESCRIPT-LANGUAGE-SERVER\\lib\\cli.mjs",
			),
		).toBe(true);
	});

	it("does not match an unrelated node process", () => {
		expect(
			isLspServerCommand("/usr/local/bin/node /home/user/app/server.js"),
		).toBe(false);
	});

	it("does not match a bare 'node' or 'language-server' fragment alone", () => {
		expect(isLspServerCommand("node --version")).toBe(false);
		expect(isLspServerCommand("some-other-language-server --stdio")).toBe(
			false,
		);
	});
});

describe("diffSurvivingLspProcesses", () => {
	it("returns LSP rows present in after but not before (new + still alive)", () => {
		const before = [{ pid: 100, command: "bash" }];
		const after = [
			{ pid: 100, command: "bash" },
			{
				pid: 200,
				command: "node .../typescript-language-server/cli.mjs --stdio",
			},
		];
		const surviving = diffSurvivingLspProcesses(before, after);
		expect(surviving).toEqual([
			{
				pid: 200,
				command: "node .../typescript-language-server/cli.mjs --stdio",
			},
		]);
	});

	it("excludes a pid present in both snapshots even if it looks like an LSP server", () => {
		// A pre-existing LSP server on the runner (unrelated to this run) must not
		// be misattributed as something this run leaked.
		const before = [
			{ pid: 200, command: "node .../typescript-language-server/cli.mjs" },
		];
		const after = [
			{ pid: 200, command: "node .../typescript-language-server/cli.mjs" },
		];
		expect(diffSurvivingLspProcesses(before, after)).toEqual([]);
	});

	it("excludes new non-LSP processes", () => {
		const before: Array<{ pid: number; command: string }> = [];
		const after = [{ pid: 300, command: "npm install" }];
		expect(diffSurvivingLspProcesses(before, after)).toEqual([]);
	});

	it("returns [] when nothing survived", () => {
		expect(diffSurvivingLspProcesses([], [])).toEqual([]);
	});
});

describe("evaluateNoSurvivingLspProcesses", () => {
	// PR #2438 review round 4, F-A: a failed/timed-out listing must never
	// read as "no leak" just because its (empty) table diffed clean.
	it("fails when the before-listing did not complete, even with an empty after diff", () => {
		const result = evaluateNoSurvivingLspProcesses(
			{ rows: [], ok: false },
			{ rows: [{ pid: 1, command: "bash" }], ok: true },
		);
		expect(result.pass).toBe(false);
		expect(result.detail).toMatch(/before\.ok=false/);
	});

	it("fails when the after-listing did not complete, even though it reported no rows", () => {
		// The exact shape of reviewer probe C2/C3: a live leaked LSP process
		// exists, but the after-listing times out and reports [] — an
		// unverified table must not be read as proof nothing survived.
		const result = evaluateNoSurvivingLspProcesses(
			{ rows: [], ok: true },
			{ rows: [], ok: false },
		);
		expect(result.pass).toBe(false);
		expect(result.id).toBe("no-surviving-lsp-processes");
		expect(result.detail).toMatch(/after\.ok=false/);
	});

	it("passes when both listings completed and nothing new survived", () => {
		const result = evaluateNoSurvivingLspProcesses(
			{ rows: [{ pid: 1, command: "bash" }], ok: true },
			{ rows: [{ pid: 1, command: "bash" }], ok: true },
		);
		expect(result.pass).toBe(true);
	});

	it("fails when both listings completed and a new LSP process survived", () => {
		const result = evaluateNoSurvivingLspProcesses(
			{ rows: [], ok: true },
			{
				rows: [
					{ pid: 2, command: "node .../typescript-language-server/cli.mjs" },
				],
				ok: true,
			},
		);
		expect(result.pass).toBe(false);
		expect(result.detail).toContain("pid=2");
	});
});

// ---------------------------------------------------------------------------
// The shared platform listing (PR #2438 review round 3, F2)
// ---------------------------------------------------------------------------
//
// scripts/prune-agent-worktrees.mjs and scripts/compat-smoke-behavioral.mjs
// each carried their own windowsExe + snapshotProcesses pair, differing only
// in which columns they asked for — so the exit-code hardening review S5 added
// to one never reached the other. These pin the single implementation.

describe("normalizeProcessFields", () => {
	it("always includes pid, whatever the caller asked for", () => {
		expect(normalizeProcessFields(["command"])).toEqual(["pid", "command"]);
		expect(normalizeProcessFields([])).toEqual(["pid"]);
	});

	it("returns fields in the canonical order, not the caller's", () => {
		expect(normalizeProcessFields(["command", "ppid", "pid"])).toEqual([
			"pid",
			"ppid",
			"command",
		]);
	});

	it("defaults to the full projection and drops unknown names", () => {
		expect(normalizeProcessFields(undefined)).toEqual([...ALL_PROCESS_FIELDS]);
		expect(normalizeProcessFields(null)).toEqual([...ALL_PROCESS_FIELDS]);
		expect(normalizeProcessFields(["pid", "elapsed" as never])).toEqual([
			"pid",
		]);
	});
});

describe("windowsExe", () => {
	it("resolves through System32 rather than PATH", () => {
		// The sweep spawns this interpreter to decide what to KILL; a bare
		// `powershell.exe` is resolvable through a PATH the caller controls.
		const resolved = windowsExe("WindowsPowerShell\\v1.0\\powershell.exe");
		expect(resolved).toContain("System32");
		expect(resolved.endsWith("powershell.exe")).toBe(true);
	});
});

describe("posixPsPath", () => {
	it("always resolves an ABSOLUTE ps, never a bare PATH-resolved name", async () => {
		// The listing decides what the sweep KILLS, so it must not resolve
		// through a PATH a caller can shadow — mirrors windowsExe's reasoning
		// (PR #2438 review round 4, F-D). #2443 adopted the reaper's stricter
		// form: /bin/ps, then /usr/bin/ps, and /bin/ps as the fail-closed
		// default, so a host with neither fails the spawn instead of silently
		// running whatever `ps` a PATH entry points at.
		const fs = await import("node:fs");
		const resolved = posixPsPath();
		expect(resolved.startsWith("/")).toBe(true);
		if (fs.existsSync("/bin/ps")) {
			expect(resolved).toBe("/bin/ps");
		} else {
			expect(["/bin/ps", "/usr/bin/ps"]).toContain(resolved);
		}
	});
});

describe("buildProcessQuery (#2443: the one composed platform listing)", () => {
	it("projects only the requested Windows columns, tab-joined", () => {
		const query = withPlatform("win32", () =>
			buildProcessQuery(["pid", "command"]),
		);
		expect(query.tabSeparated).toBe(true);
		expect(query.command.toLowerCase()).toContain("powershell.exe");
		const script = query.args.at(-1) ?? "";
		expect(script).toContain("SELECT ProcessId,CommandLine FROM");
		// Never the unprojected form: measured ~570ms vs ~316ms on the #2435 box.
		expect(script).not.toContain("SELECT * ");
		expect(script).not.toContain("ParentProcessId");
	});

	it("asks ps for the same projection with header-suppressed columns", () => {
		const query = withPlatform("linux", () =>
			buildProcessQuery(["command", "ppid", "pid"]),
		);
		expect(query.tabSeparated).toBe(false);
		expect(query.args).toEqual(["-eo", "pid=,ppid=,args="]);
		expect(query.serverSideFiltered).toBe(false);
	});

	it("computes the Windows age IN PowerShell, never from a local-time tick", () => {
		// #1857: CreationDate.Ticks is the LOCAL-time representation, so an age
		// differenced in JS was wrong by the host's UTC offset. The delta has to
		// be taken on one side of the boundary.
		const script =
			withPlatform("win32", () =>
				buildProcessQuery(["pid", "ageMs", "command"]),
			).args.at(-1) ?? "";
		expect(script).toContain("SELECT ProcessId,CreationDate,CommandLine FROM");
		expect(script).toContain("TotalMilliseconds");
		expect(script).toContain("-is [datetime]");
		expect(script).not.toContain("Ticks");
	});

	it("filters server-side by pid on both platforms", () => {
		const win = withPlatform("win32", () =>
			buildProcessQuery(["pid", "command"], {
				filter: { column: "ProcessId", op: "eq", values: [11, 22] },
			}),
		);
		expect(win.serverSideFiltered).toBe(true);
		expect(win.args.at(-1)).toContain("WHERE ProcessId=11 OR ProcessId=22");

		const posix = withPlatform("darwin", () =>
			buildProcessQuery(["pid", "command"], {
				filter: { column: "ProcessId", op: "eq", values: [11, 22] },
			}),
		);
		expect(posix.serverSideFiltered).toBe(true);
		expect(posix.args).toEqual(["-p", "11,22", "-o", "pid=,args="]);
	});

	it("reports an image-name filter as NOT applied on POSIX", () => {
		// ps has no server-side name filter, so the caller holds the whole table
		// and must narrow it itself. Saying so is the point: a caller that read
		// the rows as pre-filtered would kill unrelated processes.
		const posix = withPlatform("linux", () =>
			buildProcessQuery(["pid", "command"], {
				filter: { column: "Name", op: "eq", values: ["node"] },
			}),
		);
		expect(posix.serverSideFiltered).toBe(false);
		expect(posix.args).toEqual(["-eo", "pid=,args="]);
	});

	const decodedQuery = (script: string): string =>
		Buffer.from(
			/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script)?.[1] ?? "",
			"base64",
		).toString("utf8");

	// Recurrence: a filter value was written inside the double-quoted query
	// string of the PowerShell program, which expands what it holds.
	it("keeps a string filter value out of the PowerShell program", () => {
		const value = "/tmp/a$(b) \u201dc `d";
		const script =
			withPlatform("win32", () =>
				buildProcessQuery(["pid"], {
					filter: { column: "CommandLine", op: "like", values: [value] },
				}),
			).args.at(-1) ?? "";
		expect(script).not.toContain("/tmp/a");
		expect(decodedQuery(script)).toContain(value);
	});

	it("escapes WQL string and LIKE values, and rejects a non-pid pid", () => {
		expect(escapeWqlStringValue("o'brien.exe")).toBe("o''brien.exe");
		expect(escapeWqlLikeValue("a%b_c'd")).toBe("a[%]b[_]c''d");
		const script =
			withPlatform("win32", () =>
				buildProcessQuery(["pid"], {
					filter: {
						column: "CommandLine",
						op: "like",
						values: ["C:\\marker'%x"],
					},
					excludeSelfPid: true,
				}),
			).args.at(-1) ?? "";
		expect(decodedQuery(script)).toContain(
			"CommandLine LIKE '%C:\\marker''[%]x%'",
		);
		expect(script).toContain("$_.ProcessId -ne $PID");

		expect(() =>
			withPlatform("win32", () =>
				buildProcessQuery(["pid"], {
					filter: {
						column: "ProcessId",
						op: "eq",
						values: ["1 OR 1=1" as unknown as number],
					},
				}),
			),
		).toThrow(/invalid pid/);
	});

	it("throws rather than silently dropping a Windows-only column on POSIX", () => {
		// A ps invocation with an unknown column prints usage to stderr and
		// exits with an EMPTY table, which reads exactly like "no such process".
		expect(() =>
			withPlatform("linux", () => buildProcessQuery(["pid", "cpuKernel100ns"])),
		).toThrow(/no POSIX ps column/);
	});

	it("projects POSIX RSS and cumulative CPU time on macOS (#6358 slice 5)", () => {
		const query = withPlatform("darwin", () =>
			buildProcessQuery(["pid", "rssBytes", "cpuTimeMs", "startedAt"], {
				filter: { column: "ProcessId", op: "eq", values: [111] },
			}),
		);
		expect(query.args).toEqual(["-p", "111", "-o", "pid=,rss=,time=,lstart="]);
		expect(query.env).toMatchObject({ LC_ALL: "C", TZ: "UTC0" });
	});
});

describe("process start times (#3538)", () => {
	it("macOS asks ps for lstart in the C locale and UTC, so every reader prints one process the same way", () => {
		const query = withPlatform("darwin", () =>
			buildProcessQuery(["pid", "startedAt", "command"], {
				filter: { column: "ProcessId", op: "eq", values: [7] },
			}),
		);
		expect(query.args).toEqual(["-p", "7", "-o", "pid=,lstart=,args="]);
		expect(query.env).toMatchObject({ LC_ALL: "C", TZ: "UTC0" });
	});

	it("a query without a start time keeps the caller's environment", () => {
		const query = withPlatform("darwin", () =>
			buildProcessQuery(["pid", "command"]),
		);
		expect(query.env).toBeUndefined();
	});

	it("Linux never takes a start time from ps: procps derives lstart from a boot time that moves with the clock", () => {
		expect(() =>
			withPlatform("linux", () => buildProcessQuery(["pid", "startedAt"])),
		).toThrow(/read from \/proc/);
	});

	it("Windows emits CreationDate in UTC, ISO-8601, so starts compare across zones and order", () => {
		const query = withPlatform("win32", () =>
			buildProcessQuery(["pid", "startedAt"]),
		);
		const script = query.args[query.args.length - 1];
		expect(script).toContain(
			"$st = if ($_.CreationDate -is [datetime]) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }; ",
		);
		expect(script).toContain(
			'"$([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]($_.ProcessId))))`t$([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]($st))))"',
		);
	});

	it("parses a C-locale lstart row into an ISO start", () => {
		const rows = parseProcessTable(
			"  4242 Sat Sep  6 09:26:02 2026 /usr/bin/node x.js\n",
			false,
			["pid", "startedAt", "command"],
		);
		expect(rows).toEqual([
			{
				pid: 4242,
				ppid: 0,
				command: "/usr/bin/node x.js",
				startedAt: "2026-09-06T09:26:02.000Z",
			},
		]);
	});

	it('counts /proc stat fields from the LAST paren, so a command name holding ") R 1 2" cannot shift the start (#3538 review F4)', () => {
		const tail = Array.from({ length: 50 }, (_, i) => String(i + 3)).join(" ");
		// Fields 3.. are 3, 4, 5, ...: field 22 (starttime) reads "22".
		expect(parseLinuxStatStart(`4242 (x) R 1 2 3 4) ${tail}`)).toBe("22");
		expect(parseLinuxStatStart(`4242 (plain) ${tail}`)).toBe("22");
		expect(parseLinuxStatStart("4242 no-parens")).toBeUndefined();
	});

	it("parses utime+stime ticks, rss pages, and starttime from /proc/<pid>/stat", () => {
		const tail = Array.from({ length: 50 }, (_, i) => String(i + 3)).join(" ");
		// fields[11]=14 (utime), fields[12]=15 (stime), fields[19]=22 (start), fields[21]=24 (rss)
		expect(parseLinuxStatUsage(`4242 (x) R 1) ${tail}`)).toEqual({
			cpuTicks: 29,
			rssPages: 24,
			startTime: "22",
		});
		expect(parseLinuxStatUsage("4242 no-parens")).toBeUndefined();
		expect(parseLinuxStatUsage("4242 (node) S 1 2 3")).toBeUndefined();
	});

	it("parses AT_PAGESZ and AT_CLKTCK from ELF auxv buffers (32/64-bit, LE/BE) with safe defaults", () => {
		const be32 = Buffer.alloc(24);
		be32.writeUInt32BE(6, 0);
		be32.writeUInt32BE(65_536, 4);
		be32.writeUInt32BE(17, 8);
		be32.writeUInt32BE(250, 12);
		be32.writeUInt32BE(0, 16);
		be32.writeUInt32BE(0, 20);
		expect(parseLinuxAuxv(be32, "arm", true)).toEqual({
			clkTck: 250,
			pageSize: 65_536,
		});
		expect(parseLinuxAuxv(Buffer.alloc(0), "x64", false)).toEqual({
			clkTck: 100,
			pageSize: 4096,
		});
	});

	it("reads an lstart it cannot parse as unknown, never as a start", () => {
		expect(isoFromLstart("Sat Foo  6 09:26:02 2026")).toBeUndefined();
		expect(isoFromLstart("6 Sept 2026")).toBeUndefined();
	});

	it.skipIf(process.platform !== "linux")(
		// lane: Unit tests (ubuntu); the reader is /proc itself.
		"reads this process's start from /proc as the kernel's tick count, and nothing for a pid that is gone",
		() => {
			const stat = fs.readFileSync("/proc/self/stat", "utf8");
			const boot = fs
				.readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
				.trim();
			expect(readLinuxProcessStart(process.pid)).toBe(
				`${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}@${boot}`,
			);
			expect(readLinuxProcessStart(2 ** 22 + 1)).toBeUndefined();
		},
	);

	it("reads a start whose boot id is empty or malformed as unknown, never as a start of another boot (#3538 review R3-F1)", () => {
		// A reader whose boot_id is bound over (an empty file) or substituted
		// would otherwise name every process under a boot no tag or record
		// carries, and a live owner would read as dead.
		// After "S", fields 4.. read 3, 4, 5, ...: field 22 (starttime) is "21".
		const tail = Array.from({ length: 50 }, (_, i) => String(i + 3)).join(" ");
		const real = fsModule.readFileSync;
		let boot = "";
		const spy = vi
			.spyOn(fsModule, "readFileSync")
			.mockImplementation(((
				file: fs.PathOrFileDescriptor,
				...rest: unknown[]
			) =>
				file === "/proc/4242/stat"
					? `4242 (x) S ${tail}`
					: file === "/proc/sys/kernel/random/boot_id"
						? boot
						: (real as (...args: unknown[]) => unknown)(
								file,
								...rest,
							)) as typeof real);
		try {
			for (const bad of [
				"",
				"\n",
				"not-a-boot-id\n",
				"0B1C2D3E-4F50-4617-8293-A4B5C6D7E8F9\n",
			]) {
				boot = bad;
				expect(
					readLinuxProcessStart(4242),
					JSON.stringify(bad),
				).toBeUndefined();
			}
			boot = "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9\n";
			expect(readLinuxProcessStart(4242)).toBe(
				"21@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9",
			);
		} finally {
			spy.mockRestore();
		}
	});

	// #3538 review R4-F1: the kernel adds the READER's time-namespace boottime
	// offset to field 22, so one process reads as different ticks to readers
	// in different time namespaces, and a live owner looked like a reused pid.
	// `offsets` stands for /proc/self/timens_offsets: a string is its text,
	// an Error is what reading it throws.
	const BOOT = "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9";
	function startUnder(shownTicks: number, offsets: string | Error) {
		const fields = Array.from({ length: 50 }, (_, i) =>
			i === 18 ? String(shownTicks) : "0",
		);
		const real = fsModule.readFileSync;
		const spy = vi.spyOn(fsModule, "readFileSync").mockImplementation(((
			file: fs.PathOrFileDescriptor,
			...rest: unknown[]
		) => {
			if (file === "/proc/4242/stat") return `4242 (x) S ${fields.join(" ")}`;
			if (file === "/proc/sys/kernel/random/boot_id") return `${BOOT}\n`;
			if (file === "/proc/self/timens_offsets") {
				if (offsets instanceof Error) throw offsets;
				return offsets;
			}
			return (real as (...args: unknown[]) => unknown)(file, ...rest);
		}) as typeof real);
		try {
			return readLinuxProcessStart(4242);
		} finally {
			spy.mockRestore();
		}
	}
	const enoent = () =>
		Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });

	it("subtracts this reader's time-namespace boottime offset, so every reader names one start (#3538 review R4-F1)", () => {
		const offsets = (sec: number, nsec = 0) =>
			`monotonic           0         0\nboottime   ${sec} ${nsec}\n`;
		// No time namespaces (an older kernel): the ticks as shown.
		expect(startUnder(1852456, enoent())).toBe(`1852456@${BOOT}`);
		// The root time namespace.
		expect(startUnder(1852456, offsets(0))).toBe(`1852456@${BOOT}`);
		// `unshare --time --boottime 100000`: the same process, measured.
		expect(startUnder(11852456, offsets(100000))).toBe(`1852456@${BOOT}`);
		// A negative offset, in whole ticks (USER_HZ 100: 10 ms each).
		expect(startUnder(1852356, offsets(-1))).toBe(`1852456@${BOOT}`);
		expect(startUnder(1852457, offsets(0, 10_000_000))).toBe(`1852456@${BOOT}`);
	});

	it("reads a start as unknown when this reader's offsets are unreadable, malformed, or not whole ticks (#3538 review R4-F1)", () => {
		for (const offsets of [
			"garbage\n",
			"monotonic 0 0\n",
			"boottime x 0\n",
			// A fraction of a tick: the kernel's rounding of (start + offset)
			// cannot be undone exactly, and an off-by-one reads as a reuse.
			"monotonic 0 0\nboottime 100000 5000000\n",
			Object.assign(new Error("EACCES: permission denied"), {
				code: "EACCES",
			}),
		]) {
			expect(startUnder(11852456, offsets), String(offsets)).toBeUndefined();
		}
	});
});

describe("parseProcessTable: the extended projections (#2443)", () => {
	it("reads a POSIX RSS and cumulative CPU time row into bytes and ms (#6358 slice 5)", () => {
		const rows = parseProcessTable(
			"  111  2048  14:27.26 Sat Sep 26 09:26:02 2026 /usr/bin/node x.js\n",
			false,
			["pid", "rssBytes", "cpuTimeMs", "startedAt", "command"],
		);
		expect(rows).toEqual([
			{
				pid: 111,
				ppid: 0,
				command: "/usr/bin/node x.js",
				rssBytes: 2048 * 1024,
				cpuTimeMs: (14 * 60 + 27) * 1000 + 260,
				startedAt: "2026-09-26T09:26:02.000Z",
			},
		]);
	});

	it("parses macOS centisecond and multi-unit cumulative CPU time shapes, rejecting malformed tokens", () => {
		const parse = (token: string) =>
			parseProcessTable(
				`  111  1024  ${token} Sat Sep 26 09:26:02 2026 node\n`,
				false,
				["pid", "rssBytes", "cpuTimeMs", "startedAt", "command"],
			)[0]?.cpuTimeMs;
		expect(parse("0:00.02")).toBe(20);
		expect(parse("1:01:02")).toBe((3600 + 60 + 2) * 1000);
		expect(parse("1-02:03:04.07")).toBe(
			(((24 + 2) * 60 + 3) * 60 + 4) * 1000 + 70,
		);
		expect(parse("not-a-time")).toBeUndefined();
		expect(parse("1:99")).toBeUndefined();
		expect(parse("1:60:00")).toBeUndefined();
		expect(parse("1-02:60:04.07")).toBeUndefined();
		expect(parse("125:60.00")).toBeUndefined();
		// Days without hours is not a ps shape ('days-HH:MM:SS' requires hours).
		expect(parse("1-02:03")).toBeUndefined();
	});

	it("reads total minutes past 60:00 from the macOS cumulative ps time shape (#6406 r5)", () => {
		// Apple's ps prints cumulative CPU as total minutes:seconds.centiseconds
		// (adv_cmds/ps/print.c), so the minute field is not a clock minute.
		expect(cpuTimeMsFromPosixTime("60:00.00")).toBe(3_600_000);
		expect(cpuTimeMsFromPosixTime("125:03.40")).toBe(7_503_400);
		// A corpus-shaped row through the production parse path: a busy server
		// past an hour must stay measured, not drop its sample.
		const rows = parseProcessTable(
			"  111     1  2048 125:03.40 Sun Dec 20 08:35:19 2026     /usr/bin/node server.js\n",
			false,
			["pid", "ppid", "rssBytes", "cpuTimeMs", "startedAt", "command"],
		);
		expect(rows).toEqual([
			{
				pid: 111,
				ppid: 1,
				command: "/usr/bin/node server.js",
				rssBytes: 2048 * 1024,
				cpuTimeMs: 7_503_400,
				startedAt: "2026-12-20T08:35:19.000Z",
			},
		]);
	});

	it("reads the Windows CPU/RSS row the resource sampler asks for", () => {
		const rows = parseProcessTable(
			cimRow([111, 4096, 10000000, 50000000, "2026-08-30T00:00:00Z"]),
			true,
			["pid", "rssBytes", "cpuKernel100ns", "cpuUser100ns", "startedAt"],
		);
		expect(rows).toEqual([
			{
				pid: 111,
				ppid: 0,
				command: "",
				rssBytes: 4096,
				cpuKernel100ns: 10_000_000,
				cpuUser100ns: 50_000_000,
				startedAt: "2026-08-30T00:00:00Z",
			},
		]);
	});

	it("reads an UNKNOWN age as undefined, never as zero", () => {
		// A zero age reads as "just spawned" and the spawn-grace guard spares
		// the process forever; undefined routes it to the unknownAge bucket.
		const windows = parseProcessTable(cimRow([111, 7, "", "node x"]), true, [
			"pid",
			"ppid",
			"ageMs",
			"command",
		]);
		expect(windows).toEqual([
			{ pid: 111, ppid: 7, ageMs: undefined, command: "node x" },
		]);

		const posix = parseProcessTable("  111     7 01:02:03 node x", false, [
			"pid",
			"ppid",
			"ageMs",
			"command",
		]);
		expect(posix[0]?.ageMs).toBe(ageMsFromPosixEtime("01:02:03"));
	});
});

describe("the recorded macOS ps corpus (#6358 slice 5)", () => {
	const invocation = JSON.parse(
		fs.readFileSync(
			new URL(
				"../fixtures/process-snapshot/macos-ps/darwin-ps-invocation.json",
				import.meta.url,
			),
			"utf8",
		),
	) as {
		platform: string;
		command: string;
		args: string[];
		fields: Parameters<typeof buildProcessQuery>[0];
	};
	const raw = fs.readFileSync(
		new URL(
			"../fixtures/process-snapshot/macos-ps/darwin-ps-raw.txt",
			import.meta.url,
		),
		"utf8",
	);

	it("matches the darwin ps invocation and parses every row with complete usage fields", () => {
		const query = withPlatform("darwin", () =>
			buildProcessQuery(invocation.fields),
		);
		expect(invocation.platform).toBe("darwin");
		expect(query.command).toBe(invocation.command);
		expect(query.args).toEqual(invocation.args);
		expect(query.fields).toEqual(invocation.fields);
		const parsed = parseProcessTableWithCompleteness(
			raw,
			query.tabSeparated,
			query.fields,
		);
		expect(parsed.malformed).toBe(0);
		expect(parsed.duplicates).toBe(0);
		expect(parsed.rows).toHaveLength(460);
		for (const row of parsed.rows) {
			expect(Number.isFinite(row.rssBytes), `pid ${row.pid} rss`).toBe(true);
			expect(row.rssBytes).toBeGreaterThan(0);
			expect(Number.isFinite(row.cpuTimeMs), `pid ${row.pid} time`).toBe(true);
			expect(row.cpuTimeMs).toBeGreaterThanOrEqual(0);
			expect(row.startedAt, `pid ${row.pid} startedAt`).toMatch(
				/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/,
			);
		}
		expect(parsed.rows.find((row) => row.pid === 1)).toEqual({
			pid: 1,
			ppid: 0,
			command: "/sbin/launchd",
			rssBytes: 17552 * 1024,
			cpuTimeMs: 5900,
			startedAt: "2026-12-20T08:35:19.000Z",
		});
	});
});

describe("parseProcessTable", () => {
	it("parses the Windows CIM tab-joined layout, command lines with tabs included", () => {
		const rows = parseProcessTable(
			[
				cimRow([
					1234,
					5678,
					"node C:\\repo\\tests\\fixtures\\fake-lsp-server.mjs",
				]),
				cimRow([4, 0, "System"]),
				"", // trailing blank line
			].join("\n"),
			true,
		);
		expect(rows).toEqual([
			{
				pid: 1234,
				ppid: 5678,
				command: "node C:\\repo\\tests\\fixtures\\fake-lsp-server.mjs",
			},
			{ pid: 4, ppid: 0, command: "System" },
		]);
	});

	it("parses the POSIX `ps -eo pid,ppid,args` layout, keeping spaces in args", () => {
		const rows = parseProcessTable(
			[
				"  1234  5678 node /repo/tests/fixtures/fake-lsp-server.mjs --port 0",
			].join("\n"),
			false,
		);
		expect(rows).toEqual([
			{
				pid: 1234,
				ppid: 5678,
				command: "node /repo/tests/fixtures/fake-lsp-server.mjs --port 0",
			},
		]);
	});

	it("drops unparseable lines rather than inventing pid 0 or NaN", () => {
		// A row with a bogus pid that survived here would be handed to
		// process.kill.
		expect(
			parseProcessTable(
				["header line", "", cimRow(["not-a-pid", "x", "y"])].join("\n"),
				true,
			),
		).toEqual([]);
		expect(parseProcessTable("", true)).toEqual([]);
	});

	it("parses the two-column projection compat-smoke asks for", () => {
		// No ppid column at all: the command must still be taken whole, and the
		// absent field must read 0 rather than swallowing the command's head.
		expect(
			parseProcessTable(cimRow([1234, "node /repo/x.mjs --port 0"]), true, [
				"pid",
				"command",
			]),
		).toEqual([{ pid: 1234, ppid: 0, command: "node /repo/x.mjs --port 0" }]);
		expect(
			parseProcessTable("  1234 node /repo/x.mjs --port 0", false, [
				"pid",
				"command",
			]),
		).toEqual([{ pid: 1234, ppid: 0, command: "node /repo/x.mjs --port 0" }]);
	});

	it("keeps one row shape regardless of the projection", () => {
		for (const row of parseProcessTable(cimRow([1234, "node x"]), true, [
			"pid",
			"command",
		])) {
			expect(Object.keys(row).sort()).toEqual(["command", "pid", "ppid"]);
		}
	});

	it("skips a real Windows System Idle PID 0 row without counting it malformed", () => {
		// Rows shaped like Get-CimInstance Win32_Process under the full Windows
		// projection: PID 0 carries empty CreationDate and CommandLine.
		const full = [
			"pid",
			"ppid",
			"ageMs",
			"rssBytes",
			"cpuKernel100ns",
			"cpuUser100ns",
			"startedAt",
			"command",
		] as const;
		const sample = [
			cimRow([0, 0, "", 0, 0, 0, "", ""]),
			cimRow([4, 0, "", 73728, 100, 200, "", "System"]),
			cimRow([
				1234,
				4,
				8358000,
				40960,
				300,
				400,
				"2026-12-20T04:00:00.0000000Z",
				"C:\\Windows\\System32\\node.exe a.js",
			]),
		].join("\r\n");
		const parsed = parseProcessTableWithCompleteness(sample, true, full);
		expect(parsed.malformed).toBe(0);
		expect(parsed.rows.map((row) => row.pid)).toEqual([4, 1234]);
		expect(parsed.rows[1]).toMatchObject({
			pid: 1234,
			ppid: 4,
			ageMs: 8358000,
			rssBytes: 40960,
			cpuKernel100ns: 300,
			cpuUser100ns: 400,
			startedAt: "2026-12-20T04:00:00.0000000Z",
			command: "C:\\Windows\\System32\\node.exe a.js",
		});
	});

	it("still counts a truncated PID 0 row, an empty pid, a negative pid and a non-integer pid as malformed", () => {
		const full = [
			"pid",
			"ppid",
			"ageMs",
			"rssBytes",
			"cpuKernel100ns",
			"cpuUser100ns",
			"startedAt",
			"command",
		] as const;
		expect(
			parseProcessTableWithCompleteness(cimRow(["0", "0"]), true, full)
				.malformed,
		).toBe(1);
		expect(
			parseProcessTableWithCompleteness(
				cimRow(["", "0", "", "0", "0", "0", "", ""]),
				true,
				full,
			).malformed,
		).toBe(1);
		expect(
			parseProcessTableWithCompleteness(
				cimRow([-1, 0, "", 0, 0, 0, "", "cmd"]),
				true,
				full,
			).malformed,
		).toBe(1);
		expect(
			parseProcessTableWithCompleteness(
				cimRow(["1.5", 0, "", 0, 0, 0, "", "cmd"]),
				true,
				full,
			).malformed,
		).toBe(1);
	});
});

describe("process-table row encoding (#6405 B14)", () => {
	it("emits every Windows CIM field as base64, so no value can start a row", () => {
		const query = withPlatform("win32", () =>
			buildProcessQuery(["pid", "ppid", "command"]),
		);
		const script = query.args.at(-1) ?? "";
		expect(script.match(/Convert\]::ToBase64String\(/g)).toHaveLength(3);
		expect(script).toContain(
			"[Text.Encoding]::UTF8.GetBytes([string]($_.ProcessId))",
		);
		expect(script).not.toContain('"$($_.');
	});

	it("keeps a multi-line Windows command line inside one row", () => {
		const out = cimRow([111, 7, "node forged\n222\t7\tspoof"]);
		const parsed = parseProcessTableWithCompleteness(out, true, [
			"pid",
			"ppid",
			"command",
		]);
		expect(parsed).toEqual({
			rows: [
				{
					pid: 111,
					ppid: 7,
					command: "node forged\n222\t7\tspoof",
				},
			],
			malformed: 0,
			duplicates: 0,
		});
	});

	it("drops both rows of a duplicated pid, including a padded-base64 alias", () => {
		const out = [
			cimRow([111, 7, "node real.js"]),
			cimRow([222, 7, "node other.js"]),
			`${cimField(111)}=\t${cimField(7)}\t${cimField("node forged.js")}`,
		].join("\r\n");
		const parsed = parseProcessTableWithCompleteness(out, true, [
			"pid",
			"ppid",
			"command",
		]);
		expect(parsed.duplicates).toBe(1);
		expect(parsed.rows.map((row) => row.pid)).toEqual([222]);
	});

	it("drops both rows of a duplicated pid in the POSIX ps layout", () => {
		const out = [
			"  111     7 node real.js",
			"  222     7 node other.js",
			"  111   999 node forged.js",
		].join("\n");
		const parsed = parseProcessTableWithCompleteness(out, false, [
			"pid",
			"ppid",
			"command",
		]);
		expect(parsed.duplicates).toBe(1);
		expect(parsed.rows.map((row) => row.pid)).toEqual([222]);
	});
});

describe("parseEnvironmentVariable", () => {
	it("drops a duplicated pid instead of last-writer-wins", () => {
		const out = [
			"  7 /usr/bin/node x.js PI_LENS_OWNER=5:100@0b1c2d3e-4f50-4617-8193-a4b5c6d7e8f9",
			"  8 /usr/bin/node y.js PI_LENS_OWNER=9:200@0b1c2d3e-4f50-4617-8193-a4b5c6d7e8f9",
			"  7 /usr/bin/node forged.js PI_LENS_OWNER=6:300@0b1c2d3e-4f50-4617-8193-a4b5c6d7e8f9",
		].join("\n");
		expect(parseEnvironmentVariable(out, "PI_LENS_OWNER")).toEqual({
			values: new Map([[8, "9:200@0b1c2d3e-4f50-4617-8193-a4b5c6d7e8f9"]]),
			duplicates: [7],
		});
	});
});

describe("snapshotProcesses", () => {
	it("lists this process, with a usable parent pid and command line", async () => {
		const { rows, ok } = await snapshotProcesses();
		expect(ok, "the platform listing must exit 0").toBe(true);
		const self = rows.find((row) => row.pid === process.pid);
		expect(
			self,
			`pid ${process.pid} missing from a ${rows.length}-row listing`,
		).toBeTruthy();
		expect(self?.ppid).toBeGreaterThan(0);
		expect(self?.command.length).toBeGreaterThan(0);
	}, 30_000);

	it("honors the projection: no ppid asked for, no ppid reported", async () => {
		// The axis F2 is about. A shared listing that ignored `fields` would
		// still make both callers pass while quietly costing compat-smoke a
		// column it never wanted.
		const { rows, ok } = await snapshotProcesses(["pid", "command"]);
		expect(ok).toBe(true);
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every((row) => row.ppid === 0)).toBe(true);
		expect(rows.some((row) => row.command.length > 0)).toBe(true);
	}, 30_000);

	it("reports not-ok rather than an empty table when the listing cannot finish", async () => {
		// `ok: false` is the only evidence a caller has that an ABSENCE from
		// the table means nothing — the orphan predicate reads absence as
		// "parent exited".
		const { rows, ok } = await snapshotProcesses(ALL_PROCESS_FIELDS, 1);
		expect(ok).toBe(false);
		expect(rows).toEqual([]);
	}, 30_000);
});

describe("the pgid column (#5985: a group judged by its members)", () => {
	// Recurrence: a group whose leader is gone is found only through its
	// members' pgid, and Windows has no process groups. A Windows query that
	// dropped the column silently would answer "no members", and the reaper
	// would read that as a group already gone.
	it("asks ps for pgid and parses it as an integer", () => {
		const query = withPlatform("linux", () =>
			buildProcessQuery(["pid", "pgid"]),
		);
		expect(query.args).toEqual(["-eo", "pid=,pgid="]);
		expect(
			parseProcessTable("  12    10\n  13    13\n", false, ["pid", "pgid"]),
		).toEqual([
			{ pid: 12, ppid: 0, command: "", pgid: 10 },
			{ pid: 13, ppid: 0, command: "", pgid: 13 },
		]);
	});

	it("refuses a Windows query that names it, never drops it", () => {
		expect(() =>
			withPlatform("win32", () => buildProcessQuery(["pid", "pgid"])),
		).toThrow("process query: pgid has no Windows CIM column");
	});
});
