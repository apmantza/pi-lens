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
import { readNdjsonRows } from "./support/ndjson-rows.js";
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
/** Imports the function of `T`. */
const USER = 'import { f } from "./target";\nexport const u = f();\n';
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
const HEAD = "Fix 🔴 blockers before continuing. | ";
const HELD = `⚠ 1 file still holds a recorded blocker no check has retired, so no findings here is not a clean result: ${T} (1).`;
const gap = (what: string, file = T) =>
	`⚠ 1 file not checked, so no findings is not a clean result: ${file}: ${what}.`;
/** What the hook's reply adds about the files that depend on the edit. */
const DEPENDENTS = "\u26a0 dependents not fully checked: ";
const WHEN_FIXED = `${DEPENDENTS}the edited file has blocking errors; they are checked once it has none`;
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
/** What both hosts tell of a check that gave no answer. */
const uncovered = (line: string, cause = "") => [
	`🟡 1 warning(s): | ${line}${cause}`,
];
const unavailable = (kind: string, stated = "") =>
	`Pi-lens ${kind} analysis unavailable — a language tool is missing, timed out, or failed to run, or the LSP server isn't ready yet, so this file was not fully checked (not a clean result).${stated}`;
const SILENT = "typescript silent (diagnostics are incomplete)";
const silent = uncovered(
	"coverage: typescript silent — diagnostics are incomplete (not a clean result).",
	" | cause: typescript: no document diagnostics arrived within the wait budget.",
);

/** An edit with a blocker: pi checks its dependents once it is fixed, unsaid. */
const blocked = (...notice: string[]) =>
	differs(
		"stated reason: pi's turn end asks for the blocker to be fixed first; a reply that names no dependents must not read as if they were checked",
		notice,
		notice.map((line) =>
			line.startsWith(STOP) ? `${line} | ${WHEN_FIXED}` : line,
		),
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
	wordIndex: "finds the edit",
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
/**
 * What the turn end says of a blocker the edit already told. pi's transcript
 * shows that its agent read it; the hook's host cannot see that.
 */
const toldAgain = (found: string, issues = 1, advice = ADVICE) =>
	`${HEAD}Unresolved from this turn — ${T}: | 🔴 STOP — ${issues} issue(s) must be fixed: | ${found}${advice}`;
const ADVICE =
	" | 💡 Fix: Refactor this pattern to a safer, explicit form matching project conventions.";
const again = (told: string) =>
	differs(
		"stated reason: the hook cannot see what its agent was told, and an error may repeat",
		[""],
		[told],
	);
/** The record serves the commit gate, which `lens-guard` turns on in pi only. */
const NO_GATE =
	"stated reason: the record is the commit gate's, and the hook's host has none; its turn end and its report read the held blocker itself";
const NO_HOOK =
	"known defect: pi-lens registers no PreToolUse hook, so nothing stops the commit (#6776)";
const held = (found: string, files = 1): Partial<Row> => ({
	blockerRecord: differs(NO_GATE, `held: ${T}`, "none"),
	commit: differs(NO_HOOK, "refused", "ran"),
	session: `${report(found, files)} | ${HELD}`,
});
const RULE = "🔴 L4: RULE-FINDING [rule]";
const newError: Partial<Row> = {
	...longer,
	...held(RULE),
	told: ["error L4 RULE-FINDING"],
	notice: blocked(ADVISED),
	turnEnd: again(toldAgain("L4: RULE-FINDING")),
	graph: ungraphed,
	runners: "lsp:succeeded tree-sitter:failed",
};
const far: Partial<Row> = {
	worklist: [`${T} 34-36`],
	changeLog: logged(`agent-edit ${T} 34-36 file seq 1`),
};
/** An error outside the edited lines: told, and it holds neither host. */
const OLD_ERROR = `ℹ 1 error in ${T} does not block: | L1: [rule] RULE-FINDING${ADVICE}`;
const NEW_WARNING = "⚠ JavaScript/TypeScript: 1 new warning, no blockers";
const NEW_AT_TURN_END =
	"ℹ️ Advisory (optional): | ℹ️ 1 new warning in 1 file (note×1). Optional; list: lens_diagnostics mode=delta";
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
	wordIndex: differs(SHELL, "finds the edit", "does not find the edit"),
	runners: differs(
		SHELL,
		"lsp:succeeded tree-sitter:failed tree-sitter:succeeded",
		"",
	),
	editRow: differs(SHELL, `${PRE}, ${RUN}, write completed`, "none"),
};

/** Told where the host's agent hears it: pi's turn end, the hook's reply. */
const IN_REPLY =
	"stated reason: Claude Code shows its agent nothing of a turn end, so the reply to the edit tells what it did to the files that depend on it";
const CASCADE =
	'🕸️ Impact cascade from edited file: | Direct importers: user.ts | Check next: user.ts | Risk: exported symbol changed | 📐 Cascade errors in 1 neighbor file(s) — fix before finishing turn: | <diagnostics file="src/user.ts" reason="imports"> | line 1, col 1 rule=scripted:1: IMPORTER-FINDING | </diagnostics>';
const NO_ANSWER =
	"Cascade asked typescript about 1 dependent(s) of src/target.ts, but no document diagnostics arrived within the wait budget within 2000 ms; a clean cascade result does not cover them. | • typescript: src/user.ts";
const STILL_BROKEN = `${HEAD}Unresolved from this turn — src/user.ts: | 🔴 STOP — 1 issue(s) must be fixed: | L1: IMPORTER-FINDING`;
const IMPORTER_REPORT =
	"src/user.ts  🔴 1 blocking  cwd=<proj> | 🔴 L1: IMPORTER-FINDING [scripted:1] | Summary (2 files diagnosed this session): | 🔴 1 blocking error";
const brokenImporter: Partial<Row> = {
	...held(""),
	notice: differs(IN_REPLY, [TICK], [CASCADE]),
	graph: "semantic.source=review-graph",
	blockerRecord: differs(NO_GATE, `held: ${T},src/user.ts`, "none"),
	session: IMPORTER_REPORT,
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
			notice: blocked(`${STOP} | → const a = 1;`),
			turnEnd: again(toldAgain("L1: SERVER-FINDING", 1, "")),
			graph: ungraphed,
			runners: "lsp:failed tree-sitter:succeeded",
		},
	},
	"an old rule error": {
		files: { [T]: `mustNotCall();\n${FAR}${base}` },
		turns: [[[T, ...clean]]],
		// Known defect of both hosts (#6776): the session report does not list an
		// error that does not block.
		row: { ...far, notice: [OLD_ERROR] },
	},
	"a new warning": {
		files: { [T]: base },
		turns: [[[T, ...edit("betterNotCall();")]]],
		row: {
			...longer,
			told: ["warning L4 NOTE-FINDING"],
			notice: [NEW_WARNING],
			turnEnd: [NEW_AT_TURN_END],
			session: WARNED,
		},
	},
	// Recurrence (#6801 review F1): the listed old error took the place of the
	// write's status line, so the agent was not told of its own new warning.
	"a new warning beside an old rule error": {
		files: { [T]: `mustNotCall();\n${FAR}${base}` },
		turns: [[[T, ...edit("betterNotCall();")]]],
		row: {
			told: ["warning L35 NOTE-FINDING"],
			notice: [`${OLD_ERROR} | ${NEW_WARNING}`],
			turnEnd: [NEW_AT_TURN_END],
			session: WARNED,
			worklist: [`${T} 34-37`],
			changeLog: logged(`agent-edit ${T} 34-37 file seq 1`),
		},
	},
	"an old warning": {
		files: { [T]: `betterNotCall();\n${FAR}${base}` },
		turns: [[[T, ...clean]]],
		row: {
			...far,
			notice: [
				"⚠ JavaScript/TypeScript: no blockers | pi-lens cannot tell whether 1 note is new; not listed.",
			],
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
			notice: differs(
				"stated reason: a hook that prints for a clean file costs the agent a message per edit",
				[ADVISED, TICK],
				[`${ADVISED} | ${WHEN_FIXED}`, ""],
			),
			turnEnd: differs(
				"stated reason: the hook cannot see what its agent was told; its host starts no turn, so it counts the writes of the session",
				[
					"",
					`Resolved this turn: ${T} (1 blocker(s) cleared by the 1st write)`,
				],
				[
					toldAgain("L4: RULE-FINDING"),
					`Resolved this turn: ${T} (1 blocker(s) cleared by the 2nd write)`,
				],
			),
			worklist: differs(
				"stated reason: a turn end that tells a blocker keeps its file on the list",
				[`${T} 3-6`, `${T} 4-4`],
				[`${T} 3-6`, `${T} 3-6`],
			),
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
			notice: uncovered(unavailable("jsts")),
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
			notice: uncovered(unavailable("cue", " Stated: cue-vet: not installed.")),
			session: unchecked(
				"no primary language server answered (it is disabled in config by lsp.disabledServers or lsp.servers.<id>.enabled)",
				"q.cue",
			),
			commit: "ran",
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
			"src/user.ts": USER,
		},
		server: { ...says("IMPORTER-FINDING"), whenText: "import { f }" },
		turns: [[[T, "function f", `function ${PROBE}`]]],
		row: {
			...brokenImporter,
			turnEnd: differs(
				IN_REPLY,
				[
					`${HEAD}${CASCADE} || ${HEAD}📐 Cascade errors from an earlier turn, not re-checked this turn — still unresolved until a cascade or an edit shows them gone: | • src/user.ts: 1 error(s) unresolved`,
				],
				[""],
			),
			worklist: [`${T} 2-2`],
			changeLog: logged(`agent-edit ${T} 2-2 file seq 1`),
			wordIndex: cleanEdit.wordIndex,
		},
	},
	// Recurrence (#6776): a file edited earlier was left out of every later check
	// of what depends on an edit: in pi for the turn, on the hook for good.
	"an importer edited before the edit that breaks it": {
		files: { [T]: base, "src/user.ts": USER },
		server: {
			...says("IMPORTER-FINDING"),
			whenText: "import { f }",
			whenOpen: PROBE,
		},
		turns: [
			[["src/user.ts", "u = f", "v = f"]],
			[[T, "function f", `function ${PROBE}`]],
		],
		row: {
			...brokenImporter,
			told: ["", ""],
			notice: differs(IN_REPLY, [TICK, TICK], ["", CASCADE]),
			turnEnd: differs(
				IN_REPLY,
				[
					"",
					`${HEAD}${CASCADE} || ${STILL_BROKEN} | 📐 Cascade errors from an earlier turn, not re-checked this turn — still unresolved until a cascade or an edit shows them gone: | • src/user.ts: 1 error(s) unresolved`,
				],
				["", STILL_BROKEN],
			),
			session: `${IMPORTER_REPORT} | ⚠ 1 file still holds a recorded blocker no check has retired, so no findings here is not a clean result: src/user.ts (1).`,
			worklist: ["src/user.ts 2-2 importsChanged", `${T} 2-2`],
			changeLog: logged(
				`agent-edit ${T} 2-2 file seq 1`,
				"agent-edit src/user.ts 2-2 file seq 1",
			),
			wordIndex: cleanEdit.wordIndex,
		},
	},
	// Recurrence (#6776): a reply that waits for a silent importer, or that reads
	// clean when nobody answered for it.
	"an importer no server answers for": {
		files: { [T]: base, "src/user.ts": USER },
		server: { items: [], silentWhen: "import { f }" },
		turns: [[[T, ...edit("betterNotCall();")]]],
		row: {
			...longer,
			told: ["warning L4 NOTE-FINDING"],
			// The reply's bound and the cascade's own wait are both 2 s, so either
			// of them may be the one that ends it.
			notice: differs(
				IN_REPLY,
				[NEW_WARNING],
				[
					expect.toBeOneOf([
						`${NEW_WARNING} | ${DEPENDENTS}${NO_ANSWER}`,
						`${NEW_WARNING} | ${DEPENDENTS}they were still being checked at reply time`,
					]),
				],
			),
			turnEnd: differs(
				IN_REPLY,
				[
					`🕸️ Impact cascade from edited file: | Direct importers: user.ts | Direct callers: target.ts | Check next: user.ts | Risk: exported symbol changed | ⚠️ Cascade diagnostics inconclusive for 1 neighbor file(s) — no clean result was confirmed: | src/user.ts | ℹ️ Advisory (optional): | ${NO_ANSWER} | ${NEW_AT_TURN_END}`,
				],
				[NEW_AT_TURN_END],
			),
			session: WARNED,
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
	// Recurrence: a second unanswered check in a row read as a clean file.
	"a server silent twice": {
		files: { [T]: base },
		server: { silent: true },
		turns: [[[T, ...clean]], [[T, "+ 1;", "+ 2;"]]],
		row: {
			told: ["", ""],
			notice: [...silent, `⚠ JavaScript/TypeScript unconfirmed — ${SILENT}`],
			turnEnd: ["", ""],
			worklist: [`${T} 3-5`, `${T} 4-4`],
			changeLog: logged(
				`agent-edit ${T} 3-5 file seq 1`,
				`agent-edit ${T} 4-4 file seq 2`,
			),
			session: unchecked(SILENT),
			runners:
				"lsp:skipped lsp:skipped tree-sitter:succeeded tree-sitter:succeeded",
			editRow: edits("edit", "edit"),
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
			blockerRecord: differs(NO_GATE, "held: ", "none"),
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
			notice: blocked(
				ADVISED,
				"⚠ .txt unconfirmed — no analyzer handles this file type",
			),
			session: `${report(RULE, 2)} | ${HELD} | ${gap("no analyzer handles this file type", "notes.txt")}`,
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
			told: ["error L4 RULE-FINDING", ""],
			notice: blocked(
				ADVISED,
				"🔴 Still unfixed: 1 blocker reported earlier (L4 rule).",
			),
			graph: "semantic.source=review-graph f used by 1",
			turnEnd: differs(
				"stated reason: the hook cannot see what its agent was told, and an error may repeat",
				["", ""],
				[toldAgain("L4: RULE-FINDING"), ""],
			),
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
				"stated reason: only pi has a trust gap to tell (#4300)",
				[
					`${ADVISED} | 🟡 1 warning(s): | Pi-lens jsts analysis unavailable — lsp: it can run the project's own code, and pi has not trusted the project, so this file was not checked (not a clean result).`,
				],
				[
					`🔴 STOP — 2 issue(s) must be fixed: | → const a = 1; | → mustNotCall | ${HINT} | ${WHEN_FIXED}`,
				],
			),
			turnEnd: again(toldAgain("L1: SERVER-FINDING | L4: RULE-FINDING", 2)),
			session: differs(
				"stated reason: only pi has a trust gap to tell (#4300)",
				`${report(RULE)} | ${HELD} | ${gap("no primary language server answered (it was refused because the project is not trusted)")}`,
				`${T}  🔴 2 blocking  cwd=<proj> | 🔴 L1: SERVER-FINDING [scripted:1] | ${RULE} | Summary (1 files diagnosed this session): | 🔴 2 blocking errors | ${HELD.replace("(1)", "(2)")}`,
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

// Lets the runner wait past the 5 s after which the next run moves off the
// edit (`COLLECT_LATER_THRESHOLD_MS`).
const SLOW_ENV = "PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS";

// A name shared by another process on this machine would answer for ours.
describe.skipIf(ambientSocketNameIsShared())("one edit, pi and MCP", () => {
	// This scenario takes the process's first pi session: in a process that quit
	// one and starts another (no real pi does) late answers are not taken in.
	const LATE = "a late answer";
	let late: Awaited<ReturnType<typeof run>>;
	let slowPi: Awaited<ReturnType<typeof throughPi>>;
	beforeAll(async () => {
		// Each scenario waits for the graph file; it need not take 1.5 s.
		vi.stubEnv("PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS", "50");
		// Both hosts and the servers they start resolve tools on this PATH.
		vi.stubEnv("PATH", pathWithoutCue(fixture.root));
		late = await run(LATE);
		// The slow server again under pi, which keeps its late delivery.
		vi.stubEnv(SLOW_ENV, "10000");
		slowPi = await throughPi(fixture.root, "slow", {
			files: { [T]: base },
			server: { ...says("SLOW-FINDING"), delayMs: 6_500 },
			turns: [[[T, ...clean]], [[T, "+ 1;", "+ 2;"]]],
		});
		vi.stubEnv(SLOW_ENV, undefined);
	}, LIMIT * 2);
	afterAll(() => {
		vi.unstubAllEnvs();
	});

	// Recurrence (#6892 r3): the hook's wait must not become pi's.
	it("keeps pi's late delivery for a server slow to answer", () => {
		expect(slowPi.notice[1]).toContain(
			"Pending runners (reported at turn end): lsp",
		);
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

// Recurrence (#6924 F5): pi edits the importer (clean), then in the same turn
// breaks it via the exporter. The blocker keeps the importer on the worklist
// into the next turn end, which must not retire the pending row on the
// pre-break answer.
describe.skipIf(ambientSocketNameIsShared())(
	"pending importer error across turn ends (#6924 F5)",
	() => {
		it(
			"keeps a pending importer error on turn 2 when pi edited it earlier in turn 1",
			async () => {
				const { fauxAssistantMessage, fauxToolCall, startPiSession } =
					await import("./support/pi-session.js");
				const { findingEntries } =
					await import("./support/pi-session-findings.js");
				const { endTurn, readTarget, step } =
					await import("./support/pi-session-commit-gate.js");
				const { getProjectDataDir } = await import("../clients/file-utils.js");
				const proj = path.join(fixture.root, "pi", "f5-same-turn", "proj");
				const write = (file: string, content: string) => {
					const at = path.join(proj, file);
					fs.mkdirSync(path.dirname(at), { recursive: true });
					fs.writeFileSync(at, content);
				};
				const control = path.join(path.dirname(proj), "server.json");
				fs.mkdirSync(proj, { recursive: true });
				fs.writeFileSync(
					control,
					JSON.stringify({
						...says("OTHER-FINDING"),
						whenText: "import { g }",
					}),
				);
				write(T, base);
				write("src/user.ts", USER);
				write(
					"src/other.ts",
					"export function g(): number {\n\treturn 1;\n}\n",
				);
				write(
					"src/other-user.ts",
					'import { g } from "./other";\nexport const v = g();\n',
				);
				write("src/noise.ts", "export const n = 1;\n");
				write("package.json", '{"name":"f5","private":true}\n');
				const languageServer = path.resolve(
					"tests/fixtures/scripted-lsp-server.mjs",
				);
				write(
					".pi-lens.json",
					JSON.stringify({
						format: { enabled: false },
						autofix: { enabled: false },
						dispatch: {
							disabledRunners: [
								"fact-rules",
								"ast-grep-napi",
								"eslint",
								"oxlint",
								"biome-check-json",
							],
						},
						lsp: {
							serverOverrides: {
								typescript: {
									command: [process.execPath, languageServer],
									env: { SCRIPTED_LSP_CONTROL: control },
								},
							},
							disabledServers: [
								"cue",
								"deno",
								"ast-grep",
								"zizmor",
								"typos",
								"opengrep",
								"fallow",
							],
							warmFiles: ["no-such-warm-file.ts"],
						},
					}),
				);
				const userPath = path.join(proj, "src/user.ts");
				const otherPath = path.join(proj, "src/other.ts");
				const targetPath = path.join(proj, T);
				const noisePath = path.join(proj, "src/noise.ts");
				const session = await startPiSession({
					root: fixture.root,
					cwd: proj,
					responses: [
						step(fauxToolCall("project_report", {})),
						step(fauxToolCall("module_report", { path: targetPath })),
						step(readTarget(userPath)),
						step(readTarget(otherPath)),
						step(readTarget(targetPath)),
						step(readTarget(noisePath)),
						endTurn(),
						// Turn 1: user.ts (clean at t1) and other.ts (breaks other-user.ts,
						// keeping user.ts on the worklist).
						fauxAssistantMessage([
							fauxToolCall("edit", {
								path: userPath,
								edits: [{ oldText: "u = f", newText: "v = f" }],
							}),
							fauxToolCall("edit", {
								path: otherPath,
								edits: [{ oldText: "function g", newText: "function g2" }],
							}),
						]),
						endTurn(),
						// Turn 2: target.ts breaks user.ts at t2 > t1 while user.ts is
						// still on the worklist. The follow-up turn end settles the
						// worklist again and must NOT retire user.ts on the t1 answer.
						step(
							fauxToolCall("edit", {
								path: targetPath,
								edits: [
									{ oldText: "function f", newText: `function ${PROBE}` },
								],
							}),
						),
						endTurn(),
						// Turn 3: unrelated edit triggers a fresh turn end that lists
						// still-pending cascade errors.
						step(
							fauxToolCall("edit", {
								path: noisePath,
								edits: [{ oldText: "n = 1", newText: "n = 2" }],
							}),
						),
						endTurn(),
					],
					flags: new Map([
						["lens-guard", true],
						...[
							"no-lsp",
							"no-autofix",
							"no-autoformat",
							"no-tests",
							"no-opengrep",
							"no-delta",
							"no-complexity",
						].map((flag) => [flag, false] as const),
					]),
				});
				try {
					await session.prompt("warm up");
					const graphFile = path.join(
						getProjectDataDir(proj),
						"cache",
						"review-graph.json.gz",
					);
					await vi.waitFor(() => expect(fs.existsSync(graphFile)).toBe(true), {
						timeout: 15_000,
					});
					await session.prompt("turn 1");
					// Now the breaking edit of target.ts will make LSP report on user.ts.
					fs.writeFileSync(
						control,
						JSON.stringify({
							...says("IMPORTER-FINDING"),
							whenText: "import { f }",
							whenOpen: PROBE,
						}),
					);
					const beforeTurn2 = findingEntries(session).length;
					await session.prompt("turn 2");
					await session.prompt("turn 3");
					const afterTurn2 = findingEntries(session)
						.slice(beforeTurn2)
						.map((e) => e.content)
						.join("\n---\n");
					expect(afterTurn2).toContain("IMPORTER-FINDING");
					expect(afterTurn2).toContain("src/user.ts: 1 error(s) unresolved");
				} finally {
					await session.dispose();
				}
			},
			LIMIT,
		);
	},
);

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

describe.skipIf(ambientSocketNameIsShared())("a blocker the hook told", () => {
	const at = "src/held.ts";
	const ERROR = "L2: RULE-FINDING";
	let project: Awaited<ReturnType<typeof startHookedProject>>;
	beforeAll(async () => {
		project = await startHookedProject(path.join(fixture.root, "blocker"), {
			[at]: "const a = 1;\n",
		});
	}, LIMIT);
	afterAll(() => project?.dispose());

	// Recurrence: #6591, one project told the blockers of another. One server
	// process answers a `pilens_turn_end` for any folder.
	it("is said by both copies of a hook, and held for its own project only", async () => {
		const event = editAsClaudeCode(
			path.join(project.proj, at),
			"const a = 1;\n",
			"const a = 1;\nmustNotCall();\n",
		);
		const [first, second, third] = [
			await project.edited(event),
			await project.edited(event),
			await project.edited(event),
		];
		expect(first).toContain(ERROR);
		expect(second).toContain("Still unfixed: 1 blocker");
		expect(third).toBe(second);
		expect(project.recordOf(at).changeLog).toHaveLength(1);

		const other = path.join(path.dirname(project.proj), "other");
		fs.mkdirSync(other);
		expect(await project.turnEnd(other)).not.toContain("RULE-FINDING");
		expect(await project.turnEnd()).toContain(ERROR);
	});
});

// Recurrence (#6892 review F1): the hook lost the warm-up, and the first edit on
// a server that was still starting named no blocker. About 7 s: the server is
// late to `initialize` and to its first diagnostics on purpose.
describe.skipIf(ambientSocketNameIsShared())("a cold language server", () => {
	const at = path.join("src", "cold.ts");
	let project: Awaited<ReturnType<typeof startHookedProject>>;
	beforeAll(async () => {
		// No source file yet, so `pilens_session_start` starts no server.
		project = await startHookedProject(
			path.join(fixture.root, "cold-first"),
			{},
		);
		fs.mkdirSync(path.join(project.proj, "src"), { recursive: true });
		fs.writeFileSync(path.join(project.proj, at), "const a = 1;\n");
		fs.writeFileSync(
			path.join(path.dirname(project.proj), "server.json"),
			JSON.stringify({
				initDelayMs: 4000,
				push: true,
				delayMs: 2000,
				items: [{ severity: 1, message: "COLD-FINDING", line: 1 }],
			}),
		);
	}, LIMIT);
	afterAll(() => project?.dispose());

	it(
		"is waited for before the first check, and the first edit names its error",
		async () => {
			const told = await project.edited(
				editAsClaudeCode(
					path.join(project.proj, at),
					"const a = 1;\n",
					"const a = 1;\nconst b = 2;\n",
				),
			);
			expect(told).toContain("COLD-FINDING");
		},
		LIMIT,
	);
});

// Recurrence (#6892 r2): after one check over 5 s the next edits left the server
// out of their reply, and the hook has no later moment to hear it. About 40 s:
// the server is late on purpose, and the raised cap lets the runner see that.
const SLOW_CAP = { [SLOW_ENV]: "10000" };

describe.skipIf(ambientSocketNameIsShared())("a server slow to answer", () => {
	let project: Awaited<ReturnType<typeof startHookedProject>>;
	const control = (answer: Record<string, unknown>, ...named: string[]) =>
		fs.writeFileSync(
			path.join(path.dirname(project.proj), "server.json"),
			JSON.stringify({
				...answer,
				items: named.map((message, line) => ({
					severity: 1,
					message,
					line,
				})),
			}),
		);
	const edit = (name: string, before: string, after: string) => {
		const at = path.join(project.proj, "src", name + ".ts");
		return project.edited(editAsClaudeCode(at, before, after));
	};
	beforeAll(async () => {
		project = await startHookedProject(
			path.join(fixture.root, "slow-first"),
			{ "src/a.ts": "a\n", "src/b.ts": "b\n" },
			SLOW_CAP,
		);
		control({ delayMs: 6_500 }, "FIRST-FINDING");
		expect(await edit("a", "a\n", "a\nb\n")).toContain("FIRST-FINDING");
	}, LIMIT);
	afterAll(() => project?.dispose());

	// Recurrence (#6892 r3): the graph build waited for the check, and a first
	// edit took the sum of both (18 s of the hook's 30 on a large file).
	it(
		"builds the project's graph beside the check, not after it",
		async () => {
			const home = path.join(fixture.root, "slow-first", "hooked", "home");
			control({ delayMs: 3_000 }, "GRAPH-FINDING");
			const editedAt = Date.now();
			await edit("b", "b\n", "b\ngraph\n");
			const times = (log: string, key: string, value: string) =>
				readNdjsonRows(path.join(home, log))
					.rows.filter((row) => row[key] === value)
					.map((row) => Date.parse(String(row.ts)))
					.filter((at) => at >= editedAt);
			const [build] = times("review-graph.log", "phase", "build_started");
			const [checked] = times("latency.log", "runnerId", "lsp");
			expect(build).toBeLessThan(checked);
		},
		LIMIT,
	);

	// One test: each step needs the one before it, and a hung server stays hung.
	it(
		"names every later error in its own reply, and a hang is never clean",
		async () => {
			let before = "a\nb\n";
			for (const message of ["SECOND-FINDING", "THIRD-FINDING"]) {
				control({ delayMs: 500 }, message, message, message, message);
				const after = before + message + "\n";
				const told = await edit("a", before, after);
				expect(told).toContain(message);
				expect(told).not.toContain("Pending runners");
				before = after;
			}

			// Two agents, one server process.
			control({ delayMs: 500 }, "BOTH-FINDING", "BOTH-FINDING");
			expect(
				await Promise.all([
					edit("a", before, before + "z\n"),
					edit("b", "b\n", "b\nz\n"),
				]),
			).toEqual([
				expect.stringContaining("BOTH-FINDING"),
				expect.stringContaining("BOTH-FINDING"),
			]);

			control({ silent: true });
			// The hook bin gives a server 30 s and then checks without one, so
			// these words come from a reply inside that limit.
			const told = await edit("b", "b\nz\n", "b\nz\ny\n");
			expect(told).toContain("diagnostics are incomplete");
		},
		LIMIT,
	);
});

// Recurrence (#6892 r4): the "not fully checked" notice is said once, and a later
// reply that listed findings said nothing of the check that never finished.
describe.skipIf(ambientSocketNameIsShared()).each<[string, Partial<Scenario>]>([
	["missing", { serverMissing: true }],
	["silent", { server: { silent: true } }],
])("a reply beside an unfinished check, server %s", (kind, scenario) => {
	const NOT_CHECKED = "\u26a0 not checked: ";
	let project: Awaited<ReturnType<typeof startHookedProject>>;
	const edit = (name: string, before: string, after: string) =>
		project.edited(
			editAsClaudeCode(path.join(project.proj, "src", name), before, after),
		);
	beforeAll(async () => {
		project = await startHookedProject(
			path.join(fixture.root, "unfinished-" + kind),
			{
				"src/old.ts": "mustNotCall();\n" + FAR + "a\n",
				"src/new.ts": "a\n",
			},
			{},
			scenario,
		);
	}, LIMIT);
	afterAll(() => project?.dispose());

	it(
		"says it in every reply that lists findings, and once in each",
		async () => {
			const first = await edit("new.ts", "a\n", "a\nb\n");
			// The dependents have a line of their own.
			const own = (reply: string) => reply.split(DEPENDENTS)[0];
			expect(own(first).match(/not a clean result/g)).toHaveLength(1);
			expect(first).not.toContain(NOT_CHECKED);

			const blocked = await edit("new.ts", "b\n", "b\nmustNotCall();\n");
			expect(blocked).toContain("RULE-FINDING");
			expect(blocked).toContain(NOT_CHECKED);

			const old = await edit("old.ts", "a\n", "a\nb\n");
			expect(old).toContain("does not block");
			expect(own(old).match(/not a clean result|unconfirmed/g)).toHaveLength(1);
		},
		LIMIT,
	);
});

describe.skipIf(ambientSocketNameIsShared())(
	"a blocker in a checked file",
	() => {
		let project: Awaited<ReturnType<typeof startHookedProject>>;
		beforeAll(async () => {
			project = await startHookedProject(path.join(fixture.root, "checked"), {
				"src/new.ts": "a\n",
			});
		}, LIMIT);
		afterAll(() => project?.dispose());

		it(
			"says nothing about checks",
			async () => {
				const told = await project.edited(
					editAsClaudeCode(
						path.join(project.proj, "src", "new.ts"),
						"a\n",
						"a\nmustNotCall();\n",
					),
				);
				expect(told).toContain("RULE-FINDING");
				expect(told).not.toMatch(/not checked|unconfirmed|not a clean result/);
			},
			LIMIT,
		);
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
				expect(told.includes("checked: no pi-lens server answered")).toBe(
					server === "cold" && source !== undefined,
				);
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

		// Recurrence (#6892 review F2): the file read as `null`, and the check
		// threw a TypeError over it.
		it("answers an edit of a file that is gone by then", async () => {
			const at = path.join(project.proj, "src", "gone.ts");
			const reply = await requestWarmAnalyze(project.proj, at, undefined, {
				tool: "Edit",
				patch: [
					{
						oldStart: 1,
						oldLines: 0,
						newStart: 1,
						newLines: 1,
						lines: ["+x"],
					},
				],
			});
			expect(reply?.filePath).toBe(at);
			expect(reply?.verdict.checked).toBe(false);
		});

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
