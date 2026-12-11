/**
 * #6085: one table over every key pi-lens decides "is this the same finding"
 * with. A row is a pair of findings, a column is a surface that keys them, and
 * a cell says whether that surface treats the pair as ONE finding ("same") or
 * as TWO ("apart"), and why. The surfaces answer different questions, so the
 * columns do not all agree on a row; a cell where they should and do not is
 * the defect, and each such cell carries the issue's reason.
 *
 * Surfaces, each read through its production caller, never by calling a
 * private key:
 *
 * - `dedupe` and `delta`: the dispatcher's overlap dedupe and delta
 *   (`findingKey`), driven through `dispatchForFile` with mock runners;
 * - `lens`: `lens_diagnostics mode=full`'s merge of the stored rows and the
 *   server sweep (`diagnosticDedupKey`), through the real tool;
 * - `laneCopy`: `laneCopyStandsFor` (`laneKey`);
 * - `cascade`: `cascadeStillPresentSince` (`cascadeErrorKey`);
 * - `replay`: `admitBlockerReplay` (`replayIdentity`);
 * - `cited`: `retireWidgetCitedRows` (`citedRowKey`);
 * - `identity`, `folded`, `classKey`: the exported kernel keys
 *   (`findingIdentity`, `foldedFindingIdentity`, `findingClassKey`);
 * - `mark`: a disposition mark spelled from the displayed text.
 *
 * Fixtures: #4640 (one Pyright finding from its server and its CLI), #5816
 * (one tool's two messages at one place; two tools wording one finding
 * differently), #5367 (a message the cascade line cuts), #5412 (two rule-less
 * findings at one place) and #4484 (a finding that moves, and one whose message
 * cites its own line).
 *
 * Recurrence it prevents: five keys answering one question in two spellings
 * (15 fix PRs on this mechanism since 2026-09-01). A new surface that keys a
 * finding by its own rule joins the table or the kernel registry row refuses
 * it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	cascadeStillPresentSince,
	formatCascadeNeighborDiagnostics,
	recordDeliveredCascadeNeighbor,
	resetCascadePendingNeighbors,
} from "../../clients/cascade-format.js";
import {
	applyDispositions,
	markDisposition,
	_resetDeferredForTests,
	_resetStateCacheForTests,
} from "../../clients/diagnostic-dispositions.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import {
	createDispatchContext,
	RunnerRegistry,
	dispatchForFile,
} from "../../clients/dispatch/dispatcher.js";
import { laneCopyStandsFor } from "../../clients/dispatch/lane-copies.js";
import { findingClassKey } from "../../clients/dispatch/rule-id-normalize.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import {
	admitBlockerReplay,
	commitBlockerReplay,
	resetBlockerReplayState,
} from "../../clients/finding-delivery-gate.js";
import {
	crossLaneKey,
	displayedMessage,
	findingIdentity,
	foldedFindingIdentity,
} from "../../clients/finding-identity.js";
import {
	clearWidgetState,
	recordDiagnostics,
	retireWidgetCitedRows,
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

/** #5367: a message the cascade line prints cut (first line, 100 characters). */
const LONG_MESSAGE = `${"x".repeat(100)}-tail-${"y".repeat(50)}`;
const CUT_FINDING: Finding = {
	tool: "lsp",
	rule: "no-bad",
	message: LONG_MESSAGE,
	line: 1,
	column: 1,
};
const CUT_DISPLAYED: Finding = {
	...CUT_FINDING,
	message: displayedMessage(LONG_MESSAGE),
};

/** #4484: the same finding after an edit above it moved it. */
const MOVED_BEFORE: Finding = {
	tool: "eslint",
	rule: "no-eval",
	message: "eval is forbidden",
	line: 3,
	column: 1,
	id: "eslint:no-eval:3",
};
const MOVED_AFTER: Finding = {
	...MOVED_BEFORE,
	line: 5,
	id: "eslint:no-eval:5",
};
/** #4484 round 3: a message that cites its own line. */
const CITES_BEFORE: Finding = {
	tool: "helm-lint",
	rule: "error",
	message: "deploy.yaml:4: unexpected end of stream",
	line: 4,
	id: "helm-lint:4",
};
const CITES_AFTER: Finding = {
	...CITES_BEFORE,
	message: "deploy.yaml:6: unexpected end of stream",
	line: 6,
	id: "helm-lint:6",
};

/** #5416: two tools name one issue with their own rule ids. */
const UNUSED_ESLINT: Finding = {
	tool: "eslint",
	rule: "no-unused-vars",
	message: "'a' is assigned a value but never used.",
	line: 1,
	column: 7,
};
const UNUSED_BIOME: Finding = {
	tool: "biome",
	rule: "lint/correctness/noUnusedVariables",
	message: "This variable a is unused.",
	line: 1,
	column: 7,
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
					severity: "error",
					semantic: "blocking",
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
				writeIndex: 3,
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

// --- the other surfaces -----------------------------------------------------

function observeLaneCopy(a: Finding, b: Finding): Verdict {
	return laneCopyStandsFor([diag(a)])(diag(b)) ? "same" : "apart";
}

function observeCascade(a: Finding, b: Finding): Verdict {
	resetCascadePendingNeighbors();
	recordDeliveredCascadeNeighbor("/project/test.ts", [diag(a)], 1, Date.now());
	const since = cascadeStillPresentSince("/project/test.ts", diag(b), 2);
	resetCascadePendingNeighbors();
	return since === undefined ? "apart" : "same";
}

function observeReplay(a: Finding, b: Finding): Verdict {
	resetBlockerReplayState();
	const unconfirmed = (f: Finding): Diagnostic => ({
		...diag(f, "/project/test.ts"),
		unconfirmedBy: "typescript",
	});
	const decide = (f: Finding) =>
		admitBlockerReplay({
			surface: "withheld-line",
			filePath: "/project/test.ts",
			blockers: [unconfirmed(f)],
		});
	const first = decide(a);
	if (first.commit !== undefined) commitBlockerReplay(first.commit);
	const second = decide(b).shown;
	resetBlockerReplayState();
	return second === "suppress" ? "same" : "apart";
}

function observeCited(a: Finding, b: Finding): Verdict {
	clearWidgetState();
	const written = "/proj/written.yaml";
	const cited = "/proj/cited.yaml";
	recordDiagnostics(written, [diag(a, cited)]);
	const retired = retireWidgetCitedRows(written, [diag(b, cited)]);
	clearWidgetState();
	return retired === 1 ? "same" : "apart";
}

const observeIdentity = (a: Finding, b: Finding): Verdict =>
	findingIdentity(a) === findingIdentity(b) ? "same" : "apart";
const observeFolded = (a: Finding, b: Finding): Verdict =>
	foldedFindingIdentity(a) === foldedFindingIdentity(b) ? "same" : "apart";
const observeClassKey = (a: Finding, b: Finding): Verdict => {
	const at = (f: Finding) =>
		findingClassKey({
			tool: f.tool,
			rule: f.rule,
			filePath: "test.ts",
			line: f.line,
			column: f.column,
		});
	const key = at(a);
	return key !== undefined && key === at(b) ? "same" : "apart";
};

// --- the table --------------------------------------------------------------

interface Cell {
	verdict: Verdict;
	why: string;
}

interface Row {
	name: string;
	a: Finding;
	b: Finding;
	cells: Partial<
		Record<
			| "dedupe"
			| "delta"
			| "laneCopy"
			| "cascade"
			| "replay"
			| "cited"
			| "identity"
			| "folded"
			| "classKey",
			Cell
		>
	>;
}

const BY_TOOL_AND_MESSAGE =
	"a later look at one lane's finding: its tool, rule and message, so another tool's copy is another finding";
const WITHIN_ONE_LANE =
	"it names one lane's finding across turns by its own id and message, never another lane's copy";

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
			laneCopy: {
				verdict: "same",
				why: "the lane's copy stands where it flags the same normalized rule on the same line",
			},
			cascade: { verdict: "apart", why: WITHIN_ONE_LANE },
			replay: { verdict: "apart", why: BY_TOOL_AND_MESSAGE },
			cited: { verdict: "apart", why: BY_TOOL_AND_MESSAGE },
			identity: { verdict: "apart", why: BY_TOOL_AND_MESSAGE },
			folded: { verdict: "apart", why: BY_TOOL_AND_MESSAGE },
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
			laneCopy: {
				verdict: "same",
				why: "the lane key reads the rule and the line only",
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
			laneCopy: {
				verdict: "same",
				why: "the lane key is the rule on the line (#4509): which finding of the rule the server flagged is not asked",
			},
			cascade: { verdict: "apart", why: WITHIN_ONE_LANE },
			replay: { verdict: "apart", why: BY_TOOL_AND_MESSAGE },
			cited: { verdict: "apart", why: BY_TOOL_AND_MESSAGE },
			identity: { verdict: "apart", why: BY_TOOL_AND_MESSAGE },
			folded: { verdict: "apart", why: BY_TOOL_AND_MESSAGE },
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
			laneCopy: { verdict: "same", why: "the rule on the line" },
			identity: { verdict: "apart", why: BY_TOOL_AND_MESSAGE },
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
			cascade: { verdict: "apart", why: WITHIN_ONE_LANE },
			identity: { verdict: "apart", why: BY_TOOL_AND_MESSAGE },
		},
	},
	{
		name: "#5367 a message and the form the cascade line prints of it",
		a: CUT_FINDING,
		b: CUT_DISPLAYED,
		cells: {
			cascade: { verdict: "apart", why: WITHIN_ONE_LANE },
			identity: {
				verdict: "apart",
				why: "the anchor hashes the whole message, the display cuts it: the mark seam carries the alias (cell `mark`), the key stays exact",
			},
			folded: {
				verdict: "apart",
				why: "the cut drops text digits do not restore",
			},
		},
	},
	{
		name: "#4484 one finding after an edit above it moved its line",
		a: MOVED_BEFORE,
		b: MOVED_AFTER,
		cells: {
			dedupe: {
				verdict: "apart",
				why: "the place is part of a cross-lane copy: another line is another finding of the rule",
			},
			laneCopy: { verdict: "apart", why: "the line is in the lane key" },
			cascade: { verdict: "apart", why: "the observation keys the position" },
			replay: {
				verdict: "apart",
				why: "a replay is held back only for the same coordinates",
			},
			cited: { verdict: "apart", why: "a cited row is named by its line" },
			identity: {
				verdict: "same",
				why: "the line-agnostic identity survives a move (the widget's retention match)",
			},
			folded: { verdict: "same", why: "as the identity" },
		},
	},
	{
		name: "#4484 round 3 a message that cites its own line, moved",
		a: CITES_BEFORE,
		b: CITES_AFTER,
		cells: {
			identity: {
				verdict: "apart",
				why: "the identity keeps digits: another line number is another message",
			},
			folded: {
				verdict: "same",
				why: "the recorded-blocker carry folds digit runs, so a self-citing message keeps its identity when the line moves",
			},
		},
	},
	{
		name: "#5416 two tools' rules for one unused variable",
		a: UNUSED_ESLINT,
		b: UNUSED_BIOME,
		cells: {
			laneCopy: {
				verdict: "apart",
				why: "another rule on the line is another finding (#4509 review P45)",
			},
			identity: { verdict: "apart", why: BY_TOOL_AND_MESSAGE },
			classKey: {
				verdict: "same",
				why: "the class table is the one place where two tools' rules are one finding (#5416)",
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
		laneCopy: observeLaneCopy,
		cascade: observeCascade,
		replay: observeReplay,
		cited: observeCited,
		identity: observeIdentity,
		folded: observeFolded,
		classKey: observeClassKey,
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

	it("#5412 keeps a server's two rule-less findings at one place apart", async () => {
		const report = await lensReport(
			[],
			[server(SYNTAX_FIRST), server(SYNTAX_SECOND)],
			tmp,
		);
		expect(listedBy(report, SYNTAX_FIRST.message), report).toBe(1);
		expect(listedBy(report, SYNTAX_SECOND.message), report).toBe(1);
	});

	// Recurrence (#5816): the dispatcher keeps a lane that reports more messages
	// at a place than the standing one; the merge reads the same rule, so the
	// server's copy of the CLI's finding folds and its second message stays.
	it("#5816 lists a server's second message beside the CLI's one at the place", async () => {
		const second = { ...PYRIGHT_SERVER, message: "a second, distinct message" };
		const report = await lensReport(
			[PYRIGHT_CLI],
			[server(PYRIGHT_SERVER), server(second)],
			tmp,
		);
		expect(listedBy(report, PYRIGHT_MESSAGE), report).toBe(1);
		expect(listedBy(report, second.message), report).toBe(1);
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

// --- #5367: the mark anchor -------------------------------------------------

describe("the mark anchor (#6085, #5367)", () => {
	let dir: string;
	let previousDataDir: string | undefined;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6085-mark-"));
		previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(dir, "data");
		_resetDeferredForTests();
		_resetStateCacheForTests();
	});

	afterEach(() => {
		if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = previousDataDir;
		removeTempDirSync(dir);
	});

	// Recurrence (#5367): an agent marks the text the cascade line SHOWED, which
	// is not the message the anchor hashed. The finding keys stay exact (the
	// `identity` cell above); the mark seam is where the two spellings meet.
	it("a mark spelled from the cascade line's text drops the finding it was cut from", () => {
		const filePath = path.join(dir, "app.ts");
		const content = "const a = bad();\n";
		fs.writeFileSync(filePath, content);
		const target = {
			cwd: dir,
			filePath,
			tool: "lsp",
			rule: "no-bad",
			message: LONG_MESSAGE,
			line: 1,
			semantic: "warning" as const,
		};
		const output = formatCascadeNeighborDiagnostics(dir, [
			{
				filePath,
				reason: "imports",
				diagnostics: [
					{
						...diag(CUT_FINDING, filePath),
						severity: "warning",
						semantic: "warning",
					},
				],
				lspTouched: true,
			},
		]);
		// The text the agent was shown, read off the printed line.
		const printed = output
			.split("\n")
			.flatMap((row) => {
				const m = /^\s*line 1, col \d+(?: rule=\S+)?: (.*)$/.exec(row);
				return m ? [m[1]] : [];
			})
			.at(0);
		expect(printed, output).toBe(displayedMessage(LONG_MESSAGE));
		markDisposition(
			dir,
			{ ...target, message: printed ?? "", content },
			"suppress",
		);
		expect(applyDispositions([target], dir, filePath, content)).toEqual([]);
	});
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
