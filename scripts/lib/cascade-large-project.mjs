/**
 * The large project of the live cascade lane (#6627): one generator and one
 * judge for every language. A `CASCADE_FIXTURES` row's `large` says how that
 * language writes one importer of the row's exporter; the number of importers,
 * their sizes, the edits and the verdict are here, the same for every server.
 *
 * The 3-file fixtures check so fast that a request cut after a few
 * milliseconds still gets its answer. A real importer has hundreds of lines
 * and a type-heavy dependency.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** Importers per project; every second one is long. */
export const LARGE_IMPORTERS = 8;
export const LARGE_IMPORTER_LINES = 600;
const SHORT_IMPORTER_LINES = 40;

/** Time for the warm-up of the importers. The lane's worst-case bound reads it. */
export const LARGE_WARM_DEADLINE_MS = 60_000;

/**
 * Time between the warm-up and the first edit. Until a server that reports
 * progress has held a document for its begin window (rust-analyzer: 1500 ms),
 * pi-lens reads its empty answer as unsettled, by design.
 */
export const LARGE_SETTLE_MS = 3000;

/**
 * The edits, in order; the exporter is broken when they start. `startMs` is the
 * time from the write to the cascade. The rest of the pipeline runs in between,
 * and took 976 ms in the session of #6627. The steps cover the second after the
 * write, because a wait that counts from the write ends inside it.
 */
export const LARGE_EDITS = [
	{ edit: "fix", startMs: 0 },
	{ edit: "break", startMs: 600 },
	{ edit: "fix", startMs: 750 },
	{ edit: "break", startMs: 850 },
	{ edit: "fix", startMs: 880 },
	{ edit: "break", startMs: 900 },
	{ edit: "fix", startMs: 920 },
	{ edit: "break", startMs: 940 },
	{ edit: "fix", startMs: 0 },
];

/** A wait may outlast its last request by this much before it counts: timers
 *  and the log writer run late on a loaded machine. */
const WAIT_SLACK_MS = 250;
/** Half of the shortest window the cascade gives one importer (1000 ms). */
const SHORT_REQUEST_MS = 500;

/** The files of the row's large project, by relative path, and its importers. */
export function largeProjectFiles(fx) {
	const { importer, line, source, support } = fx.large;
	const numbers = Array.from({ length: LARGE_IMPORTERS }, (_, i) => i + 1);
	const files = { ...support?.(numbers) };
	const neighbours = [];
	for (const n of numbers) {
		const count = n % 2 === 1 ? LARGE_IMPORTER_LINES : SHORT_IMPORTER_LINES;
		const body = Array.from({ length: count }, (_, i) => line(i)).join("\n");
		const rel = importer(n);
		files[rel] = source(n, body);
		neighbours.push(rel);
	}
	return { files, neighbours };
}

/** Write the large project beside the fixture's own files; returns the importers. */
export function writeLargeProject(fx, workspace) {
	const { files, neighbours } = largeProjectFiles(fx);
	for (const [rel, text] of Object.entries(files)) {
		const abs = path.join(workspace, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, text);
	}
	return neighbours;
}

/**
 * The `cascade.log` rows that name one of the importers, as `{ rel, row }`.
 * An unreadable line counts for nothing.
 */
export function importerRows(logText, workspace, importers) {
	return String(logText)
		.split("\n")
		.flatMap((line) => {
			let row;
			try {
				row = JSON.parse(line);
			} catch {
				return [];
			}
			const rel = importers.find(
				(n) =>
					path.resolve(workspace, n) ===
					path.resolve(String(row?.neighborFile)),
			);
			return rel ? [{ rel, row }] : [];
		});
}

/**
 * What one cascade's latency rows say about the requests behind its waits:
 *
 * - `snapshot`: importers the cascade answered from a fresh passive snapshot,
 *   by the `cascade.log` rows of the same cascade. It sends no touch for them.
 * - `unlogged`: files the rows cannot judge. Every other importer leaves one
 *   complete `lsp_touch_file` row, and a row that counts below has its fields.
 *
 * For a server that is asked (`textDocument/diagnostic`):
 *
 * - `waits`: importers whose unanswered wait ran on with no request behind it.
 *   A request that ran out covers its own time only.
 * - `cut`: importers whose request went out with too little time to be
 *   answered, or did not go out for that reason.
 */
export function requestsBehindWaits(rows, importers, cascadeRows = []) {
	const snapshot = [
		...new Set(
			cascadeRows
				.filter(
					({ row }) =>
						row.phase === "neighbor_snapshot" &&
						row.autoPropagate === true &&
						row.snapshotMissing === false &&
						row.coldSnapshot === undefined,
				)
				.map(({ rel }) => rel),
		),
	];
	const at = (row) => Date.parse(row.ts);
	const timedOut = rows.filter(
		(row) => row.phase === "lsp_pull_diagnostic_timeout",
	);
	const complete = (row) =>
		[at(row), row.durationMs].every(Number.isFinite) &&
		(row.phase !== "lsp_pull_diagnostic_timeout" ||
			Number.isFinite(row.metadata?.effectiveBudgetMs));
	const touched = new Set(
		rows
			.filter(
				(row) =>
					row.phase === "lsp_touch_file" &&
					row.metadata?.source === "cascade" &&
					complete(row),
			)
			.map((row) => path.basename(row.filePath)),
	);
	const unlogged = [
		...importers.filter(
			(file) => !snapshot.includes(file) && !touched.has(path.basename(file)),
		),
		...rows
			.filter(
				(row) =>
					(row.phase === "lsp_diagnostics_timeout" ||
						row.phase === "lsp_pull_diagnostic_timeout") &&
					!complete(row),
			)
			.map((row) => row.filePath),
	];
	const waits = rows.flatMap((row) => {
		if (row.phase !== "lsp_diagnostics_timeout") return [];
		// Each request counts only inside the wait, and an overlap only once.
		const endedAt = at(row);
		let coveredTo = endedAt - row.durationMs;
		let uncovered = 0;
		const spans = timedOut
			.filter((pull) => pull.filePath === row.filePath)
			.map((pull) => [at(pull) - pull.durationMs, at(pull)])
			.sort((x, y) => x[0] - y[0]);
		for (const [from, to] of [...spans, [endedAt, endedAt]]) {
			uncovered += Math.max(0, Math.min(from, endedAt) - coveredTo);
			coveredTo = Math.max(coveredTo, Math.min(to, endedAt));
		}
		return uncovered > WAIT_SLACK_MS ? [row.filePath] : [];
	});
	const cut = rows.flatMap((row) =>
		row.phase === "lsp_pull_skipped_budget_exhausted" ||
		(row.phase === "lsp_pull_diagnostic_timeout" &&
			row.metadata?.effectiveBudgetMs < SHORT_REQUEST_MS)
			? [row.filePath]
			: [],
	);
	return { unlogged, snapshot, waits, cut };
}

/**
 * The phase's verdict over its edits. The server must be in the mode its
 * fixture expects, or the wrong checks would run. Every first cascade must
 * conclude and leave its rows; for a server that is asked, no wait may run
 * without a request and no request may be cut short.
 */
export function judgeLargeEdits(edits, { expected, modes }) {
	const asked = expected === "pull";
	const names = (files) =>
		[...new Set(files.map((file) => path.basename(file)))].join(", ");
	const actual = [...new Set(modes)].join(" and ") || "not running";
	const wrongMode =
		actual === expected
			? []
			: [`the server is ${actual}, the fixture expects ${expected}`];
	const wrongEdits = edits.flatMap((step, i) => {
		const label = `edit ${i + 1} (${step.edit}, cascade ${step.startedMs} ms after the write)`;
		return [
			...(step.state === "conclusive" ? [] : [`${label}: ${step.detail}`]),
			...(step.unlogged.length > 0
				? [`${label}: no complete latency row for ${names(step.unlogged)}`]
				: []),
			...(asked && step.waits.length > 0
				? [`${label}: waited without a request for ${names(step.waits)}`]
				: []),
			...(asked && step.cut.length > 0
				? [`${label}: request cut short for ${names(step.cut)}`]
				: []),
		];
	});
	const problems = [...wrongMode, ...wrongEdits];
	const total = (key) => edits.reduce((sum, step) => sum + step[key].length, 0);
	const requests = asked
		? `waits without a request: ${total("waits")}, requests cut short: ${total("cut")}`
		: "waits without a request: n/a, the server is not asked";
	const slowest = Math.max(0, ...edits.map((step) => step.cascadeMs));
	return {
		state: problems.length === 0 ? "concluded" : "failed",
		waitsWithoutRequest: asked ? total("waits") : null,
		requestsCutShort: asked ? total("cut") : null,
		slowestCascadeMs: slowest,
		detail: `large project: ${problems.length === 0 ? `${edits.length} edits concluded on the first cascade (slowest ${slowest} ms)` : problems.join("; ")}; ${requests}; importers answered from a fresh snapshot: ${total("snapshot")}`,
	};
}

const MODELS = 60;

/**
 * A TypeScript module that is slow to check for its size: `at` takes a property
 * path of a model that refers to three others, so every kind an importer names
 * makes the checker build the union of its paths, `depth` levels deep.
 */
export function typeHeavyModule(depth) {
	const ids = Array.from({ length: MODELS }, (_, i) => i);
	const ref = (i) => `Model${i % MODELS}`;
	return [
		...ids.map(
			(i) =>
				`export interface Model${i} { name${i}: string; a: ${ref(i + 1)}; b: ${ref(i + 7)}; c: ${ref(i + 13)} }`,
		),
		"export interface Models {",
		...ids.map((i) => `\tk${i}: Model${i};`),
		"}",
		"type Less = [never, 0, 1, 2, 3, 4, 5, 6, 7];",
		`export type Paths<T, D extends number = ${depth}> = [D] extends [never]`,
		"\t? never",
		"\t: T extends object",
		"\t\t? { [K in keyof T & string]: K | `${K}.${Paths<T[K], Less[D]>}` }[keyof T & string]",
		"\t\t: never;",
		"export declare function at<K extends keyof Models>(kind: K, path: Paths<Models[K]>): K;",
		"",
	].join("\n");
}

/** One importer line: the next model kind, by a path three levels deep. */
export function typeHeavyLine(i) {
	return `export const v${i} = at("k${i % MODELS}", "a.b.c");`;
}
