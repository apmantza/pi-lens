/**
 * One edit, one answer (#6776): every scenario runs through pi's real session
 * and through the real Claude Code hooks, and each fact is pinned for both.
 *
 * A fact is one value (the hosts agree) or a `differs` row that quotes both
 * answers and says why. A `known defect` row fails when its defect is fixed as
 * well as when it gets worse: the fix turns the row into one value.
 *
 * Recurrence: #4938 and #6776. A rule was changed in one of the two paths and
 * the other kept the old answer, with every test of either path green.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	requestWarmAnalyze,
	turnEndStatusPathForCwd,
} from "../clients/mcp/ipc.js";
import {
	type Answer,
	CALLER,
	editAsClaudeCode,
	PROBE,
	pathWithoutCue,
	type Scenario,
	startHookedProject,
	throughMcp,
	throughPi,
} from "./support/one-edit-hosts.js";
import { piSessionFixture } from "./support/pi-session.js";
import { scaledTestTimeout } from "./support/test-timeout-scale.js";
import { ambientSocketNameIsShared } from "./support/socket-identity.js";

type Why =
	| `stated reason: ${string}`
	| `known defect: ${string} (#6776)`
	| `known defect in pi: ${string} (#6776)`;
interface Differs<T> {
	why: Why;
	pi: T;
	mcp: T;
}
type Row = { [K in keyof Answer]: Answer[K] | Differs<Answer[K]> };

const differs = <T>(why: Why, pi: T, mcp: T): Differs<T> => ({ why, pi, mcp });
const isDiffers = (fact: unknown): fact is Differs<unknown> =>
	typeof fact === "object" && fact !== null && "why" in fact;

const T = "src/target.ts";
const FN = "export function f(): number {\n\treturn a;\n}\n";
const base = `const a = 1;\n${FN}`;
/** Puts a finding on line 1 well away from the edit below it. */
const FAR = "// line\n".repeat(30);
/** The edit most scenarios make: new lines in `f`, the first naming PROBE. */
const edit = (...body: string[]) =>
	[
		"\treturn a;\n}\n",
		`${[`const ${PROBE} = a;`, ...body, `return ${PROBE} + 1;`]
			.map((line) => `\t${line}`)
			.join("\n")}\n} function ${CALLER}() { return f(); }\n`,
	] as const;
const clean = edit();
const bad = edit("mustNotCall();");
const says = (message: string) => ({
	items: [{ severity: 1, message, line: 0, code: 1 }],
	whenText: PROBE,
});

const CLEAN = "No issues across 1 file diagnosed this session. ✓";
const HINT =
	"💡 Refactor this pattern to a safer, explicit form matching project conventions.";
const TICK = "✓ JavaScript/TypeScript clean";
const HEAD =
	"Address 🔴 blockers before continuing; ℹ️ advisories are informational only. | ";
const HELD = `⚠ 1 file still holds a recorded blocker no check has retired, so no findings here is not a clean result: ${T} (1).`;
const gap = (what: string, file = T) =>
	`⚠ 1 file not checked, so no findings is not a clean result: ${file}: ${what}.`;
/** The header of the hook's answer: its count of what it lists. */
const counts = (blocking: number, warnings: number, file = T) =>
	`🔎 pi-lens: ${file} — ${blocking} blocking, ${warnings} warning(s), 0 advisory(ies)`;
const STOP = "🔴 STOP — 1 issue(s) must be fixed:";
const ADVISED = `${STOP} | → mustNotCall | ${HINT}`;
/** The report of a session that holds one blocking finding. */
const report = (found: string, files = 1) =>
	`${T}  🔴 1 blocking  cwd=<proj> | ${found} | Summary (${files} files diagnosed this session): | 🔴 1 blocking error`;
const WARNED = `${T}  1W  cwd=<proj> | Auxiliary summary (1 remaining — 1 warning across 1 file): | Tools: tree-sitter=1 | Rule types (1 active — all named; top 8 show file counts): | - tree-sitter:note [warning] ×1 | Inspect: run lens_diagnostics with auxiliary="full" or includeRules=["tool:rule"] (narrow with paths if truncated). | Summary (1 files diagnosed this session): | 1 warning`;
const UNSUPPORTED =
	"LSP may not cover these files; use a file-appropriate validator for unsupported or missing files.";
const unverified = (unchecked: number, scope: string) =>
	`Session cache unverified — not a clean verdict: 0 pending file(s), 0 stale finding(s), 0 requested file(s) without cached evidence, ${unchecked} file(s) no check completed on. Not active validation. | Next check: lens_diagnostics source=lsp scope=paths ${scope}. ${UNSUPPORTED}`;
const unchecked = (what: string, file = T) =>
	`${gap(what, file)} | ${unverified(1, `paths=["<proj>/${file}"]`)}`;
const NO_FILES = `No files diagnosed yet this session. | ${unverified(0, "with the changed paths")}`;

/** The change log of a run: its rows, and one project sequence step for each. */
const logged = (...rows: string[]) => [
	...rows,
	`project seq ${rows.map((_, at) => at + 1).join(",")}`,
];
/** pi's latency rows of one analysed edit, and the hook's. */
const PRE = "dispatch dispatch_complete before the edit";
const RUN = "dispatch dispatch_complete";
const edits = (...tools: string[]) =>
	differs(
		"known defect: the hook writes the dispatch row only, with no row that names the tool that edited (#6776)",
		[PRE, ...tools.flatMap((tool) => [RUN, `${tool} completed`])].join(", "),
		tools.map(() => RUN).join(", "),
	);
const quiet = (...pi: string[]) =>
	differs(
		"stated reason: a hook that prints for a clean file costs the agent a message per edit",
		pi,
		pi.map(() => ""),
	);
const hint = (pi: string[], mcp: string[]) =>
	differs(
		"known defect: the finding comes without its advice (#6776)",
		pi,
		mcp,
	);
/** The same gap in each host's words; the hook adds what its agent can run. */
const uncovered = (file: string, what: string, line: string, cause = "") =>
	differs(
		"stated reason: the same gap, and the hook counts it and names the tool its agent has for it",
		[`🟡 1 warning(s): | ${line}${cause}`],
		[`${counts(0, 1, file)} | ${hookGap(what, line, cause)}`],
	);
const hookGap = (what: string, line: string, cause = "") =>
	`⚠ not checked: ${what} (no findings is not a clean result) | ⚠ L? pi-lens: ${line}${cause} | (LSP diagnostics were skipped or deferred — run pilens_analyze on the warm MCP server for type errors)`;
const unavailable = (kind: string, stated = "") =>
	`Pi-lens ${kind} analysis unavailable — a language tool is missing, timed out, or failed to run, or the LSP server isn't ready yet, so this file was not fully checked (not a clean result).${stated}`;
const SILENT = "typescript silent (diagnostics are incomplete)";
const silent = uncovered(
	T,
	SILENT,
	"coverage: typescript silent — diagnostics are incomplete (not a clean result).",
	" | cause: typescript: no document diagnostics arrived within the wait budget.",
);

/** What a clean edit leaves; every scenario below states only what it changes. */
const cleanEdit: Row = {
	told: [""],
	notice: quiet(TICK),
	turnEnd: [""],
	worklist: [`${T} 3-5`],
	blockerRecord: "none",
	commit: "ran",
	changeLog: logged(`agent-edit ${T} 3-5 file seq 1`),
	session: CLEAN,
	graph: "semantic.source=review-graph f used by 1",
	wordIndex: differs(
		"known defect in pi: after one symbol_search the session keeps answering from that copy of the index (#6776)",
		"does not find the edit",
		"finds the edit",
	),
	runners: "lsp:succeeded tree-sitter:succeeded",
	stderr: [],
	editRow: edits("edit"),
};
const longer: Partial<Row> = {
	worklist: [`${T} 3-6`],
	changeLog: logged(`agent-edit ${T} 3-6 file seq 1`),
};
/** pi leaves a file with a blocker out of the graph; the hook's host has it. */
const ungraphed = differs(
	"known defect in pi: the graph does not get an edit that has a blocker (#6776)",
	"semantic.source=review-graph",
	"semantic.source=review-graph f used by 1",
);
const NO_HOOK =
	"known defect: pi-lens registers no PreToolUse hook, so nothing stops the commit (#6776)";
const held = (found: string, files = 1): Partial<Row> => ({
	blockerRecord: differs(
		"known defect: no held blocker is recorded (#6776)",
		`held: ${T}`,
		"none",
	),
	commit: differs(NO_HOOK, "refused", "ran"),
	session: differs(
		"known defect: the report does not say a blocker is held (#6776)",
		`${report(found, files)} | ${HELD}`,
		report(found, files),
	),
	// Neither host indexes a file while it has a blocker.
	wordIndex: "does not find the edit",
});
const RULE = "🔴 L4: RULE-FINDING [rule]";
const newError: Partial<Row> = {
	...longer,
	...held(RULE),
	told: ["error L4 RULE-FINDING"],
	notice: hint([ADVISED], [counts(1, 0)]),
	graph: ungraphed,
	runners: "lsp:succeeded tree-sitter:failed",
};
const far: Partial<Row> = {
	worklist: [`${T} 34-36`],
	changeLog: logged(`agent-edit ${T} 34-36 file seq 1`),
};
/** pi recovers what a shell command wrote; nothing calls the hook for it. */
const SHELL =
	"known defect: pi-lens registers its hook for Edit and Write only, so a shell write is never analysed (#6776)";
const shellWrite: Partial<Row> = {
	told: differs(SHELL, ["error L4 RULE-FINDING"], [""]),
	notice: differs(SHELL, [ADVISED], [""]),
	worklist: differs(SHELL, [`${T} 1-7`], ["empty"]),
	blockerRecord: differs(SHELL, `held: ${T}`, "none"),
	commit: differs(SHELL, "refused", "ran"),
	changeLog: differs<string[]>(
		SHELL,
		logged(`agent-write ${T} 1-7 file seq 1`),
		[],
	),
	session: differs(SHELL, `${report(RULE)} | ${HELD}`, NO_FILES),
	// pi's graph build races the shell write, so it has the edit on some runs.
	graph: differs(
		"known defect in pi: the graph may or may not get a shell write that has a blocker; no Bash hook is registered, so the MCP graph never has it (#6776)",
		expect.toBeOneOf([
			"semantic.source=review-graph",
			"semantic.source=review-graph f used by 1",
		]),
		"semantic.source=review-graph",
	),
	wordIndex: "does not find the edit",
	runners: differs(
		SHELL,
		"lsp:succeeded tree-sitter:failed tree-sitter:succeeded",
		"",
	),
	editRow: differs(SHELL, `${PRE}, ${RUN}, write completed`, "none"),
};

const CASES: Record<
	string,
	Scenario & { row: Partial<Row>; analyze?: string }
> = {
	"a clean file": { files: { [T]: base }, turns: [[[T, ...clean]]], row: {} },
	"a new error": {
		files: { [T]: base },
		turns: [[[T, ...bad]]],
		row: newError,
	},
	"an old server error": {
		files: { [T]: base },
		server: { ...says("SERVER-FINDING"), whenText: "export" },
		turns: [[[T, ...clean]]],
		row: {
			...held("🔴 L1: SERVER-FINDING [scripted:1]"),
			told: ["error L1 SERVER-FINDING"],
			notice: differs(
				"stated reason: each host words its count of the findings its own way",
				[`${STOP} | → const a = 1;`],
				[counts(1, 0)],
			),
			graph: ungraphed,
			runners: "lsp:failed tree-sitter:succeeded",
		},
	},
	"an old rule error": {
		files: { [T]: `mustNotCall();\n${FAR}${base}` },
		turns: [[[T, ...clean]]],
		row: {
			...far,
			told: differs(
				"stated reason: pi tells a rule error outside the edited lines as one that does not block (the notice); the hook tells it as a blocker",
				[""],
				["error L1 RULE-FINDING"],
			),
			notice: differs(
				"stated reason: nobody saw the old bytes, so pi does not hold the write or a commit for it",
				[
					`ℹ 1 error in ${T} does not block: | L1: [rule] RULE-FINDING | 💡 Fix: Refactor this pattern to a safer, explicit form matching project conventions.`,
				],
				[counts(1, 0)],
			),
			session: differs(
				"known defect in pi: the session report does not list an error that does not block (#6776)",
				CLEAN,
				report("🔴 L1: RULE-FINDING [rule]"),
			),
			runners: differs(
				"stated reason: pi's rule check judges the edited lines, and the dispatcher tells what it withheld",
				"lsp:succeeded tree-sitter:succeeded",
				"lsp:succeeded tree-sitter:failed",
			),
			wordIndex: "does not find the edit",
		},
	},
	"a new warning": {
		files: { [T]: base },
		turns: [[[T, ...edit("betterNotCall();")]]],
		row: {
			...longer,
			told: ["warning L4 NOTE-FINDING"],
			notice: differs(
				"stated reason: each host words its count of the findings its own way",
				["⚠ JavaScript/TypeScript: 1 new warning, no blockers"],
				[counts(0, 1)],
			),
			turnEnd: differs(
				"known defect: the turn end does not count the new warning (#6776)",
				[
					"ℹ️ Advisory — no action required this turn: | Code-quality warnings introduced/touched this turn: 1 across 1 file(s). | Top rules: note×1 | Use lens_diagnostics with mode=delta to inspect these warnings. | No action required unless you are already refactoring these areas. | Raw report (only if you need the JSON): <data>/cache/code-quality-warnings.json",
				],
				[""],
			),
			session: WARNED,
		},
	},
	// Recurrence (#6801 review F1): the listed old error took the place of the
	// write's status line, so the agent was not told of its own new warning.
	"a new warning beside an old rule error": {
		files: { [T]: `mustNotCall();\n${FAR}${base}` },
		turns: [[[T, ...edit("betterNotCall();")]]],
		row: {
			told: differs(
				"stated reason: pi tells a rule error outside the edited lines as one that does not block (the notice); the hook tells it as a blocker",
				["warning L35 NOTE-FINDING"],
				["error L1 RULE-FINDING; warning L35 NOTE-FINDING"],
			),
			notice: differs(
				"stated reason: nobody saw the old bytes, so pi does not hold the write or a commit for the old error",
				[
					`ℹ 1 error in ${T} does not block: | L1: [rule] RULE-FINDING | 💡 Fix: Refactor this pattern to a safer, explicit form matching project conventions. | ⚠ JavaScript/TypeScript: 1 new warning, no blockers`,
				],
				[counts(1, 1)],
			),
			turnEnd: differs(
				"known defect: the turn end does not count the new warning (#6776)",
				[expect.stringContaining("introduced/touched this turn: 1 across")],
				[""],
			),
			session: differs(
				"known defect in pi: the session report does not list an error that does not block (#6776)",
				WARNED,
				expect.stringContaining(
					"🔴 1 blocking  1W  cwd=<proj> | 🔴 L1: RULE-FINDING [rule]",
				),
			),
			worklist: [`${T} 34-37`],
			changeLog: logged(`agent-edit ${T} 34-37 file seq 1`),
			runners: differs(
				"stated reason: pi's rule check judges the edited lines, and the dispatcher tells what it withheld",
				"lsp:succeeded tree-sitter:succeeded",
				"lsp:succeeded tree-sitter:failed",
			),
			wordIndex: "does not find the edit",
		},
	},
	"an old warning": {
		files: { [T]: `betterNotCall();\n${FAR}${base}` },
		turns: [[[T, ...clean]]],
		row: {
			...far,
			told: differs(
				"known defect: a warning older than the edit is told (#6776)",
				[""],
				["warning L1 NOTE-FINDING"],
			),
			notice: differs(
				"known defect: the old warning is listed, not counted (#6776)",
				[
					"⚠ JavaScript/TypeScript: no blockers | pi-lens cannot tell whether 1 note is new; not listed.",
				],
				[counts(0, 1)],
			),
			session: WARNED,
		},
		// Asked for by name, a file's old warnings are listed: the rule above is
		// the after-edit hook's only.
		analyze: `${T} [warm] — 0 blocking, 1 warning(s), 0 advisory(ies), 1 total · lsp 0 (succeeded) | diag severity=warning`,
	},
	"a fixed blocker": {
		files: { [T]: base },
		turns: [[[T, ...bad]], [[T, "\tmustNotCall();\n", ""]]],
		row: {
			told: ["error L4 RULE-FINDING", ""],
			notice: hint([ADVISED, TICK], [counts(1, 0), ""]),
			turnEnd: differs(
				"known defect: the turn end does not say the blocker is gone (#6776)",
				[
					"",
					`Resolved this turn: ${T} (1 blocker(s) cleared by the 1st write)`,
				],
				["", ""],
			),
			worklist: [`${T} 3-6`, `${T} 4-4`],
			changeLog: logged(
				`agent-edit ${T} 3-6 file seq 1`,
				`agent-edit ${T} 4-4 file seq 2`,
			),
			runners:
				"lsp:succeeded lsp:succeeded tree-sitter:failed tree-sitter:succeeded",
			editRow: edits("edit", "edit"),
		},
	},
	"a linked path": {
		files: { [T]: base },
		links: { lnk: "src" },
		turns: [[["lnk/target.ts", ...clean]]],
		// One worklist entry for the real file; the change log keeps the spelling
		// the agent used, and neither index has the edit under its real name.
		row: {
			changeLog: logged("agent-edit lnk/target.ts 3-5 file seq 1"),
			wordIndex: "does not find the edit",
		},
	},
	"a file outside the project": {
		files: { [T]: base, "../outside.ts": base },
		turns: [[["../outside.ts", ...clean]]],
		row: {
			notice: differs(
				"stated reason: silence would read as clean to an agent without pi's status line",
				[""],
				[expect.stringContaining("the file is outside this session's project")],
			),
			worklist: ["empty"],
			changeLog: [],
			session: differs(
				"stated reason: only the hook's host was asked about the file, so only it lists it as unchecked",
				NO_FILES,
				expect.stringContaining("the file is outside this session's project"),
			),
			graph: "semantic.source=review-graph",
			wordIndex: "does not find the edit",
			runners: "",
			editRow: "none",
		},
	},
	"an ignored file": {
		files: { "gen/x.ts": base, ".gitignore": "gen/\n" },
		target: "gen/x.ts",
		turns: [[["gen/x.ts", ...bad]]],
		row: {
			notice: differs(
				"stated reason: silence would read as clean to an agent without pi's status line",
				[""],
				[
					"🔎 pi-lens: gen/x.ts — ignored: ignored by project ignore config (not analyzed)",
				],
			),
			worklist: ["empty"],
			changeLog: [],
			session: NO_FILES,
			graph: "semantic.source=none",
			wordIndex: "does not find the edit",
			runners: "",
			editRow: "none",
		},
	},
	"a missing server": {
		files: { [T]: base },
		serverMissing: true,
		turns: [[[T, ...clean]]],
		row: {
			notice: uncovered(
				T,
				"no primary language server answered (it could not be started, or was still starting)",
				unavailable("jsts"),
			),
			session: unchecked(
				"no primary language server answered (it could not be started, or was still starting)",
			),
			runners: "lsp:skipped tree-sitter:succeeded",
		},
	},
	"a missing linter": {
		files: { "q.cue": "package q\na: 1\n" },
		target: "q.cue",
		turns: [[["q.cue", "a: 1", "a: 2"]]],
		row: {
			notice: uncovered(
				"q.cue",
				"no primary language server answered (it is disabled in config by lsp.disabledServers or lsp.servers.<id>.enabled)",
				unavailable("cue", " Stated: cue-vet: not installed."),
			),
			session: unchecked(
				"no primary language server answered (it is disabled in config by lsp.disabledServers or lsp.servers.<id>.enabled)",
				"q.cue",
			),
			commit: differs(
				"stated reason: pi appends its unconfirmed notice to the commit's result",
				"ran | ⚠ CUE unconfirmed — no primary language server answered (it is disabled in config by lsp.disabledServers or lsp.servers.<id>.enabled)",
				"ran",
			),
			// pi takes no pre-edit capture of a file its lint runners skip.
			editRow: differs(
				"known defect: the hook writes the dispatch row only, with no row that names the tool that edited (#6776)",
				`${RUN}, edit completed`,
				RUN,
			),
			worklist: ["q.cue 2-2"],
			changeLog: logged("agent-edit q.cue 2-2 file seq 1"),
			graph: "semantic.source=none",
			// The edit does not name PROBE.
			wordIndex: "does not find the edit",
			runners: "cue-vet:skipped lsp:skipped",
		},
	},
	"a broken importer": {
		files: {
			[T]: base,
			"src/user.ts": 'import { f } from "./target";\nexport const u = f();\n',
		},
		server: { ...says("IMPORTER-FINDING"), whenText: "import { f }" },
		turns: [[[T, "function f", `function ${PROBE}`]]],
		row: {
			...held(""),
			graph: "semantic.source=review-graph",
			turnEnd: differs(
				"known defect: the importer's error is never told (#6776)",
				[
					`${HEAD}🕸️ Impact cascade from edited file: | Direct importers: user.ts | Check next: user.ts | Risk: exported symbol changed | 📐 Cascade errors in 1 neighbor file(s) — fix before finishing turn: | <diagnostics file="src/user.ts" reason="imports"> | line 1, col 1 rule=scripted:1: IMPORTER-FINDING | </diagnostics> || ${HEAD}📐 Cascade errors from an earlier turn, not re-checked this turn — still unresolved until a cascade or an edit shows them gone: | • src/user.ts: 1 error(s) unresolved`,
				],
				[""],
			),
			blockerRecord: differs(
				"known defect: no held blocker is recorded (#6776)",
				`held: ${T},src/user.ts`,
				"none",
			),
			session: differs(
				"known defect: the importer's error is not in the report (#6776)",
				`src/user.ts  🔴 1 blocking  cwd=<proj> | 🔴 L1: IMPORTER-FINDING [scripted:1] | Summary (2 files diagnosed this session): | 🔴 1 blocking error`,
				CLEAN,
			),
			worklist: [`${T} 2-2`],
			changeLog: logged(`agent-edit ${T} 2-2 file seq 1`),
			wordIndex: cleanEdit.wordIndex,
		},
	},
	"a silent server": {
		files: { [T]: base },
		server: { silent: true },
		turns: [[[T, ...clean]]],
		row: {
			notice: silent,
			session: unchecked(SILENT),
			runners: "lsp:skipped tree-sitter:succeeded",
		},
	},
	"a late answer": {
		files: { [T]: base },
		server: { ...says("LATE-FINDING"), push: true, delayMs: 9_000 },
		lateAnswer: true,
		turns: [[[T, ...clean]], []],
		row: {
			...held(""),
			notice: silent,
			turnEnd: [
				"",
				`${HEAD}Unresolved from this turn — ${T}: | 🔴 STOP — 1 issue(s) must be fixed: | L1: LATE-FINDING`,
			],
			blockerRecord: differs(
				"known defect: no held blocker is recorded (#6776)",
				"held: ",
				"none",
			),
			session: `${report("🔴 L1: LATE-FINDING [scripted:1]")} | ${HELD}`,
			wordIndex: cleanEdit.wordIndex,
			runners: "lsp:skipped tree-sitter:succeeded",
		},
	},
	// pi runs two edits of one message side by side. Two source files would race
	// for the one language server, so the second file is one nothing checks.
	"two edits in one turn": {
		files: { [T]: base, "notes.txt": base },
		turns: [
			[
				[T, ...bad],
				["notes.txt", ...clean],
			],
		],
		row: {
			...newError,
			...held(RULE, 2),
			told: ["error L4 RULE-FINDING", ""],
			notice: differs(
				"known defect: the finding comes without its advice; the gap is each host's words (#6776)",
				[ADVISED, "⚠ .txt unconfirmed — no analyzer handles this file type"],
				[
					counts(1, 0),
					`${counts(0, 0, "notes.txt")} | ⚠ not checked: no analyzer handles this file type (no findings is not a clean result)`,
				],
			),
			session: differs(
				"known defect: the report does not say a blocker is held (#6776)",
				`${report(RULE, 2)} | ${HELD} | ${gap("no analyzer handles this file type", "notes.txt")}`,
				`${report(RULE, 2)} | ${gap("no analyzer handles this file type", "notes.txt")}`,
			),
			worklist: [`notes.txt 3-5; ${T} 3-6`],
			changeLog: logged(
				"agent-edit notes.txt 3-5 file seq 1",
				`agent-edit ${T} 3-6 file seq 1`,
			),
		},
	},
	"the same bytes again": {
		files: { [T]: base },
		turns: [[[T, ...bad]], [[T, base.replace(...bad)]]],
		row: {
			...newError,
			runners:
				"lsp:succeeded lsp:succeeded tree-sitter:failed tree-sitter:failed",
			told: differs(
				"stated reason: the hook cannot see what its agent was told, and an error may repeat",
				["error L4 RULE-FINDING", ""],
				["error L4 RULE-FINDING", "error L4 RULE-FINDING"],
			),
			notice: hint(
				[ADVISED, "🔴 Still unfixed: 1 blocker reported earlier (L4 rule)."],
				[counts(1, 0), counts(1, 0)],
			),
			graph: "semantic.source=review-graph f used by 1",
			turnEnd: ["", ""],
			worklist: [`${T} 3-6`, `${T} 1-7`],
			changeLog: logged(
				`agent-edit ${T} 3-6 file seq 1`,
				`agent-write ${T} 1-7 file seq 2`,
			),
			editRow: edits("edit", "write"),
		},
	},
	"a script write": {
		files: { [T]: base },
		turns: [[{ shell: `cat > ${T} <<'EOF'\n${base.replace(...bad)}EOF` }]],
		row: shellWrite,
	},
	"an untrusted project": {
		files: { [T]: base },
		untrusted: true,
		server: says("SERVER-FINDING"),
		turns: [[[T, ...bad]]],
		row: {
			...newError,
			told: differs(
				"stated reason: an MCP host has no trust answer to read, so the server runs (#4300)",
				["error L4 RULE-FINDING"],
				["error L1 SERVER-FINDING; error L4 RULE-FINDING"],
			),
			notice: differs(
				"known defect: the finding comes without its advice; only pi has a trust gap to tell (#6776)",
				[
					`${ADVISED} | 🟡 1 warning(s): | Pi-lens jsts analysis unavailable — lsp: it can run the project's own code, and pi has not trusted the project, so this file was not checked (not a clean result).`,
				],
				[counts(2, 0)],
			),
			session: differs(
				"known defect: the report does not say a blocker is held; only pi has a trust gap to tell (#6776)",
				`${report(RULE)} | ${HELD} | ${gap("no primary language server answered (it was refused because the project is not trusted)")}`,
				`${T}  🔴 2 blocking  cwd=<proj> | 🔴 L1: SERVER-FINDING [scripted:1] | ${RULE} | Summary (1 files diagnosed this session): | 🔴 2 blocking errors`,
			),
			runners: differs(
				"stated reason: an MCP host has no trust answer to read, so the server runs (#4300)",
				"lsp:skipped tree-sitter:failed",
				"lsp:failed tree-sitter:failed",
			),
		},
	},
};

const fixture = piSessionFixture();
const side = (row: Row, host: "pi" | "mcp"): Record<string, unknown> =>
	Object.fromEntries(
		Object.entries(row).map(([fact, value]) => [
			fact,
			isDiffers(value) ? value[host] : value,
		]),
	);

const run = (name: string) => {
	const { row: _row, analyze: _analyze, ...scenario } = CASES[name];
	const dir = name.replaceAll(" ", "-");
	return Promise.all([
		throughPi(fixture.root, dir, scenario),
		throughMcp(fixture.root, dir, scenario),
	]);
};
const LIMIT = scaledTestTimeout(60_000);

// A name shared by another process on this machine would answer for ours.
describe.skipIf(ambientSocketNameIsShared())("one edit, pi and MCP", () => {
	// This scenario takes the process's first pi session: in a process that quit
	// one and starts another (no real pi does) late answers are not taken in.
	const LATE = "a late answer";
	let late: Awaited<ReturnType<typeof run>>;
	beforeAll(async () => {
		// Each scenario waits for the graph file; it need not take 1.5 s.
		vi.stubEnv("PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS", "50");
		// Both hosts and the servers they start resolve tools on this PATH.
		vi.stubEnv("PATH", pathWithoutCue(fixture.root));
		late = await run(LATE);
	}, LIMIT);
	afterAll(() => {
		vi.unstubAllEnvs();
	});

	it.each(Object.entries(CASES))(
		"%s",
		async (name, { row, analyze }) => {
			const expected: Row = { ...cleanEdit, ...row };
			const [pi, { analyze: asked, ...mcp }] =
				name === LATE ? late : await run(name);
			expect({ pi, mcp }).toEqual({
				pi: side(expected, "pi"),
				mcp: side(expected, "mcp"),
			});
			if (analyze) expect(asked).toBe(analyze);
		},
		LIMIT,
	);
});

// The deliveries only a hook has: an event reported twice, late or without the
// lines, by a hook of another version, or beside a live pi session. Recurrence
// (#6776): every one of these counted the whole file and logged nothing.
describe.skipIf(ambientSocketNameIsShared())(
	"what the after-edit hook records",
	() => {
		const TEXT = `import a from "x";\n${"// line\n".repeat(20)}one\ntwo\nthree\n`;
		const WHOLE = "1-25 importsChanged";
		const NAMES = "twice again gone odd failed old held edited asked".split(
			" ",
		);
		const file = (name: string) => `src/${name}.ts`;
		let project: Awaited<ReturnType<typeof startHookedProject>>;
		const change = (name: string, from: string, to?: string) =>
			editAsClaudeCode(path.join(project.proj, file(name)), from, to);
		beforeAll(async () => {
			project = await startHookedProject(
				fixture.root,
				Object.fromEntries(NAMES.map((name) => [file(name), TEXT])),
			);
		}, LIMIT);
		afterAll(() => project?.dispose());

		it("two edits of one file in one turn: both, once each", async () => {
			await project.edited(change("twice", "one\n", "1\n"));
			await project.edited(change("twice", "three\n", "3\n"));
			expect(project.recordOf(file("twice"))).toEqual({
				worklist: "src/twice.ts 22-22,24-24",
				changeLog: [
					"agent-edit src/twice.ts 22-22 file seq 1",
					"agent-edit src/twice.ts 24-24 file seq 2",
				],
			});
		});

		it("one edit reported by two hooks side by side: once", async () => {
			const event = change("again", "one\n", "1\n");
			await Promise.all([project.edited(event), project.edited(event)]);
			expect(project.recordOf(file("again"))).toEqual({
				worklist: "src/again.ts 22-22",
				changeLog: ["agent-edit src/again.ts 22-22 file seq 1"],
			});
		});

		it("a written file that is gone: a change, with no line to check", async () => {
			const event = change("gone", "one\n");
			fs.unlinkSync(path.join(project.proj, file("gone")));
			await project.edited(event);
			expect(project.recordOf(file("gone"))).toEqual({
				worklist: "no entry",
				changeLog: ["agent-write src/gone.ts no range file seq 1"],
			});
		});

		// #6833 review F1: past the 8 MiB read limit it was an edit of line 1.
		// Text, for the analysis of a source file this long takes minutes.
		it("a written file of 9 MiB: every line of it", async () => {
			const at = path.join(project.proj, "big.txt");
			await project.edited(
				editAsClaudeCode(at, "1234567890\n".repeat(900_000)),
			);
			expect(project.recordOf("big.txt")).toEqual({
				worklist: "big.txt 1-900001",
				changeLog: ["agent-write big.txt 1-900001 file seq 1"],
			});
		});

		it("a hook edit of one file, a question about another: only the edit", async () => {
			await project.edited(change("edited", "one\n", "1\n"));
			await project.ask(file("asked"));
			expect(project.recordOf(file("edited")).worklist).toBe(
				"src/edited.ts 22-22",
			);
			expect(project.recordOf(file("asked"))).toEqual({
				worklist: "no entry",
				changeLog: [],
			});
		});

		it.each([
			["odd", "a patch that does not add up", { structuredPatch: [{}] }],
			["failed", "an answer that is an error text", "String not found"],
		])("%s: %s counts the whole file", async (name, _why, answer) => {
			await project.edited({
				...change(name, "one\n", "1\n"),
				tool_response: answer,
			});
			expect(project.recordOf(file(name))).toEqual({
				worklist: `${file(name)} ${WHOLE}`,
				changeLog: [`agent-edit ${file(name)} 1-25 file seq 1`],
			});
		});

		// A released hook (v4.9.1) sends `{file, cwd}` and nothing else: the
		// socket's caller is a hook, so its edit must not be lost.
		it("an old hook: an edit with unknown lines", async () => {
			change("old", "one\n", "1\n");
			const at = path.join(project.proj, file("old"));
			const reply = await requestWarmAnalyze(project.proj, at);
			expect(reply?.filePath).toBe(at);
			expect(project.recordOf(file("old"))).toEqual({
				worklist: `src/old.ts ${WHOLE}`,
				changeLog: ["agent-tool:unknown src/old.ts 1-25 file seq 1"],
			});
		});

		it("beside a live pi session: in this session's own part of the worklist", async () => {
			const pi = {
				files: {
					"src/pi.ts": {
						modifiedRanges: [{ start: 1, end: 1 }],
						importsChanged: false,
						lastEdit: new Date().toISOString(),
					},
				},
				turnCycles: 0,
				maxCycles: 3,
				lastUpdated: new Date().toISOString(),
				sessionId: "pi-live",
				owner: {
					kind: "pi",
					id: "pi-live",
					pid: process.pid,
					lastSeen: new Date().toISOString(),
				},
			};
			await project.edited(change("held", "one\n", "1\n"));
			const ours = fs.readFileSync(project.turnState, "utf8");
			fs.writeFileSync(project.turnState, JSON.stringify(pi));
			await project.edited(change("held", "two\n", "2\n"));
			const { sessions, ...envelope } = JSON.parse(
				fs.readFileSync(project.turnState, "utf8"),
			);
			// The other cases read this session's worklist, in any order.
			fs.writeFileSync(project.turnState, ours);
			expect(envelope).toMatchObject({ files: pi.files, owner: pi.owner });
			expect(Object.values(sessions)).toEqual([
				expect.objectContaining({
					owner: expect.objectContaining({ kind: "mcp" }),
					files: {
						"src/held.ts": expect.objectContaining({
							modifiedRanges: [{ start: 23, end: 23 }],
						}),
					},
				}),
			]);
			expect(project.recordOf(file("held")).changeLog).toEqual([
				"agent-edit src/held.ts 22-22 file seq 1",
				"agent-edit src/held.ts 23-23 file seq 2",
			]);
		});
	},
);

const NOTHING =
	"Nothing was checked: no file is on the turn-end list. Pass `files` with the paths you edited.";

// Who says a call followed an edit: the payload's event, else `--hook`.
// Recurrence (#6776): every call of the bin, a hand-typed one too, was logged as
// an edit.
const SAID = [
	["edit", ["--hook"], "PostToolUse", "Edit", "agent-edit"],
	["write", [], "PostToolUse", "Write", "agent-write"],
	["many", [], "PostToolUse", "MultiEdit", "agent-tool:MultiEdit"],
	["reading", [], "PostToolUse", "Read", undefined],
	["unnamed", [], "PostToolUse", undefined, undefined],
	["before", ["--hook"], "PreToolUse", "Edit", undefined],
	["failure", ["--hook"], "PostToolUseFailure", "Edit", undefined],
	["eventless", ["--hook"], "", "Edit", undefined],
	["hooked", ["--hook", "--file"], undefined, undefined, "agent-tool:unknown"],
	["typed", ["--file"], undefined, undefined, undefined],
] as const;

describe.skipIf(ambientSocketNameIsShared()).each(["warm", "cold"])(
	"which calls of the bin are an edit, %s",
	(server) => {
		let project: Awaited<ReturnType<typeof startHookedProject>>;
		const file = (name: string) => "src/" + name + ".ts";
		beforeAll(async () => {
			project = await startHookedProject(
				path.join(fixture.root, server),
				Object.fromEntries(
					SAID.map(([name]) => [file(name), "mustNotCall();\n"]),
				),
			);
			if (server === "cold") await project.kill();
		}, LIMIT);
		afterAll(() => project?.dispose());

		it.each(SAID)(
			"%s",
			async (name, args, event, tool, source) => {
				const at = path.join(project.proj, file(name));
				const told = await project.cli(
					args.map((arg) => (arg === "--file" ? "--file=" + at : arg)),
					event === undefined
						? undefined
						: {
								...(event && { hook_event_name: event }),
								tool_name: tool,
								tool_input: { file_path: at },
							},
				);
				expect(told).toContain("RULE-FINDING");
				// A cold fallback is no session and records nothing (#5987).
				const recorded = server === "warm" && source !== undefined;
				expect(project.recordOf(file(name))).toEqual({
					// A Write is the one whole file whose imports are not assumed changed.
					worklist: recorded
						? file(name) +
							(source === "agent-write" ? " 1-2" : " 1-2 importsChanged")
						: "no entry",
					changeLog: recorded
						? [expect.stringContaining(source + " " + file(name) + " ")]
						: [],
				});
			},
			LIMIT,
		);
	},
);

describe.skipIf(ambientSocketNameIsShared())("a turn nobody edited in", () => {
	let project: Awaited<ReturnType<typeof startHookedProject>>;
	beforeAll(async () => {
		project = await startHookedProject(path.join(fixture.root, "quiet"), {
			"src/asked.ts": "mustNotCall();\n",
		});
	}, LIMIT);
	afterAll(() => {
		// The Stop hook's status file is in the temp folder itself.
		if (project)
			fs.rmSync(turnEndStatusPathForCwd(project.proj), { force: true });
		project?.dispose();
	});

	it("says nothing was checked when asked, and nothing to the Stop hook", async () => {
		await project.ask("src/asked.ts");
		expect(await project.turnEnd()).toContain(NOTHING);
		expect(await project.cli([], { hook_event_name: "Stop" })).toBe("");
	});
});

// Socket requests no shipped hook sends; none may be answered with an error. A
// project of their own: what they register would end the quiet turn above.
describe.skipIf(ambientSocketNameIsShared())(
	"a socket edit that is none",
	() => {
		let project: Awaited<ReturnType<typeof startHookedProject>>;
		beforeAll(async () => {
			project = await startHookedProject(path.join(fixture.root, "shapes"), {
				"src/asked.ts": "mustNotCall();\n",
			});
		}, LIMIT);
		afterAll(() => project?.dispose());

		it.each([
			["null", null, false],
			["a string", "x", true],
			["a number", 5, true],
			["a list", [], true],
		])("edit as %s", async (_name, edit, records) => {
			const at = path.join(project.proj, "src/asked.ts");
			const before = project.recordOf("src/asked.ts").changeLog;
			const reply = await requestWarmAnalyze(
				project.proj,
				at,
				undefined,
				edit as never,
			);
			expect(reply?.filePath).toBe(at);
			// The rows are not in the order they were logged.
			const added = project
				.recordOf("src/asked.ts")
				.changeLog.filter((row) => !before.includes(row));
			expect(added).toEqual(
				records ? [expect.stringContaining("agent-tool:unknown ")] : [],
			);
		});
	},
);

// Recurrence: a row left behind by a fix. Both sides then read alike and the
// table still counts a defect nobody has.
it("quotes two different answers in every row that differs", () => {
	const alike = Object.entries(CASES).flatMap(([name, { row }]) =>
		Object.entries({ ...cleanEdit, ...row }).flatMap(([fact, value]) =>
			isDiffers(value) && JSON.stringify(value.pi) === JSON.stringify(value.mcp)
				? [`${name}: ${fact}`]
				: [],
		),
	);
	expect(alike).toEqual([]);
});
