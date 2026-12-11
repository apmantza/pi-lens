/**
 * #6085: the cells of the surfaces this change moved onto one rule, each read
 * through its production caller, never by calling a private key. A row is a
 * pair of findings and a cell says whether the surface treats the pair as ONE
 * finding ("same") or TWO ("apart"), and why:
 *
 * - `dedupe` and `delta`: the dispatcher's overlap dedupe and delta
 *   (`crossLaneKey`, `standingFindings`), through `dispatchForFile` with mock
 *   runners;
 * - the `lens_diagnostics mode=full` merge of the stored rows and the server's
 *   sweep, through the real tool; its order cells are in
 *   `finding-identity-lens-orders.test.ts`.
 *
 * Fixtures: #4640 (one Pyright finding from its server and its CLI), #5816
 * (one tool's two messages at one place; two tools wording one finding
 * differently) and #5412 (two rule-less findings at one place).
 *
 * The keys this change leaves alone (`laneKey`, `cascadeErrorKey`, the replay,
 * cited-row and record-merge identities, the mark anchor) have their own tests
 * and are named in `clients/finding-identity.ts`, which says why each stays.
 *
 * Recurrence it prevents: two keys answering one question in two spellings
 * (15 fix PRs on this mechanism since 2026-09-01).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import {
	createDispatchContext,
	RunnerRegistry,
	dispatchForFile,
} from "../../clients/dispatch/dispatcher.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import {
	crossLaneKey,
	standingFindings,
} from "../../clients/finding-identity.js";
import {
	clearWidgetState,
	recordDiagnostics,
} from "../../clients/widget-state.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import { createMockRunner } from "../mocks/runner-factory.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { removeTempDirSync, setupTestEnvironment } from "./test-utils.js";

type Verdict = "same" | "apart";

/** One finding as a lane reports it. */
interface Finding {
	tool: string;
	rule?: string;
	message: string;
	line?: number;
	column?: number;
	id?: string;
	/** A stored row that is a warning, not a blocker (lens cells only). */
	warning?: true;
}

function diag(f: Finding, filePath = "test.ts"): Diagnostic {
	return {
		id: f.id ?? `${f.tool}:${f.rule ?? ""}:${f.line}:${f.column ?? 0}`,
		message: f.message,
		filePath,
		...(f.line !== undefined && { line: f.line }),
		...(f.column !== undefined && { column: f.column }),
		...(f.rule !== undefined && { rule: f.rule }),
		severity: "error",
		semantic: "blocking",
		tool: f.tool,
	};
}

// --- fixtures ---------------------------------------------------------------

const PYRIGHT_MESSAGE =
	'Type "Literal[\'s\']" is not assignable to declared type "int"';

/** #4640: one Pyright finding, from its CLI and from its language server. */
const PYRIGHT_CLI: Finding = {
	tool: "pyright",
	rule: "reportAssignmentType",
	message: PYRIGHT_MESSAGE,
	line: 1,
	column: 14,
};
const PYRIGHT_SERVER: Finding = {
	tool: "lsp",
	rule: "Pyright:reportAssignmentType",
	message: PYRIGHT_MESSAGE,
	line: 1,
	column: 14,
};
/**
 * The server words the same finding with a token the class heuristic reads
 * (`classifyDefect` scans the message for "token"), where the CLI does not:
 * the pair's rule, place and file are one, its defect class is two.
 */
const PYRIGHT_SERVER_REWORDED: Finding = {
	...PYRIGHT_SERVER,
	message: `${PYRIGHT_MESSAGE} (unexpected token)`,
};

/** #5816: one tool's two findings at one place and rule, one line-keyed id. */
const EVAL_FIRST: Finding = {
	tool: "eslint",
	rule: "no-eval",
	message: "first",
	line: 3,
	column: 1,
	id: "eslint:no-eval:3",
};
const EVAL_SECOND: Finding = { ...EVAL_FIRST, message: "second" };
/** #5816: another tool's wording of the first. */
const EVAL_OTHER_TOOL: Finding = {
	...EVAL_FIRST,
	tool: "reporter",
	message: "eval is forbidden",
	id: "reporter:no-eval:3",
};

/** #5412: two rule-less findings of one tool at one place. */
const SYNTAX_FIRST: Finding = {
	tool: "lsp",
	message: "Expected expression",
	line: 5,
	column: 1,
	id: "lsp:5-expected-expression",
};
const SYNTAX_SECOND: Finding = {
	...SYNTAX_FIRST,
	message: "Unexpected indentation",
	id: "lsp:5-unexpected-indentation",
};

// --- the dispatcher: findingKey ---------------------------------------------

/** What a write lists when each finding of `lanes` comes from its own tool's run. */
async function dispatchBlockers(
	facts: FactStore,
	...findings: Finding[]
): Promise<string[]> {
	const registry = new RunnerRegistry();
	const tools = [...new Set(findings.map((f) => f.tool))];
	for (const tool of tools)
		registry.register(
			createMockRunner({
				id: tool,
				appliesTo: ["jsts"],
				runResult: {
					status: "succeeded",
					diagnostics: findings
						.filter((f) => f.tool === tool)
						.map((f) => diag(f)),
					semantic: "blocking",
				},
			}),
		);
	const result = await dispatchForFile(
		createDispatchContext(
			"test.ts",
			"/project",
			{ getFlag: () => false },
			facts,
		),
		[{ mode: "all", runnerIds: tools }],
		registry,
	);
	return result.blockers.map((d) => `${d.tool}: ${d.message}`);
}

/** The overlap dedupe: are `a` and `b`, reported in one write, listed once? */
async function observeDedupe(a: Finding, b: Finding): Promise<Verdict> {
	const listed = await dispatchBlockers(new FactStore(), a, b);
	expect(listed.length, listed.join(" | ")).toBeGreaterThanOrEqual(1);
	expect(listed.length, listed.join(" | ")).toBeLessThanOrEqual(2);
	return listed.length === 1 ? "same" : "apart";
}

/** The delta: `a` was listed, then only `b` is reported; is `b` new? */
async function observeDelta(a: Finding, b: Finding): Promise<Verdict> {
	const facts = new FactStore();
	expect(await dispatchBlockers(facts, a)).toHaveLength(1);
	return (await dispatchBlockers(facts, b)).length === 0 ? "same" : "apart";
}

// --- lens_diagnostics: diagnosticDedupKey -----------------------------------

interface LensRow {
	source?: string;
	code?: string;
	message: string;
	line: number;
	column: number;
}

/** What `mode=full` lists when the server's sweep meets the stored rows. */
async function lensReport(
	stored: Finding[],
	sweep: LensRow[],
	dir: string,
	sweepFile?: string,
	storedFile?: string,
	sweepWriteIndex = 3,
): Promise<string> {
	const file = path.join(dir, "app.py");
	// Long enough for every fixture's line (a row past the end reads stale).
	fs.writeFileSync(file, "value: int = 's'\n".repeat(10));
	const past = (Date.now() - 60_000) / 1000;
	fs.utimesSync(file, past, past);
	if (stored.length > 0)
		expect(
			recordDiagnostics(
				storedFile ?? file,
				stored.map((f) => ({
					tool: f.tool,
					...(f.rule !== undefined && { rule: f.rule }),
					message: f.message,
					line: f.line,
					...(f.column !== undefined && { column: f.column }),
					severity: f.warning ? "warning" : "error",
					semantic: f.warning ? "warning" : "blocking",
				})),
				9,
			),
		).toBe(true);
	const service = makeLspServiceDouble({
		runWorkspaceDiagnostics: vi.fn(async () => [
			{
				filePath: sweepFile ?? file,
				// Older than the stored rows' write, so the store rejects it and the
				// stored rows stay to meet the sweep copy in the merge (#1993).
				writeIndex: sweepWriteIndex,
				count: sweep.length,
				diagnostics: sweep.map((row) => ({
					severity: 1,
					message: row.message,
					...(row.source !== undefined && { source: row.source }),
					...(row.code !== undefined && { code: row.code }),
					range: {
						start: { line: row.line - 1, character: row.column - 1 },
						end: { line: row.line - 1, character: row.column },
					},
				})),
			},
		]),
	});
	const tool = createLensDiagnosticsTool(
		{ readCache: vi.fn(() => undefined) } as never,
		() => dir,
		() => service as never,
	);
	const result = (await tool.execute(
		"1",
		{ mode: "full", paths: [file] },
		new AbortController().signal,
		null as never,
		{ cwd: dir } as never,
	)) as { content: Array<{ text: string }> };
	return result.content.map((c) => c.text).join("\n");
}

const listedBy = (report: string, message: string): number =>
	report.split("\n").filter((line) => line.includes(message)).length;

// --- the table --------------------------------------------------------------

interface Cell {
	verdict: Verdict;
	why: string;
}

interface Row {
	name: string;
	a: Finding;
	b: Finding;
	cells: Partial<Record<"dedupe" | "delta", Cell>>;
}

const ROWS: Row[] = [
	{
		name: "#4640 one Pyright finding from its CLI and its server",
		a: PYRIGHT_CLI,
		b: PYRIGHT_SERVER,
		cells: {
			dedupe: {
				verdict: "same",
				why: "one finding listed twice is the #4640 defect; the server's `Pyright:` prefix is the same rule",
			},
			delta: {
				verdict: "same",
				why: "a lane that goes silent must not make the other lane's copy a new blocker (#4629)",
			},
		},
	},
	{
		name: "#4640 the same pair, the server wording a class hint the CLI does not",
		a: PYRIGHT_CLI,
		b: PYRIGHT_SERVER_REWORDED,
		cells: {
			dedupe: {
				verdict: "same",
				why: "the two lanes word one finding differently by design; the defect class is read from the wording (and the tool), so it cannot tell a copy from another finding",
			},
			delta: {
				verdict: "same",
				why: "the delta reads the dedupe's key",
			},
		},
	},
	{
		name: "#4640 the same pair, the CLI stating no column and the server column 1",
		a: { ...PYRIGHT_CLI, column: undefined },
		b: { ...PYRIGHT_SERVER, column: 1 },
		cells: {
			dedupe: {
				verdict: "apart",
				why: "a lane that states no column says nothing about where: a pair that may be two findings stays apart, a duplicate being the cheaper error",
			},
		},
	},
	{
		name: "#4640 the same pair, the CLI stating no line and the server line 1",
		a: { ...PYRIGHT_CLI, line: undefined, column: 1 },
		b: { ...PYRIGHT_SERVER, line: 1, column: 1 },
		cells: {
			dedupe: {
				verdict: "apart",
				why: "a lane that states no line says nothing about where, as with the column",
			},
		},
	},
	{
		name: "#5816 one tool's two messages at one place and rule",
		a: EVAL_FIRST,
		b: EVAL_SECOND,
		cells: {
			dedupe: {
				verdict: "apart",
				why: "within a tool the message tells two findings apart; a merge here hides a blocker",
			},
		},
	},
	{
		name: "#5816 two tools wording one finding differently",
		a: EVAL_FIRST,
		b: EVAL_OTHER_TOOL,
		cells: {
			dedupe: {
				verdict: "same",
				why: "wordings differ between tools; the place and the rule say it is one finding",
			},
			delta: {
				verdict: "same",
				why: "the other tool's copy of a baseline finding is not new",
			},
		},
	},
	{
		name: "#5412 two rule-less findings of one tool at one place",
		a: SYNTAX_FIRST,
		b: SYNTAX_SECOND,
		cells: {
			dedupe: {
				verdict: "apart",
				why: "no rule says they are one finding; the producer's id hashes the message (#5412)",
			},
		},
	},
];

describe("finding identity table (#6085)", () => {
	const observers: Record<
		keyof Row["cells"],
		(a: Finding, b: Finding) => Verdict | Promise<Verdict>
	> = {
		dedupe: observeDedupe,
		delta: observeDelta,
	};

	for (const row of ROWS) {
		describe(row.name, () => {
			for (const [surface, cell] of Object.entries(row.cells) as Array<
				[keyof Row["cells"], Cell]
			>) {
				it(`${surface}: ${cell.verdict}`, async () => {
					expect(await observers[surface](row.a, row.b), cell.why).toBe(
						cell.verdict,
					);
				});
			}
		});
	}
});

// --- lens_diagnostics: the merge of stored rows and the sweep ---------------

describe("lens_diagnostics mode=full merge (#6085)", () => {
	let tmp: string;
	let previousDataDir: string | undefined;

	beforeEach(() => {
		clearWidgetState();
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-6085-").tmpDir);
		previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(tmp, ".data");
	});

	afterEach(() => {
		if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = previousDataDir;
		clearWidgetState();
		removeTempDirSync(tmp);
	});

	const server = (f: Finding): LensRow => {
		const [source, code] = (f.rule ?? "").split(":");
		return {
			...(f.rule !== undefined && { source, code }),
			message: f.message,
			line: f.line ?? 1,
			column: f.column ?? 1,
		};
	};

	it("#4640 lists one Pyright finding once: the CLI's stored row and the server's copy", async () => {
		const report = await lensReport(
			[PYRIGHT_CLI],
			[server(PYRIGHT_SERVER)],
			tmp,
		);
		expect(listedBy(report, PYRIGHT_MESSAGE), report).toBe(1);
	});

	// Recurrence: the dispatcher's key carries the class and this one does not,
	// so the same pair is two findings on one surface and one on the other.
	it("#4640 lists one finding once where the server words a class hint the CLI does not", async () => {
		const report = await lensReport(
			[PYRIGHT_CLI],
			[server(PYRIGHT_SERVER_REWORDED)],
			tmp,
		);
		expect(listedBy(report, PYRIGHT_MESSAGE), report).toBe(1);
	});

	// A blocker that disappears in a merge is the worst outcome (#5816): the
	// merge keeps the first row at a key and drops the rest, where the dispatcher
	// keeps one tool's messages apart.
	it("#5816 keeps a server's two messages at one place and rule apart", async () => {
		const row = (message: string): LensRow => ({
			source: "Pyright",
			code: "reportAttributeAccessIssue",
			message,
			line: 2,
			column: 5,
		});
		const report = await lensReport([], [row("first"), row("second")], tmp);
		expect(listedBy(report, "first"), report).toBe(1);
		expect(listedBy(report, "second"), report).toBe(1);
	});

	// A stored row meets the sweep's copy of it only where the stored rows
	// survive the merge. A sweep the store accepted retires them (#1993), so its
	// blocker stands. A sweep it rejected leaves them beside it, and every row of
	// that look is demoted (`markUnreconciledFindings`): no row is a blocker, so
	// the stored warning hides none. Master listed the stored row there and
	// dropped the sweep's copy and its second message (it kept one per place).
	// Recurrence: the stored copy outranking the sweep's blocker where the reader
	// would see a blocker.
	it("lists a sweep's blocker where the store accepted the sweep, beside a stored warning's message", async () => {
		const stored = {
			...PYRIGHT_CLI,
			line: 3,
			column: 5,
			warning: true as const,
		};
		const sweep = [
			{ ...server(PYRIGHT_SERVER), line: 3, column: 5 },
			{ ...server(PYRIGHT_SERVER), line: 3, column: 5, message: "other" },
		];
		const accepted = await lensReport(
			[stored],
			sweep,
			tmp,
			undefined,
			undefined,
			10,
		);
		expect(accepted, accepted).toContain("2 blocking");
		expect(listedBy(accepted, PYRIGHT_MESSAGE), accepted).toBe(1);

		clearWidgetState();
		const rejected = await lensReport([stored], sweep, tmp);
		expect(rejected, rejected).not.toContain("🔴");
		expect(listedBy(rejected, PYRIGHT_MESSAGE), rejected).toBe(1);
		expect(listedBy(rejected, "other"), rejected).toBe(1);
	});

	it("#5412 keeps a server's two rule-less findings at one place apart", async () => {
		const report = await lensReport(
			[],
			[server(SYNTAX_FIRST), server(SYNTAX_SECOND)],
			tmp,
		);
		expect(listedBy(report, SYNTAX_FIRST.message), report).toBe(1);
		expect(listedBy(report, SYNTAX_SECOND.message), report).toBe(1);
	});

	// The spelling case: the sweep names the file through a link, the stored row
	// through the real directory (#4689). The merge keys the path identity.
	it.skipIf(process.platform === "win32")(
		"lists a finding once when the sweep and the store spell its file two ways",
		async () => {
			const real = path.join(tmp, "real");
			fs.mkdirSync(real);
			const link = path.join(tmp, "link");
			fs.symlinkSync(real, link, "dir");
			const stored = path.join(real, "app.py");
			const swept = path.join(link, "app.py");
			fs.writeFileSync(stored, "value: int = 's'\n");
			const report = await lensReport(
				[PYRIGHT_CLI],
				[server(PYRIGHT_SERVER)],
				real,
				swept,
				stored,
			);
			expect(listedBy(report, PYRIGHT_MESSAGE), report).toBe(1);
		},
	);
});

// --- the file spelling: can two lanes hand the dispatcher one file two ways? -

describe("the dispatcher's file spelling (#6085)", () => {
	let tmp: string;
	beforeEach(() => {
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-6085-spell-").tmpDir);
	});
	afterEach(() => removeTempDirSync(tmp));

	// Recurrence: `findingKey` reads `d.filePath` as spelled, where its twin reads
	// the path identity. This pins that no production lane can make the spelling
	// differ: the runner executor resolves every diagnostic's path through
	// `resolveRunnerPath` before the dedupe reads it, so one file is one key.
	it.skipIf(process.platform === "win32").each([
		["relative", () => "app.ts"],
		["dot segment", () => "./app.ts"],
		["parent segment", () => "sub/../app.ts"],
		["absolute", (dir: string) => path.join(dir, "app.ts")],
		[
			"through a symlinked directory",
			(dir: string) => path.join(dir, "link", "app.ts"),
		],
	])(
		"one finding spelled %s by a second lane is listed once",
		async (_label, spell) => {
			fs.mkdirSync(path.join(tmp, "sub"));
			fs.writeFileSync(path.join(tmp, "app.ts"), "eval(x);\n");
			fs.symlinkSync(tmp, path.join(tmp, "link"), "dir");
			const registry = new RunnerRegistry();
			const lane = (tool: string, filePath: string) =>
				createMockRunner({
					id: tool,
					appliesTo: ["jsts"],
					runResult: {
						status: "succeeded",
						diagnostics: [
							{
								...diag({ ...EVAL_FIRST, tool, id: `${tool}:no-eval:3` }),
								filePath,
							},
						],
						semantic: "blocking",
					},
				});
			registry.register(lane("eslint", path.join(tmp, "app.ts")));
			registry.register(lane("reporter", spell(tmp)));
			const result = await dispatchForFile(
				createDispatchContext(
					path.join(tmp, "app.ts"),
					tmp,
					{ getFlag: () => false },
					new FactStore(),
				),
				[{ mode: "all", runnerIds: ["eslint", "reporter"] }],
				registry,
			);
			expect(result.blockers.map((d) => d.tool)).toHaveLength(1);
		},
	);
});

// --- the kernel's own cells: what the surfaces cannot reach ------------------

describe("crossLaneKey (#6085)", () => {
	const at = { filePath: "/p/a.ts", line: 3, column: 5 };

	// Recurrence: a rule-less finding keyed by nothing, or by the tool alone
	// where an id exists. Two tools' rule-less findings at one place are two
	// findings (the dispatcher's runners carry an id, the lens rows a tool).
	it("keys a rule-less finding by its id, then its tool", () => {
		expect(crossLaneKey({ ...at, id: "a:1" })).not.toBe(
			crossLaneKey({ ...at, id: "b:1" }),
		);
		expect(crossLaneKey({ ...at, tool: "a" })).not.toBe(
			crossLaneKey({ ...at, tool: "b" }),
		);
		expect(crossLaneKey({ ...at, id: "a:1", tool: "x" })).toBe(
			crossLaneKey({ ...at, id: "a:1", tool: "y" }),
		);
	});

	// Recurrence: the lens read `rule ?? tool`, so an empty rule keyed as "" and
	// two tools' findings with an empty rule merged. An empty rule is no rule.
	it("reads an empty rule as no rule", () => {
		expect(crossLaneKey({ ...at, rule: "", tool: "a" })).not.toBe(
			crossLaneKey({ ...at, rule: "", tool: "b" }),
		);
	});

	// Recurrence (#4629): a server's `<source>:<code>` and its CLI's `<code>`.
	it("reads a server's rule and its CLI's as one", () => {
		expect(crossLaneKey({ ...at, rule: "Pyright:reportAssignmentType" })).toBe(
			crossLaneKey({ ...at, rule: "reportAssignmentType" }),
		);
		expect(
			crossLaneKey({ ...at, rule: "Other:reportAssignmentType" }),
		).not.toBe(crossLaneKey({ ...at, rule: "reportAssignmentType" }));
	});

	it("keeps another file, line, column and rule apart", () => {
		const base = crossLaneKey({ ...at, rule: "r" });
		for (const other of [
			{ ...at, filePath: "/p/b.ts", rule: "r" },
			{ ...at, line: 4, rule: "r" },
			{ ...at, column: 6, rule: "r" },
			{ ...at, rule: "s" },
		])
			expect(crossLaneKey(other)).not.toBe(base);
	});
});

describe("standingFindings (#6085)", () => {
	interface Row {
		tool: string;
		message: string;
		/** The caller's rank of this copy: a higher one stands. */
		rank: number;
	}
	const row = (tool: string, message: string, rank = 1): Row => ({
		tool,
		message,
		rank,
	});
	const stand = (...rows: Row[]): string[] =>
		standingFindings(
			rows,
			(r) => ({ filePath: "/p/a.ts", line: 3, column: 1, rule: "r", ...r }),
			(r) => r.rank,
		).map((r) => [r.tool, r.message].join(":"));

	// Recurrence: a larger lane kept every row of its own, its copy of the
	// standing lane's row included (72 of 160 report orders listed one twice).
	it("lists a larger lane's copy of the standing lane's message once", () => {
		expect(stand(row("a", "x", 2), row("b", "x"), row("b", "y"))).toEqual([
			"a:x",
			"b:y",
		]);
	});

	// Recurrence: lanes that stand keep their own message once, so two larger
	// lanes that share one are not two rows.
	it("lists a message that two larger lanes share once, the first lane's", () => {
		expect(
			stand(
				row("a", "x", 2),
				row("b", "y"),
				row("b", "z"),
				row("c", "z"),
				row("c", "w"),
			),
		).toEqual(["a:x", "b:y", "b:z", "c:w"]);
	});

	// Recurrence: "the first in input order" read as the first lane's, so a later
	// row of an earlier lane outranked an earlier row of a later lane.
	it("takes the first copy in input order among larger lanes, not the first lane's", () => {
		expect(
			stand(
				row("s", "p", 2),
				row("a", "u"),
				row("b", "m"),
				row("a", "m"),
				row("b", "v"),
			),
		).toEqual(["s:p", "a:u", "b:m", "b:v"]);
	});

	// Recurrence: the larger lane's copy lost to the standing lane's regardless
	// of rank, so a blocker stood behind a warning of the same message.
	it("lets the best-ranked copy stand, the standing lane's on a tie", () => {
		expect(
			stand(
				row("a", "x", 1),
				row("a", "q", 5),
				row("b", "x", 3),
				row("b", "y"),
				row("b", "w"),
			),
		).toEqual(["a:q", "b:x", "b:y", "b:w"]);
		expect(stand(row("a", "x", 2), row("b", "x", 2), row("b", "y"))).toEqual([
			"a:x",
			"b:y",
		]);
	});

	// Recurrence (#5816): a wording that differs is another message, so a larger
	// lane's second wording stays beside the standing lane's.
	it("keeps another wording of a message when the second lane is larger", () => {
		expect(
			stand(row("a", "x", 2), row("b", "x reworded"), row("b", "y")),
		).toEqual(["a:x", "b:x reworded", "b:y"]);
	});

	// Recurrence (r4): PHPStan's `$foo` and `$Foo` are two variables at one
	// place, and a case fold listed one of them. Spacing alone tells nothing.
	it("folds a message's spacing, never its case", () => {
		expect(
			stand(row("a", "x  y", 2), row("a", " x y"), row("a", "X y")),
		).toEqual(["a:x  y", "a:X y"]);
	});
});
