/**
 * #5997: a damaged `turn-end-findings` record refuses every `--lens-guard`
 * commit, and the remedy it printed ("write the affected files again") could
 * not clear it.
 *
 * The defect: `syncGitGuardRecord` latched `cache_malformed` and returned
 * whenever the session held no blocker and the stored record did not parse, so
 * no clean write ever replaced it (only a newly born blocker did). A record
 * with the mode bits 000 was read as `cache_malformed` too, so the
 * `cache_unreadable` label was unreachable.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary, the gate reached through the `tool_call`
 * hook on a bash `git commit` and the write through `tool_result`. The record
 * is seeded on disk after the session started and before its first prompt, the
 * order a new session meets one.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CacheManager } from "../clients/cache-manager.js";
import { getProjectDataDir } from "../clients/file-utils.js";
import { normalizeLoggedPath } from "../clients/path-utils.js";
import {
	BLOCKING_FILE,
	CLEAN_FILE,
	GATE_BLOCK,
	RAN_MARKER,
	type Received,
	commitAttempt,
	endTurn,
	openGuardedSession,
	seed,
	step,
	toolResults,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import { type PiSession, piSessionFixture } from "./support/pi-session.js";

const fixture = piSessionFixture();

/** One session with up to three round trips, each a real pi turn. */
const CELL_TIMEOUT_MS = 60_000;
const EARLIER_SESSION = "an-earlier-pi-session";
const canChmod = process.platform !== "win32" && process.getuid?.() !== 0;

function cacheFile(proj: string, name: string): string {
	return path.join(getProjectDataDir(proj), "cache", name);
}
const recordFile = (proj: string) => cacheFile(proj, "turn-end-findings.json");
const metaFile = (proj: string) =>
	cacheFile(proj, "turn-end-findings.meta.json");

/** A record that carries a live blocker in `target` for another session. */
function liveBlockerRecord(target: string): Record<string, unknown> {
	const blocker = `${target}: 🔴 STOP — 1 issue(s) must be fixed:\n  L3: Debugger statement`;
	return {
		content: blocker,
		blockerContent: blocker,
		blockingFiles: [target],
		hasBlockers: true,
		affectedFiles: [target],
		sessionId: EARLIER_SESSION,
		projectSeqStart: 0,
		projectSeqEnd: 1,
		fileSeqByPath: {},
		fileContentHashes: {},
		consumed: true,
	};
}

/** Write `data` as the record (fresh meta), then replace its bytes. */
function seedRecord(proj: string, target: string, bytes?: string): string {
	new CacheManager(false).writeCache(
		"turn-end-findings",
		liveBlockerRecord(target),
		proj,
	);
	if (bytes !== undefined) fs.writeFileSync(recordFile(proj), bytes);
	return fs.readFileSync(recordFile(proj), "utf-8");
}

/** Every bash result the model received, in order. */
function bashResults(handle: PiSession): Received[] {
	return toolResults(
		(handle.requests.at(-1) ?? []) as Parameters<typeof toolResults>[0],
		"bash",
	);
}

/** The `record_retired` rows the loaded copy wrote for `proj`. */
async function retiredRows(
	handle: PiSession,
	proj: string,
): Promise<Array<{ by: unknown; basis: unknown }>> {
	const read = await handle.latencyRows();
	expect(read.skipped).toBe(0);
	return read.rows.flatMap((row) => {
		const typed = row as {
			phase?: string;
			filePath?: string;
			metadata?: { by?: unknown; basis?: unknown };
		};
		return typed.phase === "record_retired" &&
			typed.filePath === normalizeLoggedPath(proj)
			? [{ by: typed.metadata?.by, basis: typed.metadata?.basis }]
			: [];
	});
}

/**
 * Every `own-store-unreadable` row the loaded copy wrote, as its `fault`. A
 * row's subject is bounded, so a long fixture path cannot name the cell; the
 * cell counts the rows added since it started (`run`).
 */
async function allFaultRows(handle: PiSession): Promise<unknown[]> {
	const read = await handle.latencyRows();
	expect(read.skipped).toBe(0);
	return read.rows.flatMap((row) => {
		const typed = row as {
			phase?: string;
			metadata?: { kind?: string; fault?: string };
		};
		return typed.phase === "degradation_ledger" &&
			typed.metadata?.kind === "own-store-unreadable"
			? [typed.metadata?.fault]
			: [];
	});
}

/**
 * The cell: a commit while the record is damaged (refused, across a turn
 * end), then a clean write of a file and a second commit.
 */
async function run(
	name: string,
	damage: (proj: string, target: string) => void,
): Promise<{
	handle: PiSession;
	proj: string;
	first: Received;
	last: Received;
	/** The `own-store-unreadable` faults this cell added. */
	faults: () => Promise<unknown[]>;
}> {
	const { proj, target } = seed(fixture.root, name, BLOCKING_FILE);
	const handle = await openGuardedSession(fixture.root, proj, [
		step(commitAttempt(), "committing"),
		endTurn("turn 1 done"),
		step(writeTarget(path.join(proj, "src", "clean.ts"), CLEAN_FILE)),
		step(commitAttempt(), "committing again"),
		endTurn("turn 2 done"),
	]);
	const baseline = (await allFaultRows(handle)).length;
	damage(proj, target);
	await handle.prompt("commit it");
	const first = bashResults(handle).at(-1) ?? { text: "", isError: false };
	await handle.prompt("write a clean file, then commit");
	expect(handle.errors).toEqual([]);
	const last = bashResults(handle).at(-1) ?? { text: "", isError: false };
	return {
		handle,
		proj,
		first,
		last,
		faults: async () => (await allFaultRows(handle)).slice(baseline),
	};
}

const restores: Array<() => void> = [];
afterEach(() => {
	for (const restore of restores.splice(0)) restore();
});

describe("#5997: a damaged turn-end-findings record has an exit", () => {
	// RECURRENCE GUARDED: #5997. The refusal latched `cache_malformed` on every
	// write and told the model to write files again, which changed nothing.
	it.each([
		["truncated", '{"content":"x","hasBlockers":tr', "unparseable"],
		["garbage", "not json \u0000\u0001 {{{", "unparseable"],
		["no content", "", "unparseable"],
	])(
		"%s: refuses, then a clean write replaces it once and the commit runs",
		async (label, bytes, fault) => {
			const { handle, proj, first, last, faults } = await run(
				"replace-" + label.replace(/\W/g, "-"),
				(p, target) => {
					seedRecord(p, target, bytes);
				},
			);
			expect(first.text).toContain(GATE_BLOCK);
			expect(first.text).toContain("(cache_malformed)");
			expect(first.text).not.toContain(RAN_MARKER);
			// The remedy names the exit that works, not "write the affected files".
			expect(first.text).toContain("holds nothing pi-lens can read");
			// The exit: the clean write took the record away, and the commit ran.
			expect(last.text).not.toContain(GATE_BLOCK);
			expect(last.text).toContain(RAN_MARKER);
			expect(fs.existsSync(recordFile(proj))).toBe(false);
			// One row for the damaged file this session, whatever the reads.
			expect(await faults()).toEqual([fault]);
			expect(await retiredRows(handle, proj)).toEqual([
				{ by: "write", basis: "damaged" },
			]);
		},
		CELL_TIMEOUT_MS,
	);

	it.skipIf(!canChmod)(
		"EACCES: reads as cache_unreadable and stays refused, bytes kept",
		async () => {
			let before = "";
			const { proj, first, last, faults } = await run(
				"unreadable",
				(p, target) => {
					before = seedRecord(p, target);
					fs.chmodSync(recordFile(p), 0o000);
					restores.push(() => fs.chmodSync(recordFile(p), 0o600));
				},
			);
			fs.chmodSync(recordFile(proj), 0o600);
			expect(first.text).toContain("(cache_unreadable)");
			expect(first.text).not.toContain("(cache_malformed)");
			// Nothing read it, so nothing replaces it: still refused, file intact.
			expect(last.text).toContain(GATE_BLOCK);
			expect(last.text).toContain("(cache_unreadable)");
			expect(last.text).not.toContain(RAN_MARKER);
			expect(fs.readFileSync(recordFile(proj), "utf-8")).toBe(before);
			expect(await faults()).toEqual(["unreadable"]);
		},
		CELL_TIMEOUT_MS,
	);

	it.each([
		[
			"an object with a wrong-typed field",
			(target: string) =>
				JSON.stringify({ ...liveBlockerRecord(target), sessionId: 7 }),
		],
		["an array", () => "[1,2]"],
		["a number", () => "42"],
	])(
		"wrong shape (%s): parsed, so it may hold a blocker: refused before and after, bytes kept",
		async (label, bytes) => {
			// RECURRENCE GUARDED: #4725 keeps a parsed non-record refused; the exit
			// must not widen to it ("a record that may hold a blocker keeps refusing").
			let before = "";
			const { proj, first, last, faults } = await run(
				"wrong-shape-" + label.replace(/\W/g, "-"),
				(p, target) => {
					before = seedRecord(p, target, bytes(target));
				},
			);
			for (const verdict of [first, last]) {
				expect(verdict.text).toContain(GATE_BLOCK);
				expect(verdict.text).not.toContain(RAN_MARKER);
			}
			expect(first.text).toContain("(cache_malformed)");
			expect(fs.readFileSync(recordFile(proj), "utf-8")).toBe(before);
			// It reads as JSON, so it is not a read fault.
			expect(await faults()).toEqual([]);
		},
		CELL_TIMEOUT_MS,
	);

	it(
		"a readable record that holds a live blocker is not replaced when only its meta does not parse",
		async () => {
			// The control (#5997 brief): the exit is for a record nothing can read,
			// never for one that says it holds a blocker.
			let before = "";
			const { proj, last } = await run("meta-damaged", (p, target) => {
				before = seedRecord(p, target);
				fs.writeFileSync(metaFile(p), '{"timestamp":"2026-');
			});
			expect(last.text).toContain(GATE_BLOCK);
			expect(last.text).not.toContain(RAN_MARKER);
			expect(fs.readFileSync(recordFile(proj), "utf-8")).toBe(before);
		},
		CELL_TIMEOUT_MS,
	);

	it(
		"a bad stamp beside truncated data: refuses, then a clean write replaces it once and the commit runs",
		async () => {
			// RECURRENCE GUARDED: #5997 review r1. The exit reads the data file alone.
			// A rule that required a valid meta would leave a record damaged in both
			// files with no exit.
			const { handle, proj, first, last, faults } = await run(
				"replace-bad-stamp",
				(p, target) => {
					seedRecord(p, target, '{"content":"x","hasBlockers":tr');
					fs.writeFileSync(metaFile(p), '{"timestamp":"not a date"}');
				},
			);
			expect(first.text).toContain(GATE_BLOCK);
			expect(first.text).toContain("(cache_malformed)");
			expect(first.text).not.toContain(RAN_MARKER);
			// The exit: the clean write took the record away, and the commit ran.
			expect(last.text).not.toContain(GATE_BLOCK);
			expect(last.text).toContain(RAN_MARKER);
			expect(fs.existsSync(recordFile(proj))).toBe(false);
			expect(await faults()).toEqual(["unparseable"]);
			expect(await retiredRows(handle, proj)).toEqual([
				{ by: "write", basis: "damaged" },
			]);
		},
		CELL_TIMEOUT_MS,
	);
});
