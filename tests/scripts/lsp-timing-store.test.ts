// Recurrence (#6475 step 9): no run kept its timings, so nothing could show that
// several nights agree, and an unanswered edit must never be stored as a time.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	changedOutput,
	disagreements,
	foldNight,
	formatList,
	KEEP_NIGHTS,
	readStore,
	reportNight,
	samplesFromLog,
	STORE_PATH,
	storeChanged,
} from "../../scripts/lib/lsp-timing-store.mjs";

const editLine = (over: Record<string, unknown> = {}) =>
	`LSP_EDIT_TIMING ${JSON.stringify({
		cell: "warm-clean",
		wholeMs: 900,
		serverId: "yaml",
		serverMs: 1700,
		outcome: "answered",
		waitMs: 1500,
		ceilingMs: 2500,
		serverVersion: "1.0",
		platform: "linux",
		...over,
	})}`;
const day = (n: number) =>
	new Date(Date.UTC(2027, 0, n)).toISOString().slice(0, 10);
const nights = (...logs: string[]) =>
	logs.reduce(
		(store, log, i) => foldNight(store, samplesFromLog(log), day(i + 1)),
		{ schema: 1, rows: [] as never[] } as ReturnType<typeof foldNight>,
	);

describe("stored nightly timings (#6475)", () => {
	it("counts consecutive agreeing nights, and one disagreeing night lists nothing", () => {
		const [two] = disagreements(
			nights(editLine(), editLine({ serverMs: 1900 })),
		);
		expect(two).toMatchObject({
			verdict: "too short",
			nights: 2,
			measured: 2000,
		});
		expect(
			disagreements(nights(editLine(), editLine({ serverMs: 900 }))),
		).toEqual([]);
		// A night the row was not measured breaks the run of nights.
		const gap = foldNight(
			nights(editLine()),
			samplesFromLog(editLine()),
			day(3),
		);
		expect(disagreements(gap)[0]?.nights).toBe(1);
	});

	it("starts again for a changed server version, and counts one for none", () => {
		const changed = disagreements(
			nights(editLine(), editLine({ serverVersion: "2.0" })),
		);
		expect(changed.map((row) => [row.version, row.nights])).toEqual([
			["1.0", 1],
			["2.0", 1],
		]);
		const unnamed = editLine({ serverVersion: null });
		expect(disagreements(nights(unnamed, unnamed))[0]?.nights).toBe(1);
	});

	it("never stores an unanswered try as a time", () => {
		const log = editLine({ outcome: "silent", serverMs: 1500 });
		expect(samplesFromLog(log)).toEqual([
			expect.objectContaining({ noAnswerMs: 1500 }),
		]);
		expect(samplesFromLog(log)[0]).not.toHaveProperty("ms");
		const list = disagreements(nights(log, log));
		expect(list[0]).toMatchObject({ verdict: "too short", measured: null });
		expect(formatList(list)[0]).toContain("no answer within 1500 ms");
		// Recurrence (#6475 F1): a wait that got no answer was listed as "too
		// short", which reads as a measured time. It names only what came back.
		expect(formatList(list)[0]).toContain(
			"wait 1500 ms: no answer within 1500 ms",
		);
		// A try that gave up early, or was cut by the edit limit, says nothing.
		expect(
			disagreements(nights(editLine({ outcome: "silent", serverMs: 30 }))),
		).toEqual([]);
		expect(
			disagreements(
				nights(editLine({ outcome: "cut_off", serverMs: 2500, waitMs: 6000 })),
			),
		).toEqual([]);
	});

	it("makes a sample only of an answer or of a wait that got none", () => {
		for (const outcome of ["silent", "cut_off"])
			expect(samplesFromLog(editLine({ outcome }))).toEqual([
				expect.objectContaining({ noAnswerMs: 1700 }),
			]);
		for (const outcome of ["unreadable", "died", "deferred", undefined])
			expect(samplesFromLog(editLine({ outcome }))).toEqual([]);
		expect(samplesFromLog(editLine({ serverMs: undefined }))).toEqual([]);
	});

	// CodeRabbit on #6886: the unanswered sample replaced the answered one.
	it.each([
		["answered then silent", [3500, 30], "too short"],
		["silent then answered", [30, 3500], "too short"],
	])("keeps both kinds of one night: %s", (_name, [first, second], verdict) => {
		const lines = [first, second].map((serverMs) =>
			editLine({
				serverMs,
				waitMs: 3000,
				outcome: serverMs === 30 ? "silent" : "answered",
			}),
		);
		const store = nights(lines.join("\n"));
		expect(store.rows[0].nights).toEqual([
			{ day: day(1), ms: 3500, noAnswerMs: 30 },
		]);
		expect(disagreements(store)[0]?.verdict).toBe(verdict);
	});

	it("keeps the longest of two samples of one kind", () => {
		const two = [editLine(), editLine({ serverMs: 1900 })];
		for (const log of [two, [...two].reverse()])
			expect(nights(log.join("\n")).rows[0].nights).toEqual([
				{ day: day(1), ms: 1900 },
			]);
	});

	it("judges the raw time, and rounds it only to show it", () => {
		expect(
			disagreements(nights(editLine({ serverMs: 1700, waitMs: 1800 }))),
		).toEqual([]);
		expect(
			disagreements(nights(editLine({ serverMs: 1801, waitMs: 1800 })))[0],
		).toMatchObject({ verdict: "too short", measured: 2000 });
	});

	// An unanswered wait longer than every answer bounds how short a wait can be.
	it("does not call a wait long below a wait that got no answer", () => {
		const log = [
			editLine({ serverMs: 100, waitMs: 6000 }),
			editLine({ serverMs: 3100, waitMs: 6000, outcome: "silent" }),
		].join("\n");
		expect(disagreements(nights(log))).toEqual([]);
	});

	it("names both kinds of evidence when both count", () => {
		const silent = editLine({ outcome: "silent", serverMs: 2500 });
		const [line] = formatList(disagreements(nights(editLine(), silent)));
		expect(line).toContain("measured <= 2000 ms, no answer within 2500 ms");
		// An early give-up is no evidence that the wait is too short.
		const early = editLine({ outcome: "silent", serverMs: 30 });
		expect(
			formatList(disagreements(nights([editLine(), early].join("\n"))))[0],
		).not.toContain("no answer");
	});

	// CodeRabbit on #6886: a night with no sample dropped the seeded history.
	it("says the store changed when it differs from HEAD's", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-timings-"));
		try {
			const git = () => "old\n";
			expect(storeChanged({ root: dir, git })).toBe(false);
			fs.mkdirSync(path.join(dir, "scripts/data"), { recursive: true });
			fs.writeFileSync(path.join(dir, STORE_PATH), "old\n");
			expect(storeChanged({ root: dir, git })).toBe(false);
			fs.writeFileSync(path.join(dir, STORE_PATH), "seeded\n");
			expect(storeChanged({ root: dir, git })).toBe(true);
			expect(changedOutput(true, { root: dir, git })).toBe("changed=true\n");
			expect(changedOutput(false, { root: dir, git })).toBe("changed=false\n");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads no sample from a record without a judged server", () => {
		expect(
			samplesFromLog(
				'LSP_EDIT_TIMING {"fixture":"yaml","cell":"edit","wholeMs":10,"primaryMs":10}',
			),
		).toEqual([]);
	});

	it("lists a much too long wait and says when the edit limit hides the value", () => {
		const long = editLine({ serverMs: 100, waitMs: 6000 });
		const [line] = formatList(disagreements(nights(long, long)));
		expect(line).toContain("wait 6000 ms much too long, measured <= 500 ms");
		expect(line).toContain("2 night(s), agreed; above the 2500 ms edit limit");
		const short = formatList(disagreements(nights(editLine())))[0];
		expect(short).not.toContain("edit limit");
	});

	// Recurrence (#6475 F2): gopls reports its version as a 3159-character JSON
	// build blob, stored in every row key and printed whole in the step summary.
	it("keeps the Version of a JSON build blob, and the raw text of any other", () => {
		const versionOf = (serverVersion: string) =>
			samplesFromLog(editLine({ serverVersion }))[0]?.version;
		expect(
			versionOf(JSON.stringify({ Version: "v0.16.1", GoVersion: "go1.24" })),
		).toBe("v0.16.1");
		// Not valid JSON, no Version, or a Version that is not text: the raw text.
		for (const raw of [
			'{"Version": v0.16.1',
			'{"GoVersion":"go1.24"}',
			'{"Version":7}',
		])
			expect(versionOf(raw)).toBe(raw);
		expect(versionOf("1.0")).toBe("1.0");
	});

	it("reads an observed dirty tail as its own cell", () => {
		const tail = {
			evidence: "observed",
			fixture: "dart",
			launch: "dart",
			loadMode: "idle",
			sampleConfig: "dirty-edit-tail-idle-n1-v2",
			expectedN: 1,
			n: 1,
			attempted: 1,
			samplesMs: [1700],
			p50: 1700,
			p99: 1700,
			max: 1700,
			inconclusiveReason: null,
			editShape: "shifts-seeded-text",
			serverName: "dart",
			serverVersion: "1",
			serverId: "dart",
			waitMs: 1500,
			platform: "linux",
		};
		const log = `LSP_DIRTY_TAIL ${JSON.stringify(tail)}`;
		expect(samplesFromLog(log)).toEqual([
			expect.objectContaining({
				cell: "dirty-tail:shifts-seeded-text",
				ms: 1700,
			}),
		]);
		// An unconfirmed tail has no percentile, and one whose owner was not
		// resolved has no server or wait: none is a row.
		for (const over of [
			{ evidence: "inconclusive", p99: null, inconclusiveReason: "x" },
			{ serverId: undefined },
			{ waitMs: undefined },
		]) {
			const line = JSON.stringify({ ...tail, ...over });
			expect(samplesFromLog(`LSP_DIRTY_TAIL ${line}`)).toEqual([]);
		}
	});

	it("drops the oldest night past the bound, and a row no longer measured", () => {
		const logs = Array.from({ length: KEEP_NIGHTS + 1 }, () => editLine());
		logs[0] = [logs[0], editLine({ serverVersion: "old" })].join("\n");
		const store = nights(...logs);
		expect(store.rows.map((row) => row.version)).toEqual(["1.0"]);
		expect(store.rows[0].nights).toHaveLength(KEEP_NIGHTS);
		expect(store.rows[0].nights[0].day).toBe(day(2));
	});

	it("reads a missing, cut or old file as an empty store with one line", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-timings-"));
		try {
			const file = path.join(dir, "store.json");
			for (const content of [
				null,
				'{"schema":1,"rows":[{"server',
				'{"rows":[]}',
				'{"schema":1,"rows":[{"server":"yaml"}]}',
			]) {
				if (content !== null) fs.writeFileSync(file, content);
				const lines: string[] = [];
				expect(readStore(file, (line: string) => lines.push(line))).toEqual({
					schema: 1,
					rows: [],
				});
				expect(lines).toHaveLength(1);
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes only when asked, and lists only this run's rows for the local nightly", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-timings-"));
		try {
			const file = path.join(dir, "store.json");
			const log = () => {};
			const text = [editLine(), editLine({ serverId: "lua" })].join("\n");
			reportNight({ text, file, day: day(1), write: true, log });
			const stored = fs.readFileSync(file, "utf8");
			const local = reportNight({
				text: editLine(),
				file,
				day: day(2),
				ownOnly: true,
				log,
			});
			expect(local.list.map((row) => [row.server, row.nights])).toEqual([
				["yaml", 2],
			]);
			expect(fs.readFileSync(file, "utf8")).toBe(stored);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	// Recurrence (#6475 F3): the store was one line, so each night's diff on the
	// refresh PR replaced all of it.
	it("writes one row per line, and an old one-line store still reads", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-timings-"));
		try {
			const file = path.join(dir, "store.json");
			const log = () => {};
			const text = [editLine(), editLine({ serverId: "lua" })].join("\n");
			reportNight({ text, file, day: day(1), write: true, log });
			const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
			expect(lines).toHaveLength(4);
			expect(lines[0]).toBe('{"schema":1,"rows":[');
			expect(lines[3]).toBe("]}");
			expect(readStore(file, log).rows).toHaveLength(2);
			const old = nights(editLine());
			fs.writeFileSync(file, `${JSON.stringify(old)}\n`);
			expect(readStore(file, log)).toEqual(old);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	// Recurrence (#6475 F5): a night with no timed row rewrote the store anyway,
	// so a seed in the old one-line form changed bytes on an empty night.
	it("leaves the store untouched on a night with no timed row", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-timings-"));
		try {
			const file = path.join(dir, "store.json");
			const log = () => {};
			const seed = `${JSON.stringify(nights(editLine()))}\n`;
			fs.writeFileSync(file, seed);
			const night = reportNight({
				text: "",
				file,
				day: day(2),
				write: true,
				log,
			});
			expect(night.samples).toEqual([]);
			expect(fs.readFileSync(file, "utf8")).toBe(seed);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
