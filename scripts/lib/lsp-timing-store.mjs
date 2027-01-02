#!/usr/bin/env node
/**
 * The nightly's stored server timings (#6475): one owner for folding a night's
 * `LSP_EDIT_TIMING` and `LSP_DIRTY_TAIL` rows into the store, bounding it, and
 * listing where a measured time and the server's `aggregateWaitMs` disagree.
 * Production reads none of it.
 *
 *   node scripts/lib/lsp-timing-store.mjs --log <smoke log> [--write]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { gitExecFileSync } from "./git-fixture-env.mjs";
import { isMainModule } from "./is-main-module.mjs";
import { parseTouchMeasurementRows } from "./lsp-touch-measurements.mjs";
import { isBudgetBurn } from "./lsp-production-budgets.mjs";
import { advancePendingClass, TIER_CHANGE_AGREE_RUNS } from "./md-matrix.mjs";

/** Not in package.json `files`: the store is the nightly's, never shipped. */
export const STORE_PATH = "scripts/data/lsp-edit-timings.json";
/** Two weeks of daily nights: agreement needs two, and a row that stopped
 * being measured (an old server version) leaves after the same time. */
export const KEEP_NIGHTS = 14;
/** Measured times are rounded up to this, so raw milliseconds can agree. */
export const STEP_MS = 500;
const DAY_MS = 86_400_000;

const emptyStore = () => ({ schema: 1, rows: [] });

const isRow = (row) =>
	typeof row?.server === "string" &&
	Array.isArray(row.nights) &&
	row.nights.length > 0 &&
	row.nights.every(
		(n) =>
			typeof n?.day === "string" &&
			(Number.isFinite(n.ms) || Number.isFinite(n.noAnswerMs)),
	);

/** A missing, cut or old file is an empty store and one line, never a throw. */
export function readStore(file, log = console.log) {
	try {
		const store = JSON.parse(fs.readFileSync(file, "utf8"));
		if (store?.schema === 1 && store.rows?.every(isRow)) return store;
		log(`lsp timings: ${file} is not schema 1; starting empty`);
	} catch (error) {
		log(
			`lsp timings: ${file} unread (${String(error?.message ?? error).split("\n")[0]}); starting empty`,
		);
	}
	return emptyStore();
}

/** The outcomes that are a time: an answer, or a wait that got none. */
const TIME_OF = {
	answered: "ms",
	silent: "noAnswerMs",
	cut_off: "noAnswerMs",
};

/**
 * gopls reports its version as a JSON build blob; the `Version` field is the
 * version. Anything else, including a blob without one, keeps its raw text.
 */
const versionOf = (raw) => {
	const version = raw ?? null;
	if (typeof version !== "string" || !version.startsWith("{")) return version;
	try {
		const { Version } = JSON.parse(version);
		return typeof Version === "string" ? Version : version;
	} catch {
		return version;
	}
};

/**
 * One night's rows of a smoke log as samples. A row that names no judged server,
 * no such outcome or no time says nothing.
 */
export function samplesFromLog(text) {
	const { editTimings, dirtyTails } = parseTouchMeasurementRows(text);
	const edits = editTimings.map((row) => ({
		row,
		cell: row.cell,
		kind: TIME_OF[row.outcome],
		took: row.serverMs,
	}));
	// A tail with any unconfirmed sample has `p99: null`, so the finite check
	// below drops it.
	const tails = dirtyTails.map((row) => ({
		row,
		cell: `dirty-tail:${row.editShape ?? "-"}`,
		kind: "ms",
		took: row.p99,
	}));
	return [...edits, ...tails].flatMap(({ row, cell, kind, took }) =>
		typeof row.serverId === "string" &&
		kind &&
		Number.isFinite(took) &&
		Number.isFinite(row.waitMs)
			? [
					{
						server: row.serverId,
						variant: row.launchVariant ?? null,
						cell,
						platform: row.platform,
						version: versionOf(row.serverVersion),
						waitMs: row.waitMs,
						ceilingMs: row.ceilingMs,
						[kind]: took,
					},
				]
			: [],
	);
}

const keyOf = (row) =>
	JSON.stringify([
		row.server,
		row.variant,
		row.cell,
		row.platform,
		row.version,
	]);

const longest = (a, b) =>
	a === undefined ? b : b === undefined ? a : Math.max(a, b);

/** A night keeps both kinds of evidence, the longest of each. */
const both = (a, b) => {
	const ms = longest(a.ms, b.ms);
	const noAnswerMs = longest(a.noAnswerMs, b.noAnswerMs);
	return {
		...(ms !== undefined && { ms }),
		...(noAnswerMs !== undefined && { noAnswerMs }),
	};
};

/**
 * `store` with `day`'s samples: one entry per row and day (several fixtures of
 * one server keep the longest of each kind, a rerun replaces), the newest `KEEP_NIGHTS`.
 */
export function foldNight(store, samples, day) {
	const tonight = new Map();
	for (const { waitMs, ceilingMs, ms, noAnswerMs, ...id } of samples) {
		const key = keyOf(id);
		tonight.set(key, {
			id,
			waitMs,
			ceilingMs,
			time: both(tonight.get(key)?.time ?? {}, { ms, noAnswerMs }),
		});
	}
	const rows = new Map(store.rows.map((row) => [keyOf(row), row]));
	for (const [key, { id, waitMs, ceilingMs, time }] of tonight) {
		const nights = (rows.get(key)?.nights ?? []).filter((n) => n.day !== day);
		rows.set(key, {
			...id,
			waitMs,
			ceilingMs,
			nights: [...nights, { day, ...time }].sort((a, b) =>
				a.day.localeCompare(b.day),
			),
		});
	}
	const oldest = new Date(Date.parse(day) - (KEEP_NIGHTS - 1) * DAY_MS)
		.toISOString()
		.slice(0, 10);
	return {
		schema: 1,
		rows: [...rows]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([, row]) => ({
				...row,
				nights: row.nights.filter((n) => n.day >= oldest).slice(-KEEP_NIGHTS),
			}))
			.filter((row) => row.nights.length > 0),
	};
}

/** Only a wait that ran out says the server needs longer: one that gave up
 * early, or was cut by the edit limit, measured nothing. */
const ranOut = (night, waitMs) =>
	night.noAnswerMs !== undefined && isBudgetBurn(night.noAnswerMs, waitMs);

/** What one night says against the wait; `agrees` when it says nothing. */
function judgeNight(night, waitMs) {
	if (ranOut(night, waitMs) || night.ms > waitMs) return "too short";
	if (night.ms === undefined) return "agrees";
	// A wait that got no answer bounds how short the wait can be.
	const needed = Math.max(night.ms, night.noAnswerMs ?? 0);
	return waitMs >= 2 * needed && waitMs - needed >= 2 * STEP_MS
		? "much too long"
		: "agrees";
}

/**
 * The rows whose newest night disagrees, each with the consecutive nights
 * behind it. A server that names no version cannot show it is the same one, so
 * it counts one night.
 */
export function disagreements(store) {
	return store.rows.flatMap((row) => {
		let pending;
		for (const night of row.nights)
			({ pending } = advancePendingClass(
				"agrees",
				pending,
				judgeNight(night, row.waitMs),
				Number.POSITIVE_INFINITY,
				night.day,
			));
		if (!pending) return [];
		const nights = row.version === null ? 1 : pending.runs;
		const behind = row.nights.slice(-nights);
		// For "too short" only the evidence that says so; else all of it.
		const short = pending.value === "too short";
		const times = behind.flatMap((n) =>
			n.ms !== undefined && (!short || n.ms > row.waitMs) ? [n.ms] : [],
		);
		const silent = behind.flatMap((n) =>
			n.noAnswerMs !== undefined && (!short || ranOut(n, row.waitMs))
				? [n.noAnswerMs]
				: [],
		);
		const measured = times.length
			? Math.ceil(Math.max(...times) / STEP_MS) * STEP_MS
			: null;
		// The shortest of them: every such night waited at least this long.
		const noAnswerMs = silent.length ? Math.min(...silent) : null;
		return [{ ...row, verdict: pending.value, nights, measured, noAnswerMs }];
	});
}

export function formatList(list) {
	if (list.length === 0)
		return ["lsp timings: no disagreement with strategies.ts"];
	return list.map((row) => {
		const evidence = [
			row.measured !== null && `measured <= ${row.measured} ms`,
			row.noAnswerMs !== null && `no answer within ${row.noAnswerMs} ms`,
		]
			.filter(Boolean)
			.join(", ");
		const inert =
			row.ceilingMs &&
			Math.max(row.measured ?? row.waitMs, row.waitMs) > row.ceilingMs
				? `; above the ${row.ceilingMs} ms edit limit, which an edit never waits past`
				: "";
		// Without a measured time the row says only that no answer came: no verdict.
		const said = row.measured === null ? ":" : ` ${row.verdict},`;
		return `lsp timings: ${row.server}${row.variant ? `/${row.variant}` : ""} [${row.cell}] ${row.platform} ${row.version ?? "version unknown"}: wait ${row.waitMs} ms${said} ${evidence}; ${row.nights} night(s)${row.nights >= TIER_CHANGE_AGREE_RUNS ? ", agreed" : ""}${inert}`;
	});
}

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

/** Whether `root`'s store differs from HEAD's: a night without a sample still
 * carries the history seeded from the bot branch. */
export function storeChanged({ root = repoRoot, git = gitExecFileSync }) {
	const file = path.join(root, STORE_PATH);
	if (!fs.existsSync(file)) return false;
	const head = git(["show", `HEAD:${STORE_PATH}`], {
		cwd: root,
		encoding: "utf8",
	});
	return fs.readFileSync(file, "utf8") !== head;
}

/** The step output the workflow transfers the store on. */
export const changedOutput = (write, options = {}) =>
	`changed=${write && storeChanged(options)}\n`;

/**
 * Fold one night's log text onto the store and print the list. `write` stores
 * it; `ownOnly` lists only the rows this text measured (the local nightly).
 */
export function reportNight({
	text,
	file = path.join(repoRoot, STORE_PATH),
	day = new Date().toISOString().slice(0, 10),
	write = false,
	ownOnly = false,
	log = console.log,
}) {
	const samples = samplesFromLog(text);
	const store = foldNight(readStore(file, log), samples, day);
	const own = new Set(samples.map(keyOf));
	const list = disagreements(store).filter(
		(row) => !ownOnly || own.has(keyOf(row)),
	);
	log(`lsp timings: ${samples.length} timed row(s) on ${day}`);
	for (const line of formatList(list)) log(line);
	if (write && samples.length > 0) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		// One row per line, so a night's diff touches only the rows it changed.
		fs.writeFileSync(
			file,
			`{"schema":1,"rows":[\n${store.rows.map((row) => JSON.stringify(row)).join(",\n")}\n]}\n`,
		);
	}
	return { samples, store, list };
}

if (isMainModule(import.meta.url)) {
	const argv = process.argv.slice(2);
	const log = argv[argv.indexOf("--log") + 1];
	if (!argv.includes("--log") || !log) {
		console.error("usage: lsp-timing-store.mjs --log <smoke log> [--write]");
		process.exit(64);
	}
	reportNight({
		// A layer that died before its log wrote nothing to store.
		text: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "",
		write: argv.includes("--write"),
	});
	if (process.env.GITHUB_OUTPUT)
		fs.appendFileSync(
			process.env.GITHUB_OUTPUT,
			changedOutput(argv.includes("--write")),
		);
}
