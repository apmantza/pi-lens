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
import { vi } from "vitest";
import { getProjectDataDir } from "../../clients/file-utils.js";
import { turnEndStatusPathForCwd } from "../../clients/mcp/ipc.js";
import { AUTOMATION_FRAMING } from "../../clients/runtime-context.js";
import { McpHarness } from "../mcp/harness.js";
import { execFileSync } from "./git-fixture-env.js";
import { readNdjsonRows } from "./ndjson-rows.js";
import {
	GATE_BLOCK,
	RAN_MARKER,
	commitAttempt,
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

/** One `edit` (a text and what replaces it), or a `write` of the whole file. */
export type FileEdit =
	| readonly [file: string, from: string, to: string]
	| readonly [file: string, content: string];

export interface Scenario {
	/** The project as committed; `src/target.ts` is the file the facts name. */
	files: Record<string, string>;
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
	/** The bundled checks' `runner:status` rows of the target, and whether the edit has its own row. */
	runners: string;
	editRow: string;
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

/** The parts of a text no two runs share. */
function plain(text: string, proj: string): string {
	return lines(
		text
			.replaceAll("\\", "/")
			.replaceAll(proj.replaceAll("\\", "/"), "<proj>")
			.replace(/\S+(?=\/cache\/)/g, "<data>")
			.replaceAll(AUTOMATION_FRAMING, "")
			.replace("🔎 pi-lens turn-end\n", "")
			// Which analyzers are installed is the machine's.
			.replace(/ Not run: .*|; not run for trust: .*/g, "")
			.replace(/ \(scanned <1m ago\)/g, "")
			.replace(/ · \d+ms|, \d+ms/g, "")
			.split("\nresult ok")[0],
	).join(" | ");
}

/** The lines of a session report that name a finding or qualify the answer. */
const findings = (report: string): string =>
	report
		.split(" | ")
		.filter((line) =>
			/-FINDING|^- \S+:\S+ \[|^No issues|still holds|not checked, so/.test(
				line,
			),
		)
		.join(" | ");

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

/** Both hosts build the graph in the background; the edit waits for it. */
const graphBuilt = async (
	data: () => string,
	target: string,
): Promise<void> => {
	if (!target.startsWith("src/")) return;
	await until("the review graph", () =>
		fs.existsSync(path.join(data(), "cache", "review-graph.json.gz")),
	);
};

/** A worklist file as text. */
function worklist(file: string): string {
	if (!fs.existsSync(file)) return "empty";
	const { files, owner } = JSON.parse(fs.readFileSync(file, "utf8")) as {
		files: Record<
			string,
			{
				modifiedRanges: { start: number; end: number }[];
				importsChanged: boolean;
			}
		>;
		owner?: { kind: string };
	};
	const rows = Object.entries(files).map(
		([name, { modifiedRanges, importsChanged }]) =>
			`${name} ${modifiedRanges.map((r) => `${r.start}-${r.end}`).join(",")}${importsChanged ? " importsChanged" : ""}`,
	);
	return rows.length > 0
		? `${owner?.kind}: ${rows.sort().join("; ")}`
		: "empty";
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
	const log = path.join(data, "change-log.jsonl");
	const latency = readNdjsonRows(path.join(home, "latency.log")).rows.filter(
		(row) => row.filePath === path.join(proj, target),
	);
	return {
		blockerRecord: record?.hasBlockers
			? `held: ${record.blockingFiles
					?.map((f) => relative(proj, f))
					.sort()
					.join(",")}`
			: "none",
		changeLog: (fs.existsSync(log) ? readNdjsonRows(log).rows : [])
			.map((row) => {
				const range = row.changedRange as { start: number; end: number };
				return `${row.source} ${relative(proj, String(row.filePath))} ${range?.start}-${range?.end}`;
			})
			.sort(),
		runners: [
			...new Set(
				latency.flatMap((row) =>
					row.type === "runner" &&
					["lsp", "tree-sitter"].includes(String(row.runnerId))
						? [`${row.runnerId}:${row.status}`]
						: [],
				),
			),
		]
			.sort()
			.join(" "),
		editRow:
			latency
				.flatMap((row) =>
					row.type === "tool_result" && row.toolName
						? [`${row.toolName} ${row.result}`]
						: [],
				)
				.join(", ") || "none",
	};
}

/**
 * Split one after-edit text into the findings it tells and everything else.
 * Every fixture message is one upper-case word, so a finding is recognised by
 * its line and that word; the marker above it (or on it) is its severity.
 */
function split(text: string): { told: string; notice: string } {
	const told: string[] = [];
	const notice: string[] = [];
	let severity = "";
	for (const line of text.split(" | ").filter(Boolean)) {
		const marker = /^(🔴|⚠|🟡|ℹ)/u.exec(line)?.[1];
		if (marker) severity = marker === "🔴" ? "error" : "warning";
		const found = /\bL(\d+)\b.*?\b([A-Z]+-FINDING)\b/.exec(line);
		if (found) told.push(`${severity} L${found[1]} ${found[2]}`);
		// The header's counts, the source line and the section title repeat the
		// findings above; anything unknown stays visible.
		else if (
			!/^🔎 pi-lens: \S+ — \d+ blocking|^→ |^🔴 STOP — \d+ issue/u.test(line)
		)
			notice.push(line);
	}
	return { told: told.join("; "), notice: notice.join(" | ") };
}

const graphOf = (report: string): string =>
	/semantic\.source=\S+/.exec(report)?.[0] ?? report;
const indexed = (search: string, target: string): string =>
	lines(search).some((line) =>
		new RegExp(`^\\d+\\.\\s+${target}\\s`).test(line),
	)
		? "finds the edit"
		: "does not find the edit";

/** The identifier every edit adds, so a hit can only come from the edit. */
export const PROBE = "parityProbeName";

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
	if (toolName !== "write" && toolName !== "edit") return;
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
		step(search),
		endTurn(),
	];
	for (const edits of scenario.turns) {
		if (edits.length > 0)
			replies.push(
				...edits.map(([file]) => step(readTarget(path.join(proj, file)))),
				fauxAssistantMessage(
					edits.map(([file, from, to]) =>
						to === undefined
							? fauxToolCall("write", {
									path: path.join(proj, file),
									content: from,
								})
							: fauxToolCall("edit", {
									path: path.join(proj, file),
									edits: [{ oldText: from, newText: to }],
								}),
					),
				),
			);
		replies.push(endTurn());
	}
	replies.push(
		step(commitAttempt()),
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
	const gate = text("bash")[0] ?? "";
	const edits = transcript
		.filter(({ toolName }) => toolName === "write" || toolName === "edit")
		.map((message) =>
			split(
				plain(received(message).text.replace(/^Successfully .*/, ""), proj),
			),
		);

	let last = 0;
	return {
		...facts,
		told: edits.map((edit) => edit.told),
		notice: edits.map((edit) => edit.notice),
		turnEnd,
		worklist: scenario.turns.flatMap(({ length }) => {
			last += length;
			return length > 0 ? [worklist(path.join(copies, String(last - 1)))] : [];
		}),
		commit: gate.includes(GATE_BLOCK)
			? "refused"
			: gate.includes(RAN_MARKER)
				? "ran"
				: gate,
		session: findings(plain(text("lens_diagnostics")[0] ?? "", proj)),
		graph: graphOf(text("module_report").at(-1) ?? ""),
		wordIndex: indexed(text("symbol_search").at(-1) ?? "", target),
	};
}

/** Run the real hook bin with the payload Claude Code sends. */
function hook(
	proj: string,
	env: Record<string, string>,
	payload: Record<string, unknown>,
): Promise<string> {
	const scannerTmp = path.join(path.dirname(proj), "scanner-tmp");
	fs.mkdirSync(scannerTmp, { recursive: true });
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [HOOK_BIN], {
			cwd: proj,
			env: {
				...process.env,
				...env,
				PI_LENS_TEST_SCANNER_TMPDIR: scannerTmp,
				PI_LENS_TEST_SCANNER_HARNESS: "1",
			},
			stdio: ["pipe", "pipe", "ignore"],
		});
		let out = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			out += chunk;
		});
		child.on("error", reject);
		child.on("close", (code, signal) =>
			code === 0
				? resolve(out)
				: reject(new Error(`the hook ended with ${signal ?? code}: ${out}`)),
		);
		child.stdin.end(JSON.stringify({ cwd: proj, ...payload }));
	});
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
	const env = {
		PILENS_DATA_DIR: path.join(home, "data"),
		PI_LENS_HOME: path.join(home, "home"),
		PI_LENS_TEST_MODE: "0",
		PI_LENS_ALLOW_SLOW_FS_SCAN: "1",
		PI_LENS_WARM_STALENESS_CHECK: "0",
	};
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
		const told: ReturnType<typeof split>[] = [];
		const lists: string[] = [];
		const turnEnd: string[] = [];
		for (const [turn, edits] of scenario.turns.entries()) {
			if (turn > 0) await answered(scenario, env.PI_LENS_HOME);
			for (const [file, from, to] of edits) {
				const at = path.join(proj, file);
				fs.writeFileSync(
					at,
					to === undefined
						? from
						: fs.readFileSync(at, "utf8").replace(from, to),
				);
				const out = await hook(proj, env, {
					hook_event_name: "PostToolUse",
					tool_input: { file_path: at },
				});
				told.push(split(plain(out, proj)));
			}
			if (edits.length > 0)
				lists.push(
					worklist(
						path.join(serverDataDir(env.PILENS_DATA_DIR), "turn-state.json"),
					),
				);
			turnEnd.push(
				plain(await hook(proj, env, { hook_event_name: "Stop" }), proj),
			);
		}
		const facts = stored(
			proj,
			serverDataDir(env.PILENS_DATA_DIR),
			env.PI_LENS_HOME,
			target,
		);
		const at = path.join(proj, target);
		return {
			...facts,
			told: told.map((edit) => edit.told),
			notice: told.map((edit) => edit.notice),
			turnEnd,
			worklist: lists,
			// The bin is the only thing Claude Code runs before a command: it says
			// nothing about a commit, so the commit runs.
			commit:
				(await hook(proj, env, {
					hook_event_name: "PreToolUse",
					tool_name: "Bash",
					tool_input: { command: 'git commit -m "wip"' },
				})) || "ran",
			session: findings(
				plain(
					await call("pilens_diagnostics", { source: "session", mode: "all" }),
					proj,
				),
			),
			graph: graphOf(await call("pilens_module_report", { path: at })),
			wordIndex: indexed(
				await call("pilens_symbol_search", { query: PROBE }),
				target,
			),
			analyze: plain(
				(await call("pilens_analyze", { file: at, cwd: proj })).split(
					"\n```json",
				)[0],
				proj,
			),
		};
	} finally {
		server.dispose();
		// The Stop hook's status file is in the temp folder itself.
		fs.rmSync(turnEndStatusPathForCwd(proj), { force: true });
	}
}
