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

/**
 * One night's rows of a smoke log as samples. A row that names no judged server,
 * or no time at all, says nothing. Only an answered edit carries `ms`.
 */
export function samplesFromLog(text) {
	const { editTimings, dirtyTails } = parseTouchMeasurementRows(text);
	const edits = editTimings.map((row) => ({
		row,
		cell: row.cell,
		time:
			row.answered === true
				? { ms: row.serverMs }
				: { noAnswerMs: row.serverMs },
	}));
	// A tail is a time only when every sample was confirmed (`observed`).
	const tails = dirtyTails
		.filter((row) => row.evidence === "observed")
		.map((row) => ({
			row,
			cell: `dirty-tail:${row.editShape ?? "-"}`,
			time: { ms: row.p99 },
		}));
	return [...edits, ...tails].flatMap(({ row, cell, time }) =>
		typeof row.serverId === "string" &&
		Number.isFinite(row.serverMs ?? time.ms) &&
		Number.isFinite(row.waitMs)
			? [
					{
						server: row.serverId,
						variant: row.launchVariant ?? null,
						cell,
						platform: row.platform,
						version: row.serverVersion ?? null,
						waitMs: row.waitMs,
						ceilingMs: row.ceilingMs,
						...time,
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

/** No answer outranks any time; else the longer one. */
const worse = (a, b) =>
	a.noAnswerMs !== undefined || b.noAnswerMs !== undefined
		? { noAnswerMs: Math.max(a.noAnswerMs ?? 0, b.noAnswerMs ?? 0) }
		: { ms: Math.max(a.ms, b.ms) };

/**
 * `store` with `day`'s samples: one entry per row and day (several fixtures of
 * one server keep the worst, a rerun replaces), the newest `KEEP_NIGHTS`.
 */
export function foldNight(store, samples, day) {
	const tonight = new Map();
	for (const { waitMs, ceilingMs, ms, noAnswerMs, ...id } of samples) {
		const key = keyOf(id);
		const time = noAnswerMs === undefined ? { ms } : { noAnswerMs };
		const seen = tonight.get(key);
		tonight.set(key, {
			id,
			waitMs,
			ceilingMs,
			time: seen ? worse(seen.time, time) : time,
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

/** What one night says against the wait; `agrees` when it says nothing. */
function judgeNight(night, waitMs) {
	if (night.noAnswerMs !== undefined)
		// Only a wait that ran out says the server needs longer: one that gave
		// up early, or was cut by the edit limit, measured nothing.
		return isBudgetBurn(night.noAnswerMs, waitMs) ? "too short" : "agrees";
	const step = Math.ceil(night.ms / STEP_MS) * STEP_MS;
	if (step > waitMs) return "too short";
	return waitMs >= 2 * step && waitMs - step >= 2 * STEP_MS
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
		const times = behind.flatMap((n) => n.ms ?? []);
		const measured = times.length
			? Math.ceil(Math.max(...times) / STEP_MS) * STEP_MS
			: null;
		// The shortest unanswered try: every such night waited at least this long.
		const noAnswerMs = Math.min(...behind.flatMap((n) => n.noAnswerMs ?? []));
		return [{ ...row, verdict: pending.value, nights, measured, noAnswerMs }];
	});
}

export function formatList(list) {
	if (list.length === 0)
		return ["lsp timings: no disagreement with strategies.ts"];
	return list.map((row) => {
		const measured =
			row.measured === null
				? `no answer within ${row.noAnswerMs} ms`
				: `measured <= ${row.measured} ms`;
		const inert =
			row.ceilingMs &&
			Math.max(row.measured ?? row.waitMs, row.waitMs) > row.ceilingMs
				? `; above the ${row.ceilingMs} ms edit limit, which an edit never waits past`
				: "";
		return `lsp timings: ${row.server}${row.variant ? `/${row.variant}` : ""} [${row.cell}] ${row.platform} ${row.version ?? "version unknown"}: wait ${row.waitMs} ms ${row.verdict}, ${measured}; ${row.nights} night(s)${row.nights >= TIER_CHANGE_AGREE_RUNS ? ", agreed" : ""}${inert}`;
	});
}

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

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
		fs.writeFileSync(file, `${JSON.stringify(store)}\n`);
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
	const { samples } = reportNight({
		// A layer that died before its log wrote nothing to store.
		text: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "",
		write: argv.includes("--write"),
	});
	if (process.env.GITHUB_OUTPUT)
		fs.appendFileSync(
			process.env.GITHUB_OUTPUT,
			`changed=${argv.includes("--write") && samples.length > 0}\n`,
		);
}
