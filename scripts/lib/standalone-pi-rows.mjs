/**
 * The judging half of scripts/standalone-pi-smoke.mjs: pure functions over what
 * one pi session showed the agent and what pi-lens wrote to its own logs.
 * No I/O, so tests/scripts/standalone-pi-rows.test.ts drives each row.
 *
 * A session's evidence:
 *   { execPath, bun,            what the host said of itself
 *     commands: [name],         from `get_commands`
 *     notices: [text],          what pi showed the user
 *     steps: { <id>: { text, isError, later } },  one scripted tool call each
 *     latency: [record],        pi-lens's latency.log
 *     timeouts: [string],       waits that ran out
 *     leftovers: [string],      processes still alive after the session
 *     failures: [string],       rpc-load-check's reading of the RPC stream
 *     expectedNotices: [string], failure prefixes this session causes on purpose
 *     turnsEnded: number,       of the two prompts sent
 *     exitedEarly: string }     set when pi left before it was told to
 * `text` is the tool result; `later` is every message pi sent the model after it.
 */

/** A host that is pi itself, never Node: only then does a run prove anything. */
export function isStandaloneHost(host) {
	if (!host?.execPath || typeof host.bun !== "string") return false;
	const name = host.execPath.split(/[\\/]/).pop();
	return !/^(node|nodejs|bun)(\.exe)?$/i.test(name ?? "");
}

const seen = (step) => `${step?.text ?? ""}\n${step?.later ?? ""}`;

/** The notice a session without Node causes on purpose. */
export const NODE_GONE = "pi-lens: no Node.js found";

/** The scanners the normal session must hear from: LSP server id and binary. */
export const SCANNERS = [
	{ serverId: "opengrep", binary: "opengrep" },
	{ serverId: "typos", binary: "typos-lsp" },
];

/** A tool result without pi's own wording around pi-lens's answer. */
const answer = (step) =>
	step.text
		.split("\n\n⚠ BLIND WRITE")[0]
		.replace(/^Successfully wrote to [^\s⚠✓]+/, "")
		.replace(/ · \d+ms/, "")
		.trim();

/**
 * Which of `tools` the text names, as `name` or `name (reason)`. A name in the
 * list of runners still pending does not report the tool absent. `later` is
 * JSON, so its line breaks are read back first.
 */
export function namedTools(text, tools) {
	const told = String(text)
		.replaceAll("\\n", "\n")
		.replace(/⏳ Pending runners \(reported at turn end\):[^\n]*/g, "");
	return tools.filter((tool) =>
		new RegExp(`(?<![\\w-])${tool}(?![\\w-])`).test(told),
	);
}

const rowsOf = (latency, runnerId, fileName) =>
	latency.filter(
		(r) =>
			r.type === "runner" &&
			r.runnerId === runnerId &&
			String(r.filePath ?? "").endsWith(fileName),
	);

const pass = { status: "pass", detail: "" };
const fail = (detail) => ({ status: "fail", detail });

function excerpt(text) {
	return JSON.stringify(String(text ?? "").slice(0, 300));
}

function step(evidence, id) {
	const found = evidence?.steps?.[id];
	if (found) return { found };
	const timeouts = evidence?.timeouts?.join("; ") || "no wait ran out";
	return { missing: fail(`the "${id}" tool call never ran (${timeouts})`) };
}

/** A linter's own rule id reaches the agent. */
function ruleShown(evidence, id, rule, runnerId, fileName) {
	const { found, missing } = step(evidence, id);
	if (missing) return missing;
	const ran = rowsOf(evidence.latency, runnerId, fileName);
	if (!ran.some((r) => r.status !== "skipped" && r.diagnosticCount > 0)) {
		return fail(
			`no ${runnerId} row with a finding in latency.log (${ran.map((r) => `${r.status}:${r.metadata?.skipReason ?? r.diagnosticCount}`).join(", ") || "none"})`,
		);
	}
	return seen(found).includes(rule)
		? pass
		: fail(`${rule} never reached the agent: ${excerpt(found.text)}`);
}

export function judgeLoad(evidence) {
	const lens = (evidence?.commands ?? []).filter((n) => n.startsWith("lens-"));
	return lens.length ? pass : fail("no lens-* command registered");
}

export const judgeMarkdown = (evidence) =>
	ruleShown(evidence, "md", "MD012", "markdownlint", "doc.md");

export const judgeCss = (evidence) =>
	ruleShown(evidence, "css", "color-no-invalid-hex", "stylelint", "style.css");

/**
 * The error from the server pi-lens picked for this project, not from the one
 * it falls back to when that launch fails.
 */
export function judgeTypeScript(evidence) {
	const { found, missing } = step(evidence, "ts");
	if (missing) return missing;
	if (!seen(found).includes("not assignable to type 'number'"))
		return fail(
			`the type error never reached the agent: ${excerpt(found.text)}`,
		);
	const fallback = evidence.latency.find(
		(r) =>
			r.phase === "degradation_ledger" &&
			String(r.metadata?.subject ?? "").startsWith("typescript-native-alias:"),
	);
	if (fallback)
		return fail(
			"the native TypeScript server did not start; the error came from the fallback",
		);
	const native = evidence.latency.some(
		(r) =>
			r.phase === "lsp_server_spawned" &&
			r.metadata?.serverId === "typescript" &&
			r.metadata?.launchVariant === "native-ts7",
	);
	return native ? pass : fail("no native-ts7 TypeScript server was spawned");
}

export function judgeCleanCommit(evidence) {
	const { found, missing } = step(evidence, "commitClean");
	if (missing) return missing;
	return found.isError
		? fail(`the clean commit was refused: ${excerpt(found.text)}`)
		: pass;
}

export function judgeBadCommit(evidence) {
	const { found, missing } = step(evidence, "commitBroken");
	if (missing) return missing;
	if (!found.isError) return fail("the commit with a real error went through");
	return found.text.includes("COMMIT BLOCKED") && found.text.includes("MD012")
		? pass
		: fail(`refused, but not for MD012: ${excerpt(found.text)}`);
}

/** Saved by the worker: at least one offloaded save and none on the main thread. */
function savedByWorker(evidence, phase) {
	const saves = (evidence?.latency ?? []).filter(
		(r) => r.phase === phase && typeof r.metadata?.offloaded === "boolean",
	);
	if (!saves.length)
		return fail(`no ${phase} row (${evidence?.timeouts?.join("; ") ?? ""})`);
	const main = saves.filter((r) => !r.metadata.offloaded);
	return main.length
		? fail(
				`${main.length} of ${saves.length} ${phase} saves ran on the main thread`,
			)
		: pass;
}

export const judgeGraphWorker = (evidence) =>
	savedByWorker(evidence, "review_graph_persist");
export const judgeSnapshotWorker = (evidence) =>
	savedByWorker(evidence, "project_snapshot_persist");

/** A scanner answered for a file of this session; installed is not enough. */
export const judgeScanner = (serverId) => (evidence) =>
	(evidence?.latency ?? []).some(
		(r) =>
			r.phase === "lsp_aux_wait_outcome" &&
			r.metadata?.outcomes?.some(
				(o) => o.serverId === serverId && o.outcome === "answered",
			),
	)
		? pass
		: fail(`the ${serverId} scanner never answered for a file`);

/** pi-lens's own tools installed by npm while pi is the host. */
export function judgeInstall(evidence) {
	const missing = (evidence?.expectedTools ?? []).filter(
		(t) => !evidence.installedTools.includes(t),
	);
	if (!evidence?.expectedTools?.length) return fail("no tool was expected");
	return missing.length
		? fail(`npm did not install: ${missing.join(", ")}`)
		: pass;
}

const RUNTIME = "a runtime it needs (such as Node.js or Java) is not installed";

/** The npm linters a session without Node must skip, and the file each is for. */
const NPM_LINTERS = [
	["markdownlint", "doc.md"],
	["stylelint", "style.css"],
	["oxlint", "bad.ts"],
];

/**
 * What every session without Node must get right, whatever else it gets wrong:
 * each npm linter's durable row says `runtime-missing`, stylelint is named to
 * the agent, and the user is told about Node exactly once. A known defect is
 * judged only on top of this, on the exact wrong answer: any other answer is
 * red, so a fixed one gets promoted to a required row.
 */
function judgeNoNode(evidence, wrongAnswer) {
	for (const id of ["md", "css", "ts", "graph"]) {
		const { missing } = step(evidence, id);
		if (missing) return missing;
	}
	for (const [runnerId, file] of NPM_LINTERS) {
		const reasons = rowsOf(evidence.latency, runnerId, file).map(
			(r) => r.metadata?.skipReason ?? r.status,
		);
		if (!reasons.length || reasons.some((r) => r !== "runtime-missing"))
			return fail(
				`${runnerId} on ${file} must be skipped as runtime-missing, got ${reasons.join(", ") || "no row"}`,
			);
	}
	if (!seen(evidence.steps.css).includes(`stylelint: ${RUNTIME}`))
		return fail(
			`stylelint is not named to the agent: ${excerpt(evidence.steps.css.text)}`,
		);
	const told = (evidence.notices ?? []).filter((n) => n.includes(NODE_GONE));
	if (told.length !== 1)
		return fail(`the user was told about Node ${told.length} times, not once`);
	if (!wrongAnswer) return pass;
	const wrong = wrongAnswer(evidence.steps);
	return wrong
		? { status: "known-defect", detail: wrong }
		: fail(
				`the recorded wrong answer changed (make this a required row if it is now right): ${excerpt(evidence.steps.md.text)} ${excerpt(evidence.steps.ts.text)}`,
			);
}

/** No Node, nothing installed. */
export const judgeNoNodeFresh = (evidence) => judgeNoNode(evidence);

/** Node gone after the tools were installed: a file with errors reads clean. */
export const judgeNoNodeInstalled = (evidence) =>
	judgeNoNode(evidence, ({ md }) =>
		answer(md) === "✓ Markdown clean" &&
		!namedTools(seen(md), ["markdownlint"]).length
			? '"✓ Markdown clean" for a file with two MD012 errors; markdownlint was skipped'
			: undefined,
	);

/**
 * markdownlint and oxlint are skipped, and nothing the agent reads names them.
 * The notice around the gap differs from run to run, so it is not pinned.
 */
export const judgeNoNodeUnnamed = (evidence) =>
	judgeNoNode(evidence, (steps) =>
		Object.values(steps).some(
			(s) => namedTools(seen(s), ["markdownlint", "oxlint"]).length,
		)
			? undefined
			: "markdownlint and oxlint are skipped and the agent is never told their names",
	);

const TS_SILENT =
	"⚠ JavaScript/TypeScript unconfirmed — no primary language server answered (it could not be started, or was still starting)";

/** The language servers npm installs do not say Node is what they lack. */
export const judgeNoNodeLanguageServer = (evidence) =>
	judgeNoNode(evidence, ({ ts, graph }) =>
		answer(graph) === TS_SILENT &&
		![ts, graph].some((s) => seen(s).includes("Node.js"))
			? 'TypeScript reads "no primary language server answered (it could not be started, or was still starting)"; Node is not named'
			: undefined,
	);

/**
 * Whether a session ran as it should, whatever its rows say: on the standalone
 * pi, both prompts settled, pi still there at the end, no error or warning
 * notice and no extension error beyond those the session expects, and no
 * process left behind.
 */
export function judgeSession(evidence) {
	if (!evidence || evidence.error)
		return fail(`gave no evidence: ${evidence?.error ?? ""}`);
	const expected = evidence.expectedNotices ?? [];
	const problems = (evidence.failures ?? []).filter(
		(f) => !expected.some((prefix) => f.startsWith(prefix)),
	);
	if (!isStandaloneHost(evidence))
		problems.push(
			`the host is not the standalone pi: execPath=${evidence.execPath} bun=${evidence.bun}`,
		);
	if (evidence.exitedEarly) problems.push(`pi exited: ${evidence.exitedEarly}`);
	if (!(evidence.turnsEnded >= 2))
		problems.push(`${evidence.turnsEnded ?? 0} of 2 turns settled`);
	if (evidence.leftovers?.length)
		problems.push(
			`still running after the session: ${evidence.leftovers.join(", ")}`,
		);
	return problems.length ? fail(problems.join("; ")) : pass;
}

/** Row id, the session that yields its evidence, and its judge. */
export const ROWS = [
	["load", "edits", judgeLoad],
	["install", "provision", judgeInstall],
	...SCANNERS.map(({ serverId }) => [
		`scanner-${serverId}`,
		"edits",
		judgeScanner(serverId),
	]),
	["markdown", "edits", judgeMarkdown],
	["css", "edits", judgeCss],
	["typescript", "edits", judgeTypeScript],
	["clean-commit", "commit", judgeCleanCommit],
	["bad-commit", "commit", judgeBadCommit],
	["graph-worker", "edits", judgeGraphWorker],
	["snapshot-worker", "edits", judgeSnapshotWorker],
	["no-node-fresh", "no-node-fresh", judgeNoNodeFresh],
	["no-node-installed", "no-node-installed", judgeNoNodeInstalled],
	["no-node-unnamed", "no-node-fresh", judgeNoNodeUnnamed],
	["no-node-language-server", "no-node-fresh", judgeNoNodeLanguageServer],
];

/** Rows this run may skip, with the reason. Any other skip is a failure. */
export const DECLARED_SKIPS = {};

/**
 * The verdict: one result per row, plus one for each session that did not run
 * as it should. A row whose
 * session produced no evidence is a failure, and so is an undeclared skip.
 */
export function judgeRun(sessions, rows = ROWS, declared = DECLARED_SKIPS) {
	const results = rows.map(([id, name, judge]) => {
		if (declared[id])
			return { id, status: "skip", detail: declared[id], declared: true };
		const evidence = sessions[name];
		if (!evidence || evidence.error)
			return {
				id,
				...fail(`session "${name}" gave no evidence: ${evidence?.error ?? ""}`),
			};
		return { id, ...judge(evidence) };
	});
	for (const [name, evidence] of Object.entries(sessions)) {
		const session = judgeSession(evidence);
		if (session.status === "fail")
			results.push({ id: `session:${name}`, ...session });
	}
	const bad = results.filter(
		(r) => r.status === "fail" || (r.status === "skip" && !r.declared),
	);
	return { results, code: bad.length ? 1 : 0 };
}
