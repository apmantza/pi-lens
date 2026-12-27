/**
 * #3539 review round 1 — how an owner tag is read and parsed.
 *
 * The POSIX orphan backstop reaps a process whose owner tag
 * (`PI_LENS_OWNER=<pid>:<start>`) names a dead incarnation. Three ways a
 * read could make a live owner look dead, each pinned here through the seam
 * the tag read goes through (`scripts/lib/process-scan.mjs`, and the spawn
 * collector for macOS), so every platform's branch runs on every host:
 *
 * - F1: a process in another pid namespace carries a pid that names some
 *   other process here. It must read as untagged, never as a dead owner.
 * - a tag of a longer shape than this code writes (say a later
 *   `pid:start:namespace`) must not parse as a tag whose start never
 *   matches.
 * - F5: macOS `ps -E -p` exits non-zero when a requested pid is gone; that
 *   is a clean answer for that pid, not a failed read of the rest.
 */

import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { setPlatform } from "../support/platform-stub.js";

type EnvironRead =
	| { status: "ok"; value: string | undefined }
	| { status: "gone" }
	| { status: "unreadable" };

const h = vi.hoisted(() => ({
	namespaces: new Map<number, string | undefined>(),
	environ: new Map<number, string>(),
	/** Per-pid ordered answers for successive reads; empty falls through to `environ`. */
	environSequence: new Map<number, EnvironRead[]>(),
	collected: { stdout: "", status: "ok" as string },
}));

vi.mock("../../scripts/lib/process-scan.mjs", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../scripts/lib/process-scan.mjs")
	>()),
	readLinuxPidNamespace: (pid: number) =>
		h.namespaces.has(pid)
			? h.namespaces.get(pid)
			: pid === process.pid
				? "pid:[own]"
				: undefined,
	readLinuxEnvironmentVariable: (pid: number) => {
		const next = h.environSequence.get(pid)?.shift();
		if (next) return next;
		return h.environ.has(pid)
			? { status: "ok", value: h.environ.get(pid) }
			: { status: "gone" };
	},
}));

vi.mock("../../clients/child-unref.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/child-unref.js")>()),
	spawnCollectStdoutResult: async () => ({ ...h.collected }),
}));

const {
	judgeGroupOwner,
	judgeLinuxGroup,
	parseOwnerTag,
	readLinuxOwnerTags,
	readOwnerTags,
} = await import("../../clients/process-snapshot.js");

const realPlatform = process.platform;
afterEach(() => {
	vi.restoreAllMocks();
	setPlatform(realPlatform);
	h.namespaces.clear();
	h.environ.clear();
	h.environSequence.clear();
	h.collected = { stdout: "", status: "ok" };
});

describe("parseOwnerTag", () => {
	it("reads the two start shapes this code writes", () => {
		expect(
			parseOwnerTag("12:34567@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9"),
		).toEqual({
			pid: 12,
			start: "34567@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9",
		});
		expect(parseOwnerTag("12:2026-09-26T09:26:02.000Z")).toEqual({
			pid: 12,
			start: "2026-09-26T09:26:02.000Z",
		});
	});

	it("reads a longer tag as no tag, never as a tag whose start cannot match", () => {
		expect(
			parseOwnerTag(
				"12:34567@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9:pid:[4026531836]",
			),
		).toBeUndefined();
		// Ticks without their boot could name a process from an earlier boot.
		expect(parseOwnerTag("12:34567")).toBeUndefined();
		expect(parseOwnerTag("12:not-a-start")).toBeUndefined();
	});

	it("reads pid 0 as no owner", () => {
		// A well-formed start, so only the pid can refuse it (#3538 review R3-F2).
		expect(
			parseOwnerTag("0:34567@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9"),
		).toBeUndefined();
	});
});

describe("readOwnerTags on Linux: the pid namespace (F1)", () => {
	it("returns the tag of a process in this pid namespace", async () => {
		setPlatform("linux");
		h.namespaces.set(7, "pid:[own]");
		h.environ.set(7, "5:100@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9");

		const { tags } = await readOwnerTags([7], { timeoutMs: 1_000 });

		expect(tags.get(7)).toEqual({
			pid: 5,
			start: "100@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9",
		});
	});

	it("returns no tag for a process in another pid namespace", async () => {
		setPlatform("linux");
		h.namespaces.set(7, "pid:[container]");
		// A valid tag, so only the namespace can refuse it (#3538 review R3-F2).
		h.environ.set(7, "5:100@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9");

		const { tags } = await readOwnerTags([7], { timeoutMs: 1_000 });

		expect(tags.has(7)).toBe(false);
	});

	it("returns no tag when the namespace cannot be read", async () => {
		setPlatform("linux");
		h.environ.set(7, "5:100@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9");

		const { tags } = await readOwnerTags([7], { timeoutMs: 1_000 });

		expect(tags.has(7)).toBe(false);
	});
});

describe("readOwnerTags on macOS: ps -E (F5)", () => {
	const row = "  7 /usr/bin/node x.js PI_LENS_OWNER=5:2026-09-26T09:26:02.000Z";

	it("a pid that vanished (ps exits non-zero) is a clean answer, not a failed read", async () => {
		setPlatform("darwin");
		h.collected = { stdout: `${row}\n`, status: "exit-error" };

		const result = await readOwnerTags([7, 8], { timeoutMs: 1_000 });

		expect(result.status).toBe("ok");
		expect(result.tags.get(7)).toEqual({
			pid: 5,
			start: "2026-09-26T09:26:02.000Z",
		});
	});

	it("a timed-out query is still reported as one", async () => {
		setPlatform("darwin");
		h.collected = { stdout: "", status: "timeout" };

		const result = await readOwnerTags([7], { timeoutMs: 1_000 });

		expect(result.status).toBe("timeout");
	});

	it("drops a duplicated pid's tag and reports that pid unreadable, so the group is held", async () => {
		setPlatform("darwin");
		h.collected = {
			stdout: [
				"  7 /usr/bin/node x.js PI_LENS_OWNER=5:2026-09-26T09:26:02.000Z",
				"  7 /usr/bin/node forged.js PI_LENS_OWNER=6:2026-09-26T09:26:02.000Z",
				"  8 /usr/bin/node y.js PI_LENS_OWNER=5:2026-09-26T09:26:02.000Z",
			].join("\n"),
			status: "ok",
		};

		const result = await readOwnerTags([7, 8], { timeoutMs: 1_000 });

		expect(result.tags.has(7)).toBe(false);
		expect(result.unreadable).toEqual([7]);
		expect(
			judgeGroupOwner(
				{
					members: [7],
					tags: result.tags,
					unreadable: result.unreadable ?? [],
				},
				{ pid: 5, start: "2026-09-26T09:26:02.000Z" },
				1,
			),
		).toBe("unconfirmed");
	});
});

// #5985: the one verdict every group signal past a dead leader takes. Each
// case names the kill it prevents.
describe("judgeGroupOwner", () => {
	const owner = { pid: 5, start: "100@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9" };
	const tagged = new Map([[7, owner]]);

	it("owns a group a member of which carries the owner's tag", () => {
		expect(
			judgeGroupOwner(
				{ members: [7, 8], tags: tagged, unreadable: [8] },
				owner,
				1,
			),
		).toBe("owned");
	});

	// F3/M22: a tag naming the owner's pid under another start is another
	// incarnation's group.
	it("reads a tag with the owner's pid and another start as foreign", () => {
		const other = new Map([
			[7, { pid: 5, start: "200@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9" }],
		]);
		expect(
			judgeGroupOwner({ members: [7], tags: other, unreadable: [] }, owner, 1),
		).toBe("foreign");
	});

	// F2: the judge inside the group would SIGKILL itself with it.
	it("reads a group the judging process belongs to as foreign, tag or not", () => {
		expect(
			judgeGroupOwner(
				{ members: [7, 1], tags: tagged, unreadable: [] },
				owner,
				1,
			),
		).toBe("foreign");
	});

	// B2: an unreadable member may be the owner's, so the group is not
	// foreign; it is unconfirmed and its record is kept.
	it("reads a group with an unreadable member and no proof as unconfirmed", () => {
		expect(
			judgeGroupOwner(
				{ members: [8, 9], tags: new Map(), unreadable: [9] },
				owner,
				1,
			),
		).toBe("unconfirmed");
		expect(
			judgeGroupOwner(
				{ members: [8], tags: new Map(), unreadable: [] },
				owner,
				1,
			),
		).toBe("foreign");
	});
});

// #5985 r3: the /proc walk under every Linux group verdict, run against this
// process's own group (it runs at least this process). A walk that cannot
// answer reads as unconfirmed: no signal, the record kept. Plain cases with
// an in-body skip, so the body lint sees the record read back (#4597).
describe("judgeLinuxGroup", () => {
	const owner = { pid: 5, start: "100@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9" };
	const ownGroup = (): number => {
		const stat = fs.readFileSync("/proc/self/stat", "utf8");
		return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
	};
	const errno = (code: string) =>
		Object.assign(new Error(`${code}: test`), { code });
	const realReadFile = fs.readFileSync;
	/** Fail every `/proc/<pid>/stat` read `which` names with `code`. */
	const failStat = (code: string, which: (pid: number) => boolean) =>
		vi.spyOn(fs, "readFileSync").mockImplementation(((
			file: fs.PathOrFileDescriptor,
			...rest: unknown[]
		) => {
			const match =
				typeof file === "string" ? /^\/proc\/(\d+)\/stat$/.exec(file) : null;
			if (match && which(Number(match[1]))) throw errno(code);
			return (realReadFile as (...args: unknown[]) => unknown)(file, ...rest);
		}) as typeof fs.readFileSync);

	// Recurrence (PRRT_kwDORt8rec7CRuIi): readdirSync('/proc') threw out of
	// the runner's exit listener and the exit and signal handlers.
	it("reads a group whose /proc listing fails as unconfirmed, and records it once", (ctx) => {
		if (process.platform !== "linux") return ctx.skip("reads /proc");
		resetDegradationLedger();
		const group = ownGroup();
		const realList = fs.readdirSync;
		vi.spyOn(fs, "readdirSync").mockImplementation(((
			target: fs.PathLike,
			...rest: unknown[]
		) => {
			if (target === "/proc") throw errno("EMFILE");
			return (realList as (...args: unknown[]) => unknown)(target, ...rest);
		}) as typeof fs.readdirSync);

		expect({
			first: judgeLinuxGroup(group, owner),
			second: judgeLinuxGroup(group, owner),
			records: getDegradationSummary()
				.filter((row) => row.kind === "process-group-walk-failed")
				.map((row) => [row.kind, row.count]),
		}).toEqual({
			first: "unconfirmed",
			second: "unconfirmed",
			records: [["process-group-walk-failed", 1]],
		});
	});

	// Recurrence (#5985 r3 class sweep): the walk skipped a member whose stat
	// read failed for any reason, so an unreadable member read as no member
	// and the group as someone else's or empty.
	it("reads a member whose stat cannot be read as unconfirmed", (ctx) => {
		if (process.platform !== "linux") return ctx.skip("reads /proc");
		const group = ownGroup();
		failStat("EACCES", (pid) => pid === process.pid);
		expect(judgeLinuxGroup(group, owner)).toBe("unconfirmed");
	});

	// The allowlist's other side: a process that ended mid-walk runs nothing
	// and is in no group, so a group of only such members is empty.
	it("reads members that ended mid-walk as no members", (ctx) => {
		if (process.platform !== "linux") return ctx.skip("reads /proc");
		const group = ownGroup();
		failStat("ENOENT", () => true);
		expect(judgeLinuxGroup(group, owner)).toBe("empty");
	});

	// Recurrence (#4909): a member can exit between the /proc member walk and
	// its owner-tag read — the fast ladder's SIGTERM kills the group while the
	// 1.5s escalation is about to run. The gone member is no longer in the
	// group; it must not turn the emptied group into a foreign one and refuse
	// the escalation signal.
	it("reads a group whose members vanished before the tag read as empty, not foreign", (ctx) => {
		if (process.platform !== "linux") return ctx.skip("reads /proc");
		expect(judgeLinuxGroup(ownGroup(), owner)).toBe("empty");
	});

	// F2 arm 1: the process exits after its environment was read, before the
	// namespace read. A second environment read answers gone, so the vanished
	// member drops out and the group is empty.
	it("reads a member gone between the environment and namespace reads as empty", (ctx) => {
		if (process.platform !== "linux") return ctx.skip("reads /proc");
		const tag = "5:100@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9";
		h.environSequence.set(7, [
			{ status: "ok", value: tag },
			{ status: "gone" },
		]);
		const read = readLinuxOwnerTags([7]);
		expect({
			tags: read.tags.has(7),
			gone: read.gone,
			unreadable: read.unreadable,
		}).toEqual({ tags: false, gone: [7], unreadable: [] });

		h.namespaces.set(process.pid, undefined);
		h.environSequence.set(process.pid, [
			{ status: "ok", value: tag },
			{ status: "gone" },
		]);
		expect(judgeLinuxGroup(ownGroup(), owner)).toBe("empty");
	});

	// F2 arm 2: the namespace read fails while the process stays alive (the
	// second environment read still answers ok). It is unreadable, not gone,
	// so the group is unconfirmed and never refused as foreign.
	it("reads a member whose namespace read fails while it lives as unconfirmed", (ctx) => {
		if (process.platform !== "linux") return ctx.skip("reads /proc");
		const tag = "5:100@0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9";
		h.environSequence.set(7, [
			{ status: "ok", value: tag },
			{ status: "ok", value: tag },
		]);
		const read = readLinuxOwnerTags([7]);
		expect({
			tags: read.tags.has(7),
			gone: read.gone,
			unreadable: read.unreadable,
		}).toEqual({ tags: false, gone: [], unreadable: [7] });
		expect(
			judgeGroupOwner(
				{ members: [7], tags: read.tags, unreadable: read.unreadable },
				owner,
				1,
			),
		).toBe("unconfirmed");
	});

	// V1 (#5985 r2 verify): with this process's start unreadable its children
	// carry no tag, so a running group past a dead leader proves nothing.
	it("reads a running group as unconfirmed when this process's start is unknown", (ctx) => {
		if (process.platform !== "linux") return ctx.skip("reads /proc");
		expect(judgeLinuxGroup(ownGroup(), undefined)).toBe("unconfirmed");
	});
});
