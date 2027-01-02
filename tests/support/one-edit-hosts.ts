// flake-shape: ungoverned-wait-for — the review graph and a server's late answer
// arrive from a background task or another process, and neither host offers an
// event for them; the wait ends on the file or the log row they leave.
/**
 * One edit, driven through both real entry points and read back as plain facts
 * (#6776): pi's `edit`/`write` tool in a real `AgentSession`, and the Claude
 * Code after-edit hook against a real `mcp/server.js`.
 *
 * Each host gets its own project copy, its own pi-lens home and its own data
 * folder. The only stand-in is the language server, a scripted child both
 * hosts start through the project's own config. Nothing here asserts.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { vi } from "vitest";
import { getProjectDataDir } from "../../clients/file-utils.js";
import { turnEndStatusPathForCwd } from "../../clients/mcp/ipc.js";
import { getProjectSnapshotPath } from "../../clients/project-snapshot.js";
import { AUTOMATION_FRAMING } from "../../clients/runtime-context.js";
import { McpHarness } from "../mcp/harness.js";
import { execFileSync } from "./git-fixture-env.js";
import { readNdjsonRows } from "./ndjson-rows.js";
import {
	GATE_BLOCK,
	RAN_MARKER,
	endTurn,
	readTarget,
	received,
	step,
	toolResults,
} from "./pi-session-commit-gate.js";
import { findingEntries } from "./pi-session-findings.js";
import {
	type PiFauxReply,
	fauxAssistantMessage,
	fauxToolCall,
	startPiSession,
} from "./pi-session.js";

const REPO = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const LANGUAGE_SERVER = path.join(
	REPO,
	"tests/fixtures/scripted-lsp-server.mjs",
);
const HOOK_BIN = path.join(REPO, "mcp", "analyze-cli.js");

/**
 * One `edit` (a text and what replaces it), a `write` of the whole file, or a
 * shell command that changes a file (pi's `bash`; Claude Code's `Bash`).
 */
export type FileEdit =
	| readonly [file: string, from: string, to: string]
	| readonly [file: string, content: string]
	| { readonly shell: string };

export interface Scenario {
	/** The project as committed; `src/target.ts` is the file the facts name. */
	files: Record<string, string>;
	/** Links to folders of the project, by name. */
	links?: Record<string, string>;
	/** One list of edits per turn. */
	turns: readonly (readonly FileEdit[])[];
	/** What the language server answers. */
	server?: Record<string, unknown>;
	/** The next turn starts once the server's late answer is out. */
	lateAnswer?: true;
	/** The language server's command does not exist. */
	serverMissing?: true;
	untrusted?: true;
	target?: string;
}

/** Every fact is text, so a table row quotes exactly what a host answered. */
export interface Answer {
	/** Per edit: the findings the agent read, by severity, line and message. */
	told: string[];
	/** Per edit: every other line the agent read. */
	notice: string[];
	/** Per turn: what the turn end told. */
	turnEnd: string[];
	/** Per turn: the worklist the turn end is about to read. */
	worklist: string[];
	/** The blocker record the commit gate and later turns read. */
	blockerRecord: string;
	commit: string;
	changeLog: string[];
	/** The session's findings, through the one diagnostics tool. */
	session: string;
	graph: string;
	wordIndex: string;
	/** The target's `runner:status` rows and its `tool_result` latency rows. */
	runners: string;
	editRow: string;
	/** What a hook wrote to stderr: a refusal or a skip can be said only there. */
	stderr: string[];
}

function seed(proj: string, scenario: Scenario): string {
	const write = (file: string, content: string): void => {
		const at = path.join(proj, file);
		fs.mkdirSync(path.dirname(at), { recursive: true });
		fs.writeFileSync(at, content);
	};
	const control = path.join(path.dirname(proj), "server.json");
	fs.mkdirSync(proj, { recursive: true });
	fs.writeFileSync(
		control,
		JSON.stringify({
			items: [],
			...scenario.server,
		}),
	);
	for (const [file, content] of Object.entries(scenario.files))
		write(file, content);
	for (const [link, folder] of Object.entries(scenario.links ?? {}))
		fs.symlinkSync(path.join(proj, folder), path.join(proj, link), "junction");
	// The project's own rules: a finding that depends on no installed tool.
	for (const [id, call, tier] of [
		["RULE", "mustNotCall", "blocking"],
		["NOTE", "betterNotCall", "warning"],
	])
		write(
			`rules/tree-sitter-queries/typescript/${id.toLowerCase()}.yml`,
			`id: ${id.toLowerCase()}\nseverity: ${tier === "blocking" ? "error" : "warning"}\ninline_tier: ${tier}\nlanguage: typescript\nmessage: "${id}-FINDING"\nquery: |\n  (call_expression function: (identifier) @FN (#eq? @FN "${call}"))\nmetavars: [FN]\n`,
		);
	write("package.json", '{"name":"one-edit","private":true}\n');
	write(
		".pi-lens.json",
		JSON.stringify({
			// pi formats and fixes, MCP never does (#4938): off here, so a
			// difference below is never the bytes.
			format: { enabled: false },
			autofix: { enabled: false },
			// The server and the project's rules are the two checks every machine
			// has. The others would add rows and timing of their own.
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
						command: scenario.serverMissing
							? [path.join(proj, "no-such-server")]
							: [process.execPath, LANGUAGE_SERVER],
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
	const git = (...args: string[]): unknown =>
		execFileSync("git", args, { cwd: proj, stdio: "ignore" });
	git("init", "-q");
	git("add", "-A");
	git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
	return scenario.target ?? "src/target.ts";
}

/** Wait for a state only another process or a background task can reach. */
const until = (what: string, reached: () => boolean): Promise<void> =>
	vi.waitFor(
		() => {
			if (!reached()) throw new Error(`waited in vain: ${what}`);
		},
		{ timeout: 20_000, interval: 50 },
	);

/** Resolves when pi-lens itself has taken in the server's late answer. */
const answered = async (scenario: Scenario, home: string): Promise<void> => {
	if (!scenario.lateAnswer) return;
	await until("the late answer", () =>
		readNdjsonRows(path.join(home, "latency.log")).rows.some((row) => {
			const { outcome, diagnosticCount } = (row.metadata ?? {}) as {
				outcome?: string;
				diagnosticCount?: number;
			};
			return outcome === "settled" && Number(diagnosticCount) > 0;
		}),
	);
};

const lines = (text: string): string[] =>
	text.split("\n").flatMap((line) => (line.trim() ? [line.trim()] : []));

/**
 * Every line a comparison drops, with its reason. A line this list does not
 * name is a fact, so a line nobody planned for reddens the row it lands in.
 */
const NOISE: readonly (string | RegExp)[] = [
	// The hook's heading over a turn end; pi frames the same text as a message.
	"🔎 pi-lens turn-end",
	// The fixed footer of a diagnostics report. A cut report says truncated=true
	// and stays, and so does a `diag` line.
	"result ok",
	/^usage tokens=\d+ elapsed-ms=\d+ bytes=\d+ truncated=false$/,
	"Session cache only; not active validation.",
	// pi's own tools say this before anything pi-lens appends.
	/^Successfully (?:replaced \d+ block\(s\) in .+\.|wrote to .+)$/,
	"(no output)",
];

/** The parts of a text no two runs or hosts share, and the lines in `NOISE`. */
function plain(text: string, proj: string): string {
	return lines(
		text
			.replaceAll("\\", "/")
			.replaceAll(proj.replaceAll("\\", "/"), "<proj>")
			.replace(/\S+(?=\/cache\/)/g, "<data>")
			.replaceAll(AUTOMATION_FRAMING, "")
			// One tool, under each host's name for it.
			.replaceAll("pilens_diagnostics", "lens_diagnostics")
			// The age of a result, under a minute old.
			.replaceAll(" (scanned <1m ago)", "")
			// Durations.
			.replace(/ · \d+ms\b|, \d+ms\b/g, ""),
	)
		.filter(
			(line) =>
				!NOISE.some((noise) =>
					typeof noise === "string" ? noise === line : noise.test(line),
				),
		)
		.join(" | ");
}

/**
 * The keys of a stored record that no fact renders. Each known one differs per
 * run or is read elsewhere; a new one is named in the fact.
 */
const unread = (
	record: Record<string, unknown>,
	known: readonly string[],
): string =>
	Object.keys(record)
		.filter((key) => !known.includes(key))
		.map((key) => ` unread key ${key}`)
		.join("");

/**
 * The data folder the server made under `base`. Below the temp folder it is
 * named after the server's process, so asking `getProjectDataDir` here would
 * name an empty one of this process: every store would read as "nothing".
 */
function serverDataDir(base: string): string {
	const found = fs
		.readdirSync(base, { recursive: true, encoding: "utf8" })
		.filter((file) => /-proj-[0-9a-f]+[\\/]cache$/.test(file));
	if (found.length !== 1)
		throw new Error(
			`expected one data folder below ${base}, got ${found.length}`,
		);
	return path.dirname(path.join(base, found[0]));
}

/**
 * The project's search index is on disk. A search before that shares the index
 * the session is still building, so whether it finds an edit is a race.
 */
const searchIndexSaved = (dataDir: () => string, proj: string): Promise<void> =>
	until("the saved search index", () => {
		const saved = path.join(
			dataDir(),
			path.relative(getProjectDataDir(proj), getProjectSnapshotPath(proj)),
		);
		return (
			fs.existsSync(saved) &&
			gunzipSync(fs.readFileSync(saved)).includes('"wordIndex":')
		);
	});

/** Both hosts build the graph in the background; the edit waits for it. */
export const graphBuilt = async (
	data: () => string,
	target: string,
): Promise<void> => {
	if (!target.startsWith("src/")) return;
	await until("the review graph", () =>
		fs.existsSync(path.join(data(), "cache", "review-graph.json.gz")),
	);
};

/** A worklist file as text. It names its owner's kind only when it is not `host`. */
function worklist(file: string, host: "pi" | "mcp"): string {
	if (!fs.existsSync(file)) return "empty";
	const state = JSON.parse(fs.readFileSync(file, "utf8")) as {
		files: Record<
			string,
			{
				modifiedRanges: { start: number; end: number }[];
				importsChanged: boolean;
			}
		>;
		owner?: { kind: string };
	};
	const rows = Object.entries(state.files).map(([name, entry]) => {
		const ranges = entry.modifiedRanges.map((r) => `${r.start}-${r.end}`);
		// `lastEdit` is a clock.
		const rest = unread(entry, [
			"modifiedRanges",
			"importsChanged",
			"lastEdit",
		]);
		return `${name} ${ranges.join(",")}${entry.importsChanged ? " importsChanged" : ""}${rest}`;
	});
	// Ids, clocks and the turn-end cycle count of one run.
	const rest = unread(state, [
		"files",
		"owner",
		"sessionId",
		"lastUpdated",
		"turnCycles",
		"maxCycles",
	]);
	const kind = state.owner?.kind;
	return rows.length > 0
		? `${kind === host ? "" : `${kind}: `}${rows.sort().join("; ")}${rest}`
		: `empty${rest}`;
}

const relative = (proj: string, file: string): string =>
	path.relative(proj, file).replaceAll("\\", "/");

/** What one host left in its data folder and its home. */
function stored(
	proj: string,
	data: string,
	home: string,
	target: string,
): Pick<Answer, "blockerRecord" | "changeLog" | "runners" | "editRow"> {
	const findings = path.join(data, "cache", "turn-end-findings.json");
	const record = fs.existsSync(findings)
		? (JSON.parse(fs.readFileSync(findings, "utf8")) as {
				hasBlockers?: boolean;
				blockingFiles?: string[];
			})
		: undefined;
	const held = record?.blockingFiles
		?.map((file) => relative(proj, file))
		.sort()
		.join(",");
	// The commit gate reads the first two. The rest is the text the turn end
	// tells (a fact of its own), its delivery bookkeeping and its provenance.
	const recordRest = unread(record ?? {}, [
		"hasBlockers",
		"blockingFiles",
		"content",
		"blockerContent",
		"blockerDeliveries",
		"affectedFiles",
		"deliveryId",
		"provenance",
		"sessionId",
		"projectSeqStart",
		"projectSeqEnd",
		"fileSeqByPath",
		"fileContentHashes",
		"blockerContentHashes",
		"affectedFilesTruncated",
		"blockerWrittenAt",
		"consumed",
		"deliverTo",
	]);
	const log = path.join(data, "change-log.jsonl");
	const logRows = fs.existsSync(log) ? readNdjsonRows(log).rows : [];
	const latency = readNdjsonRows(path.join(home, "latency.log")).rows.filter(
		(row) => row.filePath === path.join(proj, target),
	);
	const changes = logRows
		.map((row) => {
			const range = row.changedRange as
				| { start: number; end: number }
				| undefined;
			const lines = range ? `${range.start}-${range.end}` : "no range";
			// When, by whom and in which turn; `seq` is the last row below.
			const rest = unread(row, [
				"source",
				"filePath",
				"changedRange",
				"fileSeq",
				"seq",
				"timestamp",
				"sessionId",
				"turnIndex",
			]);
			return `${row.source} ${relative(proj, String(row.filePath))} ${lines} file seq ${row.fileSeq}${rest}`;
		})
		.sort();
	return {
		blockerRecord: `${record?.hasBlockers ? `held: ${held}` : "none"}${recordRest}`,
		// In log order: two edits of one message record in either order, and the
		// project sequence still steps once for each.
		changeLog:
			changes.length > 0
				? [...changes, `project seq ${logRows.map((r) => r.seq).join(",")}`]
				: [],
		runners: latency
			.flatMap((row) =>
				row.type === "runner" &&
				// A runner this fixture's own config turns off.
				(row.metadata as { skipReason?: string } | undefined)?.skipReason !==
					"disabled-by-config"
					? [`${row.runnerId}:${row.status}`]
					: [],
			)
			.sort()
			.join(" "),
		editRow:
			latency
				.flatMap((row) => {
					if (row.type !== "tool_result") return [];
					const meta = row.metadata as
						| { preEditCapture?: boolean; runners?: { skipReason?: string }[] }
						| undefined;
					// The ast-grep pass 2 s after an edit, which this fixture's config
					// turns off: the run is over before it on a fast machine.
					if (
						!meta?.preEditCapture &&
						meta?.runners?.length &&
						meta.runners.every((r) => r.skipReason === "disabled-by-config")
					)
						return [];
					const when = meta?.preEditCapture ? " before the edit" : "";
					return [`${row.toolName ?? "dispatch"} ${row.result}${when}`];
				})
				.join(", ") || "none",
	};
}

/**
 * A finding line: its severity marker (or one above), line and message. Every
 * fixture message is one upper-case word. Each host labels a finding its own way
 * (`rule`, `[rule]`), which is the one part not compared.
 */
const FINDING =
	/^(?:(?:🔴|⚠|🟡|ℹ️?) )?L(\d+)(?: [\w-]+(?::\d+)?)?: ([A-Z]+-FINDING)(?: \[[\w:-]+\]| \([\w-]+\))?$/u;

/** Split one after-edit text into the findings it tells and every other line. */
function split(text: string): { told: string; notice: string } {
	const told: string[] = [];
	const notice: string[] = [];
	let severity = "";
	for (const line of text.split(" | ").filter(Boolean)) {
		const marker = /^(🔴|⚠|🟡|ℹ)/u.exec(line)?.[1];
		if (marker) severity = marker === "🔴" ? "error" : "warning";
		const found = FINDING.exec(line);
		if (found) told.push(`${severity} L${found[1]} ${found[2]}`);
		else notice.push(line);
	}
	return { told: told.join("; "), notice: notice.join(" | ") };
}

interface Named {
	file_path?: string;
}

/**
 * The hook's answer without the line that only names its file: pi shows its
 * text inside the edit's own result. An answer that names no file says so here.
 */
function withoutName(text: string, { file_path: at }: Named): string {
	if (!text) return text;
	const [head, ...rest] = text.split(" | ");
	if (
		!at ||
		!head.startsWith("🔎 pi-lens: ") ||
		!head.includes(path.basename(at))
	)
		return `names no file: ${text}`;
	if (!head.endsWith(path.basename(at))) return text;
	// A heading with nothing below it is not silence.
	return rest.length > 0 ? rest.join(" | ") : `bare heading: `;
}

/**
 * The function every edit adds below `f`, calling it. Only the review graph
 * knows of a caller, so `module_report` counts one once the graph has the edit.
 */
export const CALLER = "parityCaller";

/** Who `module_report` says is used. Another form of report is quoted whole. */
function graphOf(report: string): string {
	const source = /semantic\.source=\S+/.exec(report)?.[0];
	if (!source) return report;
	const used = lines(report).flatMap((line) => {
		const found = /^\d+-\d+\s+(\S+)\s+— exported, used by (\d+)$/u.exec(line);
		return found ? [`${found[1]} used by ${found[2]}`] : [];
	});
	return [source, ...used].join(" ");
}

/** A search answer: a hit for the target, none, or another form, quoted. */
function indexed(search: string, target: string): string {
	const hits = lines(search).flatMap((line) => {
		const found = /^\d+\.\s+(\S+)\s/.exec(line);
		return found ? [found[1]] : [];
	});
	// The search prints a hit in the platform's separator (`showPath`).
	const shown = path.join(...target.split("/"));
	if (hits.includes(shown)) return "finds the edit";
	return hits.length > 0 || search.includes("No files matched")
		? "does not find the edit"
		: search;
}

/**
 * The environment's `PATH` without `cue`, for both hosts: the missing-linter
 * scenario must not depend on the machine. A folder that has it is mirrored
 * without it under `scratch`, so what else it holds stays found.
 */
export function pathWithoutCue(scratch: string): string {
	const windows = process.platform === "win32";
	const names = windows ? ["cue.exe", "cue.cmd"] : ["cue"];
	return (process.env.PATH ?? "")
		.split(path.delimiter)
		.flatMap((dir, at) => {
			if (!names.some((name) => fs.existsSync(path.join(dir, name))))
				return [dir];
			// Windows gives no right to make links, so the folder goes as a whole.
			if (windows) return [];
			const mirror = path.join(scratch, `path-${at}`);
			fs.mkdirSync(mirror, { recursive: true });
			for (const entry of fs.readdirSync(dir))
				if (!names.includes(entry))
					fs.symlinkSync(path.join(dir, entry), path.join(mirror, entry));
			return [mirror];
		})
		.join(path.delimiter);
}

/** The identifier every edit adds, so a hit can only come from the edit. */
export const PROBE = "parityProbeName";

/** git's own words are not pi-lens's answer, so the command discards them. */
const COMMIT = `git commit -qm wip >/dev/null 2>&1; echo ${RAN_MARKER}`;

/** A commit that ran, with whatever pi-lens added to the command's answer. */
function afterCommit(gate: string, proj: string): string {
	if (!gate.includes(RAN_MARKER)) return gate;
	const added = plain(gate.replace(RAN_MARKER, ""), proj);
	return added ? `ran | ${added}` : "ran";
}

/** pi: the agent's own tools, in one real session. */
export async function throughPi(
	root: string,
	name: string,
	scenario: Scenario,
): Promise<Answer> {
	const proj = path.join(root, "pi", name, "proj");
	const target = seed(proj, scenario);
	// The turn end empties the worklist and pi runs it in the same step, so an
	// extension loaded after pi-lens copies it as each result leaves pi-lens.
	const copies = path.join(root, "pi", name, "worklist");
	const spy = path.join(root, "pi", name, "spy.mjs");

	fs.mkdirSync(copies, { recursive: true });
	fs.writeFileSync(
		spy,
		`import * as fs from "node:fs";
import { getProjectDataDir } from ${JSON.stringify(pathToFileURL(path.join(REPO, "clients/file-utils.js")).href)};
let n = 0;
export default (pi) => pi.on("tool_result", ({ toolName }) => {
	if (!["write", "edit", "bash"].includes(toolName)) return;
	const list = getProjectDataDir(${JSON.stringify(proj)}) + "/turn-state.json";
	fs.copyFileSync(list, ${JSON.stringify(copies)} + "/" + n++);
});
`,
	);
	// Both hosts build the search index and the graph before the first edit, so
	// a stale answer later is the edit's, not a scan that had not finished.
	const report = fauxToolCall("module_report", {
		path: path.join(proj, target),
	});
	const search = fauxToolCall("symbol_search", { query: PROBE });
	const replies: PiFauxReply[] = [
		step(fauxToolCall("project_report", {})),
		step(report),
		endTurn(),
		step(search),
		endTurn(),
	];
	for (const edits of scenario.turns) {
		if (edits.length > 0)
			replies.push(
				...edits.flatMap((change) =>
					"shell" in change
						? []
						: [step(readTarget(path.join(proj, change[0])))],
				),
				fauxAssistantMessage(
					edits.map((change) => {
						if ("shell" in change)
							return fauxToolCall("bash", { command: change.shell });
						const [file, from, to] = change;
						return to === undefined
							? fauxToolCall("write", {
									path: path.join(proj, file),
									content: from,
								})
							: fauxToolCall("edit", {
									path: path.join(proj, file),
									edits: [{ oldText: from, newText: to }],
								});
					}),
				),
			);
		replies.push(endTurn());
	}
	replies.push(
		step(fauxToolCall("bash", { command: COMMIT })),
		step(fauxToolCall("lens_diagnostics", { source: "session", mode: "all" })),
		step(report),
		step(search),
		endTurn(),
	);
	const session = await startPiSession({
		root,
		cwd: proj,
		git: false,
		responses: replies,
		...(scenario.untrusted && { projectTrusted: false }),
		// Drop every analyzer the helper turns off: the settings are the
		// project's, as they are for the MCP server.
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
		extraExtensions: { after: [spy] },
	});
	await session.prompt("warm up");
	await graphBuilt(() => getProjectDataDir(proj), target);
	// A later search, the usual case, reads a copy of its own.
	await searchIndexSaved(() => getProjectDataDir(proj), proj);
	await session.prompt("search once");
	const turnEnd: string[] = [];
	let seen = findingEntries(session).length;
	for (const turn of scenario.turns.keys()) {
		if (turn > 0) await answered(scenario, path.join(root, "home"));
		await session.prompt(`turn ${turn}`);
		const entries = findingEntries(session);
		turnEnd.push(
			entries
				.slice(seen)
				.map((entry) => plain(entry.content, proj))
				.join(" || "),
		);
		seen = entries.length;
	}
	const facts = stored(
		proj,
		getProjectDataDir(proj),
		path.join(root, "home"),
		target,
	);
	await session.prompt("read back");
	const transcript = session.requests.at(-1) ?? [];
	// One live session at a time: a second one would answer for the first.
	await session.dispose();
	const text = (tool: string): string[] =>
		toolResults(transcript, tool).map((result) => result.text);
	// The commit is the last shell command; the ones before it are edits.
	const gate = text("bash").at(-1) ?? "";
	const edits = transcript
		.filter(({ toolName }) =>
			["write", "edit", "bash"].includes(String(toolName)),
		)
		.slice(0, -1)
		.map((message) => split(plain(received(message).text, proj)));

	let last = 0;
	return {
		...facts,
		told: edits.map((edit) => edit.told),
		notice: edits.map((edit) => edit.notice),
		turnEnd,
		worklist: scenario.turns.flatMap(({ length }) => {
			last += length;
			return length > 0
				? [worklist(path.join(copies, String(last - 1)), "pi")]
				: [];
		}),
		commit: gate.includes(GATE_BLOCK) ? "refused" : afterCommit(gate, proj),
		stderr: [],
		session: plain(text("lens_diagnostics")[0] ?? "", proj),
		graph: graphOf(text("module_report").at(-1) ?? ""),
		wordIndex: indexed(text("symbol_search").at(-1) ?? "", target),
	};
}

/**
 * The one hunk of a one-place change, as Claude Code 2.1.358 sends it (captured
 * from a real session): 1-based starts and three lines of context.
 */
function structuredPatch(before: string, after: string): unknown[] {
	const [old, now] = [before, after].map((text) =>
		text.replace(/\n$/, "").split("\n"),
	);
	let head = 0;
	while (head < old.length && head < now.length && old[head] === now[head])
		head += 1;
	let tail = 0;
	while (
		tail < Math.min(old.length, now.length) - head &&
		old.at(-1 - tail) === now.at(-1 - tail)
	)
		tail += 1;
	if (head === old.length && head === now.length) return [];
	const from = Math.max(0, head - 3);
	const removed = old.slice(head, old.length - tail);
	const added = now.slice(head, now.length - tail);
	const below = old.slice(old.length - tail).slice(0, 3);
	const context = head - from + below.length;
	return [
		{
			oldStart: from + 1,
			oldLines: context + removed.length,
			newStart: from + 1,
			newLines: context + added.length,
			lines: [
				...old.slice(from, head).map((line) => ` ${line}`),
				...removed.map((line) => `-${line}`),
				...added.map((line) => `+${line}`),
				...below.map((line) => ` ${line}`),
			],
		},
	];
}

let toolUses = 0;

/**
 * Do what Claude Code's `Edit` (`to` given) or `Write` does to the file, and
 * return the part of its PostToolUse payload that tells of it.
 */
export function editAsClaudeCode(
	at: string,
	from: string,
	to?: string,
): Record<string, unknown> {
	const before = fs.existsSync(at) ? fs.readFileSync(at, "utf8") : undefined;
	const after = to === undefined ? from : (before ?? "").replace(from, to);
	fs.writeFileSync(at, after);
	const shared = {
		filePath: at,
		originalFile: before ?? null,
		structuredPatch: before === undefined ? [] : structuredPatch(before, after),
		userModified: false,
	};
	return {
		tool_use_id: `toolu_${++toolUses}`,
		...(to === undefined
			? {
					tool_name: "Write",
					tool_input: { file_path: at, content: from },
					tool_response: {
						type: before === undefined ? "create" : "update",
						content: from,
						...shared,
					},
				}
			: {
					tool_name: "Edit",
					tool_input: {
						file_path: at,
						old_string: from,
						new_string: to,
						replace_all: false,
					},
					tool_response: {
						oldString: from,
						newString: to,
						replaceAll: false,
						...shared,
					},
				}),
	};
}

/** Run the real hook bin with the payload Claude Code sends. */
function hook(
	proj: string,
	env: Record<string, string>,
	payload: Record<string, unknown> | undefined,
	stderr: string[],
	args: string[] = [],
): Promise<string> {
	const scannerTmp = path.join(path.dirname(proj), "scanner-tmp");
	fs.mkdirSync(scannerTmp, { recursive: true });
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [HOOK_BIN, ...args], {
			cwd: proj,
			env: {
				...process.env,
				...env,
				PI_LENS_TEST_SCANNER_TMPDIR: scannerTmp,
				PI_LENS_TEST_SCANNER_HARNESS: "1",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			err += chunk;
		});
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			out += chunk;
		});
		child.on("error", reject);
		child.on("close", (code, signal) => {
			if (err.trim()) stderr.push(plain(err, proj));
			if (code === 0) resolve(out);
			else
				reject(
					new Error(`the hook ended with ${signal ?? code}: ${out}${err}`),
				);
		});
		child.stdin.end(payload && JSON.stringify({ cwd: proj, ...payload }));
	});
}

const hookEnv = (home: string) => ({
	PILENS_DATA_DIR: path.join(home, "data"),
	PI_LENS_HOME: path.join(home, "home"),
	PI_LENS_TEST_MODE: "0",
	PI_LENS_ALLOW_SLOW_FS_SCAN: "1",
	PI_LENS_WARM_STALENESS_CHECK: "0",
});

/** A resident server alone, for what the after-edit hook makes it record. */
export async function startHookedProject(
	root: string,
	files: Record<string, string>,
	extraEnv: Record<string, string> = {},
	scenario: Partial<Scenario> = {},
) {
	const home = path.join(root, "hooked");
	const proj = path.join(home, "proj");
	seed(proj, { files, turns: [], ...scenario });
	const env = { ...hookEnv(home), ...extraEnv };
	const server = new McpHarness({ cwd: proj, env, defaultTimeoutMs: 60_000 });
	await server.request(1, "initialize", {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "hooked", version: "0" },
	});
	server.notify("notifications/initialized");
	await server.request(2, "tools/call", {
		name: "pilens_session_start",
		arguments: { cwd: proj },
	});
	// The server listens on its own time; a call before that falls back cold.
	await server.waitForStderr("warm side-channel listening");
	const data = serverDataDir(env.PILENS_DATA_DIR);
	const turnState = path.join(data, "turn-state.json");
	let id = 2;
	return {
		proj,
		turnState,
		/** What an agent does: ask for one file's diagnostics. */
		ask: (file: string) =>
			server.request(++id, "tools/call", {
				name: "pilens_analyze",
				arguments: { file: path.join(proj, file), cwd: proj },
			}),
		/** Run the bin with these arguments and, when given, this stdin payload. */
		cli: (args: string[], payload?: Record<string, unknown>): Promise<string> =>
			hook(proj, env, payload, [], args),
		/** The turn end an agent asks for, with no `files`; `cwd` names its project. */
		async turnEnd(cwd = proj): Promise<string> {
			const reply = await server.request(++id, "tools/call", {
				name: "pilens_turn_end",
				arguments: { cwd },
			});
			return (reply.result as { content: { text: string }[] }).content[0].text;
		},
		/** Run the hook bin with the payload of an edit that landed. */
		edited: (payload: Record<string, unknown>): Promise<string> =>
			hook(proj, env, { hook_event_name: "PostToolUse", ...payload }, []),
		/** What the session holds of one file: its worklist entry and its rows. */
		recordOf(file: string): { worklist: string; changeLog: string[] } {
			const about = (row: string): boolean => row.includes(`${file} `);
			return {
				worklist:
					worklist(turnState, "mcp").split("; ").find(about) ?? "no entry",
				changeLog: stored(proj, data, env.PI_LENS_HOME, file).changeLog.filter(
					about,
				),
			};
		},
		/** End the server and keep the project: the bin is on its own. */
		kill: () => server.kill(),
		dispose: () => server.dispose(),
	};
}

/** Claude Code: the bytes land on disk, then the after-edit and Stop hooks run. */
export async function throughMcp(
	root: string,
	name: string,
	scenario: Scenario,
): Promise<Answer & { analyze: string }> {
	const home = path.join(root, "mcp", name);
	const proj = path.join(home, "proj");
	const target = seed(proj, scenario);
	const env = hookEnv(home);
	const server = new McpHarness({ cwd: proj, env, defaultTimeoutMs: 60_000 });
	try {
		let id = 0;
		const call = async (
			tool: string,
			args: Record<string, unknown> = {},
		): Promise<string> => {
			const reply = await server.request(++id, "tools/call", {
				name: tool,
				arguments: args,
			});
			const { content } = reply.result as { content: { text: string }[] };
			return content.map((block) => block.text).join("\n");
		};
		await server.request(++id, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "one-edit", version: "0" },
		});
		server.notify("notifications/initialized");
		// pi's session start runs before the first edit; so does this one.
		await call("pilens_session_start", { cwd: proj });
		await call("pilens_project_report");
		await call("pilens_module_report", { path: path.join(proj, target) });
		await call("pilens_symbol_search", { query: PROBE });
		await graphBuilt(() => serverDataDir(env.PILENS_DATA_DIR), target);
		await searchIndexSaved(() => serverDataDir(env.PILENS_DATA_DIR), proj);
		const stderr: string[] = [];
		const run = (payload: Record<string, unknown>): Promise<string> =>
			hook(proj, env, payload, stderr);
		const told: ReturnType<typeof split>[] = [];
		const lists: string[] = [];
		const turnEnd: string[] = [];
		for (const [turn, edits] of scenario.turns.entries()) {
			if (turn > 0) await answered(scenario, env.PI_LENS_HOME);
			for (const change of edits) {
				let payload: Record<string, unknown>;
				if ("shell" in change) {
					// pi-lens registers its hook for Edit and Write only; the bin is
					// still sent the command, as a wider matcher would send it.
					execFileSync("bash", ["-c", change.shell], { cwd: proj });
					payload = {
						tool_name: "Bash",
						tool_input: { command: change.shell },
					};
				} else {
					const [file, from, to] = change;
					payload = editAsClaudeCode(path.join(proj, file), from, to);
				}
				const out = await run({ hook_event_name: "PostToolUse", ...payload });
				told.push(
					split(withoutName(plain(out, proj), payload.tool_input as Named)),
				);
			}
			if (edits.length > 0)
				lists.push(
					worklist(
						path.join(serverDataDir(env.PILENS_DATA_DIR), "turn-state.json"),
						"mcp",
					),
				);
			turnEnd.push(plain(await run({ hook_event_name: "Stop" }), proj));
		}
		const facts = stored(
			proj,
			serverDataDir(env.PILENS_DATA_DIR),
			env.PI_LENS_HOME,
			target,
		);
		const at = path.join(proj, target);
		// pi-lens registers no PreToolUse hook; whatever the bin would say to one
		// is the answer.
		const commit =
			(await run({
				hook_event_name: "PreToolUse",
				tool_name: "Bash",
				tool_input: { command: 'git commit -m "wip"' },
			})) || "ran";
		return {
			...facts,
			told: told.map((edit) => edit.told),
			notice: told.map((edit) => edit.notice),
			turnEnd,
			worklist: lists,
			commit,
			stderr,
			session: plain(
				await call("pilens_diagnostics", { source: "session", mode: "all" }),
				proj,
			),
			graph: graphOf(await call("pilens_module_report", { path: at })),
			wordIndex: indexed(
				await call("pilens_symbol_search", { query: PROBE }),
				target,
			),
			analyze: plain(
				// The fenced block is the header and rows above it, as JSON.
				(await call("pilens_analyze", { file: at, cwd: proj })).replace(
					/\n```json\n[\s\S]*?\n```/,
					"",
				),
				proj,
			),
		};
	} finally {
		server.dispose();
		// The Stop hook's status file is in the temp folder itself.
		fs.rmSync(turnEndStatusPathForCwd(proj), { force: true });
	}
}
