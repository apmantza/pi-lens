/**
 * What a local nightly run (#6498) means: its options, its rows, its verdict.
 * No process and no file here; `scripts/local-nightly.mjs` owns those.
 */
import { nightlyNames } from "./smoke-scanner-events.mjs";

/** The nightly's LSP layers, in its order; `lsp` writes the census the rest read. */
export const LAYERS = [
	"lsp",
	"lsp-gate",
	"lens-full",
	"lsp-cascade",
	"lsp-budgets",
	"lsp-late-delivery",
	"lsp-aged-answer",
];

/** The linter layer (#6475), alone: it starts no language server. */
export const LINTER_LAYER = "linters";

/**
 * The other layers that start no language server (#6475): each runs alone,
 * `<flag>=<names|all>`, as `smoke-tools.mjs --<layer>`.
 */
export const TABLE_LAYERS = {
	"--formatters": "format",
	"--autofix": "autofix",
	"--test-runners": "test-runners",
};

export const EXIT = {
	ok: 0,
	red: 1,
	notRun: 3,
	usage: 64,
	timeout: 124,
	interrupted: 130,
};

export class UsageError extends Error {}

const number = (name, value, { min, integer }) => {
	const n = Number(value);
	if (!Number.isFinite(n) || n < min || (integer && !Number.isInteger(n)))
		throw new UsageError(
			`${name} takes ${integer ? "a whole number" : "a number"} from ${min}, not "${value}"`,
		);
	return n;
};

/**
 * The names a layer flag asks for; none means all. `all` stands alone, so a
 * name beside it is refused instead of dropped.
 */
function askedNames(flag, v) {
	const names = v.split(",");
	if (!names.includes("all")) return names;
	if (names.length > 1) throw new UsageError(`${flag} takes all or names`);
	return [];
}

const OPTIONS = {
	"--repeat": (o, v) => {
		o.repeat = number("--repeat", v, { min: 1, integer: true });
	},
	"--slow": (o, v) => {
		o.slow = number("--slow", v, { min: 1 });
	},
	"--cpus": (o, v) => {
		o.cpus = number("--cpus", v, { min: 1, integer: true });
	},
	"--memory-gb": (o, v) => {
		o.memoryGb = number("--memory-gb", v, { min: 1 });
	},
	"--timeout-min": (o, v) => {
		o.timeoutMin = number("--timeout-min", v, { min: 0.1 });
	},
	"--ref": (o, v) => {
		o.ref = v;
	},
	"--against": (o, v) => {
		o.against = v;
	},
	"--out": (o, v) => {
		o.out = v;
	},
	"--refresh": (o, v) => {
		// It becomes a file name in the volume.
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v))
			throw new UsageError(`--refresh takes a program name, not "${v}"`);
		o.refresh = v;
	},
	"--linters": (o, v) => {
		const valid = nightlyNames();
		const unknown = v
			.split(",")
			.filter((n) => n !== "all" && !valid.includes(n));
		if (unknown.length > 0)
			throw new UsageError(
				`no linter is named ${unknown.map((n) => `"${n}"`).join(", ")}; --linters takes all or ${valid.join(", ")}`,
			);
		o.linters = askedNames("--linters", v);
	},
	// The names are the harness's own rows, so the plan refuses an unknown one.
	...Object.fromEntries(
		Object.entries(TABLE_LAYERS).map(([flag, layer]) => [
			flag,
			(o, v) => {
				o.tables.push({ flag, layer, names: askedNames(flag, v) });
			},
		]),
	),
	"--layers": (o, v) => {
		o.layers = v.split(",");
		const unknown = o.layers.filter((layer) => !LAYERS.includes(layer));
		if (unknown.length > 0)
			throw new UsageError(
				`no layer is named ${unknown.join(", ")}; there are ${LAYERS.join(", ")}`,
			);
	},
};

const COMMANDS = ["--all", "--stop", "--clean", "--help"];

/** Parse the command line; throws {@link UsageError} on anything it does not know. */
export function parseOptions(argv) {
	const options = {
		command: "run",
		names: [],
		layers: [...LAYERS],
		repeat: 1,
		slow: 1,
		cpus: 4,
		memoryGb: 16,
		timeoutMin: 180,
		ref: null,
		against: null,
		out: null,
		refresh: null,
		linters: null,
		tables: [],
	};
	let all = false;
	for (const arg of argv) {
		const eq = arg.indexOf("=");
		const name = eq < 0 ? arg : arg.slice(0, eq);
		if (COMMANDS.includes(arg)) {
			if (arg === "--all") all = true;
			else options.command = arg.slice(2);
		} else if (Object.hasOwn(OPTIONS, name)) {
			const value = arg.slice(eq + 1);
			if (eq < 0 || value === "")
				throw new UsageError(`${name} takes a value: ${name}=<value>`);
			OPTIONS[name](options, value);
		} else if (arg.startsWith("-") || arg === "") {
			throw new UsageError(`unknown option "${arg}"`);
		} else {
			options.names.push(arg);
		}
	}
	if (options.command !== "run") return options;
	const alone = [
		...(options.linters
			? [{ flag: "--linters", layer: LINTER_LAYER, names: options.linters }]
			: []),
		...options.tables,
	];
	if (alone.length > 0) {
		const [{ flag, layer, names }] = alone;
		if (
			alone.length > 1 ||
			all ||
			options.names.length > 0 ||
			argv.some((a) => a.startsWith("--layers="))
		)
			throw new UsageError(
				`${flag} takes no server, fixture, --all, --layers or second such flag`,
			);
		options.layers = [layer];
		options.names = names;
		return options;
	}
	if (all === options.names.length > 0)
		throw new UsageError("name the servers or fixtures to run, or pass --all");
	// Every later layer skips a server the handshake did not record.
	options.layers = LAYERS.filter(
		(layer) => layer === "lsp" || options.layers.includes(layer),
	);
	return options;
}

/**
 * One harness row as this run counts it. A row the harness could not judge
 * (tool unavailable, fixture not prepared, no row at all) did not run. A state
 * this list does not know is a red: it must never read as a pass.
 */
export function outcomeOf(row) {
	if (row.noRow || row.state === "skip" || row.state === "setup-failed")
		return "not-run";
	if (
		[
			"pass",
			"known-defect",
			"no-diagnostics",
			"late",
			"inline",
			"covered-by-primary",
		].includes(row.state)
	)
		return row.state;
	return "fail";
}

/** The median of `values`; undefined with none. */
function median(values) {
	const sorted = [...values].sort((x, y) => x - y);
	const half = sorted.length >> 1;
	if (sorted.length % 2) return sorted[half];
	return sorted.length ? (sorted[half - 1] + sorted[half]) / 2 : undefined;
}

/**
 * Count each row over the passes of one side.
 *
 * `passes[i][layer]` is `{ exit, tables }`; `exit` is null when the layer did
 * not finish. A planned fixture with no row, and a row another pass had, count
 * as not run in the pass that lacks them.
 */
export function tally(plan, passes) {
	const rows = new Map();
	const problems = [];
	const total = passes.length;
	const note = (key, fields, index, outcome, detail, tookMs) => {
		if (!rows.has(key))
			rows.set(key, { key, ...fields, outcomes: Array(total).fill(null) });
		rows.get(key).outcomes[index] = { outcome, detail, tookMs };
	};
	passes.forEach((pass, index) => {
		for (const [layer, langs] of Object.entries(plan.layers)) {
			const { exit = null, tables = [] } = pass[layer] ?? {};
			const seen = new Set();
			const uses = new Map();
			let judgedRed = false;
			for (const { title, rows: tableRows } of tables)
				for (const row of tableRows) {
					seen.add(row.lang);
					const base = [layer, title, row.lang, row.runner].join(" | ");
					const use = (uses.get(base) ?? 0) + 1;
					uses.set(base, use);
					const outcome = outcomeOf(row);
					if (outcome === "fail" || outcome === "not-run") judgedRed = true;
					note(
						use === 1 ? base : `${base} #${use}`,
						{ layer, title, lang: row.lang, runner: row.runner },
						index,
						outcome,
						row.detail,
						row.tookMs,
					);
				}
			for (const lang of langs)
				if (!seen.has(lang)) {
					judgedRed = true;
					note(
						[layer, lang, "(no row)"].join(" | "),
						{ layer, title: "", lang, runner: "(no row)" },
						index,
						"not-run",
						exit === null
							? "the layer did not finish"
							: `the layer exited ${exit} without this row`,
					);
				}
			if (exit === null || (exit !== 0 && !judgedRed))
				problems.push(
					`pass ${index + 1}: ${layer} ${exit === null ? "did not finish" : `exited ${exit} with no row to say why`}`,
				);
		}
	});
	const list = [...rows.values()].map(({ outcomes, ...row }) => {
		const count = (name) => outcomes.filter((o) => o?.outcome === name).length;
		const passed = count("pass");
		const known = count("known-defect");
		const failed = count("fail");
		const none = count("no-diagnostics");
		const late = count("late");
		const inline = count("inline");
		const covered = count("covered-by-primary");
		return {
			...row,
			total,
			passed,
			known,
			failed,
			none,
			late,
			inline,
			covered,
			// Over the passes whose answer was right and timed (#6475).
			tookMs: median(
				outcomes.flatMap((o) =>
					o?.outcome === "pass" || o?.outcome === "late"
						? (o.tookMs ?? [])
						: [],
				),
			),
			notRun: total - passed - known - failed - none - late - inline - covered,
			detail:
				outcomes.find((o) => o?.outcome === "fail")?.detail ??
				outcomes.find((o) => o?.outcome === "not-run")?.detail ??
				outcomes.find((o) => o?.outcome === "late")?.detail ??
				(outcomes.includes(null) ? "no row in a pass" : outcomes[0]?.detail) ??
				"",
		};
	});
	return { rows: list, problems };
}

/** The exit code of a finished run: a red outranks a row that did not run. */
export function exitCodeOf({ rows, problems }) {
	if (rows.some((row) => row.failed > 0)) return EXIT.red;
	if (
		rows.length === 0 ||
		problems.length > 0 ||
		rows.some((row) => row.notRun > 0)
	)
		return EXIT.notRun;
	return EXIT.ok;
}

/** `3/5 passed, 2 failed`; a row that never ran has no rate. */
export function rateOf(row) {
	if (!row) return "no such row";
	const parts = [];
	const ran = row.total - row.notRun;
	if (ran > 0) parts.push(`${row.passed}/${ran} passed`);
	if (row.known > 0) parts.push(`${row.known} known-defect`);
	if (row.none > 0) parts.push(`${row.none} no-diagnostics`);
	if (row.inline > 0) parts.push(`${row.inline} inline`);
	if (row.covered > 0) parts.push(`${row.covered} covered-by-primary`);
	if (row.late > 0) parts.push(`${row.late} late`);
	if (row.failed > 0) parts.push(`${row.failed} failed`);
	if (row.notRun > 0) parts.push(`${row.notRun} not run`);
	return parts.join(", ");
}

/**
 * A row is slower when its median is over both bounds (#6475). On the recorded
 * `--repeat=3` and longer branch/master pairs, 0 of 63 timed rows were over
 * them in either direction.
 */
export const SLOWER = { ratio: 1.5, ms: 500 };

/** How side `a` is slower than side `b` on one row, if it is. */
function speedKind(a, b) {
	if (!a || !b) return undefined;
	if (a.late > b.late && b.passed > 0) return "pass-to-late";
	if (a.tookMs > b.tookMs * SLOWER.ratio && a.tookMs - b.tookMs > SLOWER.ms)
		return "slower";
}

/**
 * The rows that differ between two sides, by key: in their counts, or in how
 * long side `a` took against side `b` on the same machine.
 */
export function compare(a, b) {
	const left = new Map(a.rows.map((row) => [row.key, row]));
	const right = new Map(b.rows.map((row) => [row.key, row]));
	return [...new Set([...left.keys(), ...right.keys()])].flatMap((key) => {
		const [x, y] = [left.get(key), right.get(key)];
		const kind = speedKind(x, y);
		const [xRate, yRate] = [rateOf(x), rateOf(y)];
		if (!kind) return xRate === yRate ? [] : [{ key, a: xRate, b: yRate }];
		const timed = (row, rate) =>
			row.tookMs === undefined ? rate : `${rate}, median ${row.tookMs}ms`;
		return [{ key, kind, a: timed(x, xRate), b: timed(y, yRate) }];
	});
}
