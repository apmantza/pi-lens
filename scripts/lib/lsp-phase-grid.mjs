/**
 * The LSP phase grid (#5949): every gated row of the real-server smoke
 * answers every phase, either by running it or by an exemption that cites an
 * OPEN issue.
 *
 * Recurrence: the LSP rows checked one shape (one project, first touch, a
 * finding appears) and stayed green 12 of 12 nights while users reported the
 * other phases broken: a fix that never confirms clean (#5932, #5784), a
 * created module unseen (#5835, #4320), a second project left stale (#5937),
 * and a row exempt for a defect nobody tracked any more (#5904, exempt under
 * closed #3311).
 *
 * The phases are the columns and the fixture rows are the rows, both read
 * from code: `tests/config/lsp-phase-grid-census.test.ts` walks
 * `gridPopulation(LSP_FIXTURES)` by `LSP_PHASES` and reds on any cell this
 * module refuses (`gridProblems`).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The phases, in the order the gate runs them on one row. */
export const LSP_PHASES = Object.freeze([
	"appears",
	"fixToClean",
	"repeatWriteSilent",
	"createdModule",
	"secondProject",
	"confirmedClean",
]);

/** The one cell value that runs a phase and lets its failure red the gate. */
export const RUN = "run";

/**
 * Prisma reads every `.prisma` file under the project as one multi-file
 * schema, so a nested copy of the fixture redeclares its datasource and model
 * (2 primary findings on every call, measured 2026-12-09). The nested phases
 * need a sibling project root. One shared record: the smoke record names it on
 * the nested and the clean phase, and the nightly probe's clean-open skip keys
 * on its identity (`scripts/lib/probe-fixture.mjs`, #5960 r3).
 */
export const PRISMA_NESTED = {
	exempt:
		"a nested copy joins the root's multi-file Prisma schema and redeclares its datasource and model; the phase needs a sibling project root #5956",
};

/**
 * The cell forms the grid admits; every other value is refused:
 *  - `"run"`: the phase runs, a fail reds the gate;
 *  - `{ knownRed: "<reason> #N" }`: the phase runs, a fail prints as a known
 *    defect, a pass reds as stale (the issue is fixed and the cell must flip);
 *  - `{ exempt: "<reason> #N" }`: the phase does not run;
 *  - `{ silent: "<evidence> #N" }`: `confirmedClean` only. The server publishes
 *    nothing for a clean file, so the phase runs and passes on that silence
 *    alone; a confirmed clean or a publication reds it (#6475).
 * Returns the kind, or `null` for anything else.
 */
export function cellKind(cell) {
	if (cell === RUN) return "run";
	if (!cell || typeof cell !== "object" || Array.isArray(cell)) return null;
	const keys = Object.keys(cell);
	if (keys.length !== 1) return null;
	const [key] = keys;
	if (key !== "knownRed" && key !== "exempt" && key !== "silent") return null;
	const reason = cell[key];
	if (typeof reason !== "string" || reason.trim().length < 20) return null;
	return key;
}

/** The issue numbers a reason cites, as `#N` tokens. */
export function citedIssues(reason) {
	return [...String(reason).matchAll(/(?<![\w/])#(\d+)\b/g)].map((m) =>
		Number(m[1]),
	);
}

/**
 * The rows the grid covers: every LSP fixture that is not a clean
 * counterpart (`clean`), not an auxiliary scanner (proved by its own
 * `auxiliarySourceMatch`), and not an absence contract
 * (`expectNoMessageMatch`, java-lombok: a finding there is the defect).
 */
export function gridPopulation(fixtures) {
	return fixtures.filter(
		(f) => !f.clean && !f.auxiliaryServerIds?.length && !f.expectNoMessageMatch,
	);
}

/** Whether the gate drives this row at all: its `appears` cell runs. */
export function rowRuns(fixture) {
	const kind = cellKind(fixture.phases?.appears);
	return kind === "run" || kind === "knownRed";
}

const SNAPSHOT_PATH = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"lsp-phase-grid-issues.json",
);

/** The committed issue-state snapshot: `{ issues: { "<n>": "OPEN" | "CLOSED" } }`. */
export function readIssueSnapshot(file = SNAPSHOT_PATH) {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function writeIssueSnapshot(states, file = SNAPSHOT_PATH) {
	const issues = Object.fromEntries(
		[...states.entries()]
			.sort(([a], [b]) => a - b)
			.map(([n, state]) => [String(n), state]),
	);
	fs.writeFileSync(file, `${JSON.stringify({ issues }, null, "\t")}\n`);
}

/** Every issue any knownRed or exempt cell cites, sorted. */
export function gridCitedIssues(fixtures) {
	const cited = new Set();
	for (const row of gridPopulation(fixtures)) {
		for (const phase of LSP_PHASES) {
			const cell = row.phases?.[phase];
			const kind = cellKind(cell);
			if (kind !== null && kind !== "run") {
				for (const n of citedIssues(cell[kind])) cited.add(n);
			}
		}
	}
	return [...cited].sort((a, b) => a - b);
}

/**
 * Every reason the grid is not whole, one string per problem. Fails closed:
 * a missing or unknown cell, a reason with no `#N`, a reason whose issues the
 * snapshot does not hold (unknown is not open), a reason whose issues are all
 * CLOSED, and a `run` or `knownRed` cell on a row whose `appears` cell is
 * exempt (the gate never drives that row, so the cell would never run).
 */
export function gridProblems(fixtures, snapshot) {
	const problems = [];
	const states = snapshot?.issues ?? {};
	for (const row of gridPopulation(fixtures)) {
		const phases = row.phases;
		if (!phases || typeof phases !== "object") {
			problems.push(`${row.lang}: no phases`);
			continue;
		}
		for (const key of Object.keys(phases)) {
			if (!LSP_PHASES.includes(key))
				problems.push(`${row.lang}: unknown phase ${key}`);
		}
		const driven = rowRuns(row);
		for (const phase of LSP_PHASES) {
			if (!Object.hasOwn(phases, phase)) {
				problems.push(`${row.lang}.${phase}: missing cell`);
				continue;
			}
			const cell = phases[phase];
			const kind = cellKind(cell);
			if (kind === null) {
				problems.push(
					`${row.lang}.${phase}: not a cell: ${JSON.stringify(cell)}`,
				);
				continue;
			}
			if (kind !== "exempt" && !driven) {
				problems.push(
					`${row.lang}.${phase}: ${kind} on a row whose appears cell is exempt never runs`,
				);
			}
			if (kind === "run") continue;
			const cited = citedIssues(cell[kind]);
			if (cited.length === 0) {
				problems.push(`${row.lang}.${phase}: ${kind} reason cites no #issue`);
				continue;
			}
			const unknown = cited.filter((n) => !Object.hasOwn(states, String(n)));
			if (unknown.length > 0) {
				problems.push(
					`${row.lang}.${phase}: cites ${unknown.map((n) => `#${n}`).join(", ")}, absent from the issue snapshot (run --grid-issues=refresh)`,
				);
				continue;
			}
			if (cited.every((n) => states[String(n)] !== "OPEN")) {
				problems.push(
					`${row.lang}.${phase}: every cited issue is closed (${cited.map((n) => `#${n}`).join(", ")})`,
				);
			}
		}
	}
	return problems;
}
