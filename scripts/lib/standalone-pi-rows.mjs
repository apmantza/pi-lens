/**
 * The judging half of scripts/standalone-pi-smoke.mjs: pure functions over what
 * one pi session showed the agent and what pi-lens wrote to its own logs.
 * No I/O, so tests/scripts/standalone-pi-rows.test.ts drives each row.
 *
 * A session's evidence:
 *   { execPath, bun,            what the host said of itself
 *     commands: [name],         from `get_commands`
 *     steps: { <id>: { text, isError, later } },  one scripted tool call each
 *     latency: [record],        pi-lens's latency.log
 *     timeouts: [string],       waits that ran out
 *     leftovers: [string] }     processes still alive after the session
 * `text` is the tool result; `later` is every message pi sent the model after it.
 */

/** A host that is pi itself, never Node: only then does a run prove anything. */
export function isStandaloneHost(host) {
	if (!host?.execPath || typeof host.bun !== "string") return false;
	const name = host.execPath.split(/[\\/]/).pop();
	return !/^(node|nodejs|bun)(\.exe)?$/i.test(name ?? "");
}

const seen = (step) => `${step?.text ?? ""}\n${step?.later ?? ""}`;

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

/**
 * Without Node, each skipped check must say Node is missing. Today none does.
 * A known-defect row is red when the answer is neither the right one nor the
 * recorded wrong one, and red again once it is right, so it gets promoted.
 */
function judgeNoNode(evidence, wrongAnswer) {
	const ids = ["md", "css", "ts"];
	for (const id of ids) {
		const { missing } = step(evidence, id);
		if (missing) return missing;
	}
	const saysNode = ids.filter((id) =>
		/no Node\.js found/.test(seen(evidence.steps[id])),
	);
	if (saysNode.length === ids.length)
		return fail(
			"each skipped check now says Node is missing: make this a required row",
		);
	const wrong = wrongAnswer(evidence);
	return wrong
		? { status: "known-defect", detail: wrong }
		: fail(
				`neither the right answer nor the recorded wrong one: ${excerpt(evidence.steps.md.text)}`,
			);
}

/** No Node, nothing installed: the Markdown check is left out without a word. */
export const judgeNoNodeFresh = (evidence) =>
	judgeNoNode(evidence, ({ steps, latency }) => {
		const md = rowsOf(latency, "markdownlint", "doc.md");
		const silent =
			md.some((r) => r.metadata?.skipReason === "not-installed") &&
			!/markdownlint|MD012|no Node\.js found/i.test(seen(steps.md));
		return silent && steps.css.text.includes("stylelint: not installed")
			? 'Markdown: skipped "not-installed" and nothing said; CSS: "stylelint: not installed"'
			: undefined;
	});

/** Node gone after the tools were installed: a file with errors reads clean. */
export const judgeNoNodeInstalled = (evidence) =>
	judgeNoNode(evidence, ({ steps, latency }) => {
		const md = rowsOf(latency, "markdownlint", "doc.md");
		return md.some((r) => r.status === "skipped") &&
			steps.md.text.includes("Markdown clean")
			? '"✓ Markdown clean" for a file with two MD012 errors; markdownlint was skipped'
			: undefined;
	});

export function judgeNoLeftovers(evidence) {
	const left = evidence?.leftovers ?? [];
	return left.length
		? fail(`still running after the session: ${left.join(", ")}`)
		: pass;
}

/** Row id, the session that yields its evidence, and its judge. */
export const ROWS = [
	["load", "edits", judgeLoad],
	["install", "provision", judgeInstall],
	["markdown", "edits", judgeMarkdown],
	["css", "edits", judgeCss],
	["typescript", "edits", judgeTypeScript],
	["clean-commit", "commit", judgeCleanCommit],
	["bad-commit", "commit", judgeBadCommit],
	["graph-worker", "edits", judgeGraphWorker],
	["snapshot-worker", "edits", judgeSnapshotWorker],
	["no-node-fresh", "no-node-fresh", judgeNoNodeFresh],
	["no-node-installed", "no-node-installed", judgeNoNodeInstalled],
];

/** Rows this run may skip, with the reason. Any other skip is a failure. */
export const DECLARED_SKIPS = {};

/**
 * The verdict: one result per row, plus a leftover row per session. A row whose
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
		const left = judgeNoLeftovers(evidence);
		if (left.status === "fail")
			results.push({ id: `leftovers:${name}`, ...left });
	}
	const bad = results.filter(
		(r) => r.status === "fail" || (r.status === "skip" && !r.declared),
	);
	return { results, code: bad.length ? 1 : 0 };
}
