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

import { afterEach, describe, expect, it, vi } from "vitest";
import { setPlatform } from "../support/platform-stub.js";

const h = vi.hoisted(() => ({
	namespaces: new Map<number, string | undefined>(),
	environ: new Map<number, string>(),
	collected: { stdout: "", status: "ok" as string },
}));

vi.mock("../../scripts/lib/process-scan.mjs", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../scripts/lib/process-scan.mjs")
	>()),
	readLinuxPidNamespace: (pid: number) =>
		pid === process.pid ? "pid:[own]" : h.namespaces.get(pid),
	readLinuxEnvironmentVariable: (pid: number) =>
		h.environ.has(pid)
			? { status: "ok", value: h.environ.get(pid) }
			: { status: "gone" },
}));

vi.mock("../../clients/child-unref.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/child-unref.js")>()),
	spawnCollectStdoutResult: async () => ({ ...h.collected }),
}));

const { judgeGroupOwner, parseOwnerTag, readOwnerTags } =
	await import("../../clients/process-snapshot.js");

const realPlatform = process.platform;
afterEach(() => {
	setPlatform(realPlatform);
	h.namespaces.clear();
	h.environ.clear();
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
