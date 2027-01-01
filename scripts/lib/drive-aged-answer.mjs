// #6863: a stored answer outlives the cross-file read. Each edit's cascade calls
// `getAllDiagnostics()`, which used to drop every answer older than its limit.
// The client kept the record that it had sent the text, so the next ask about
// that unchanged file sent nothing, waited its whole budget and lost the finding.
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Older than `CASCADE_DIAGNOSTICS_TTL_MS`. */
const AGED_MS = 300_000;
/** How much slower the aged ask may be: far below the 3.5 s helper wait. */
export const AGED_ASK_LIMIT_MS = 1_000;
/** Asks that may pass before the server has read its project and answers. */
const FIRST_ASKS = 10;

/** The fixtures of this layer: each helper, and a server that only pushes. */
const AGED_ANSWER_LANGS = ["opengrep", "ast-grep", "typos", "yaml"];

export const agedAnswerPopulation = (fixtures) =>
	fixtures.filter((fx) => AGED_ANSWER_LANGS.includes(fx.lang));

/**
 * Ask until `serverId` reports, run the cascade's read at a later clock, and ask
 * again. `ask` resolves to the findings of one real check of the file.
 */
export async function driveAgedAnswer({ ask, service, serverId, wanted }) {
	const fail = (detail) => ({ state: "fail", detail });
	const own = async () =>
		(await ask())
			.filter((d) => d.serverId === serverId)
			.map((d) => d.message)
			.sort();
	const timed = async () => {
		const startedAt = performance.now();
		const found = await own();
		return { found, ms: Math.round(performance.now() - startedAt) };
	};
	let first = [];
	for (let n = 0; n < FIRST_ASKS && first.length === 0; n++)
		first = await own();
	if (!first.some((message) => message.includes(wanted)))
		return fail(
			`${serverId} did not report "${wanted}" at first: ${JSON.stringify(first)}`,
		);
	// The same ask with nothing aged: what it costs on this file, since another
	// server's silence is confirmed on every ask (marksman beside typos).
	const usual = await timed();

	// `getAllDiagnostics` reads the clock before its first await, so only its own
	// limit sees the later time. Timers and idle eviction stay on the real clock.
	const now = Date.now;
	let read;
	try {
		Date.now = () => now() + AGED_MS;
		read = service.getAllDiagnostics();
	} finally {
		Date.now = now;
	}
	const returned = (await read).size;
	if (returned > 0)
		return fail(`the cross-file read returned ${returned} aged answers`);

	const again = await timed();
	if (JSON.stringify(again.found) !== JSON.stringify(first))
		return fail(
			`lost after ${again.ms} ms: ${JSON.stringify(first)} became ${JSON.stringify(again.found)}`,
		);
	const times = `in ${again.ms} ms, ${usual.ms} ms before it aged`;
	if (again.ms > usual.ms + AGED_ASK_LIMIT_MS)
		return fail(`kept, but asked again ${times}`);
	return {
		state: "pass",
		detail: `kept, asked again ${times}`,
		diags: first.length,
	};
}

/**
 * The layer. `harness` holds the row helpers of `scripts/smoke-tools.mjs`.
 * Returns the number of failed rows.
 */
export async function runLspAgedAnswer({ langs = [], install, harness }) {
	const { repoRoot, rows, population } = harness;
	const load = (...parts) =>
		import(pathToFileURL(path.join(repoRoot, "dist", ...parts)).href);
	const { initLSPConfig } = await load("clients", "lsp", "config.js");
	const { getLSPService } = await load("clients", "lsp", "index.js");
	const { ensureTool } = await load("clients", "installer", "index.js");
	const { checkFile } = await load("tools", "lsp-diagnostics.js");
	await harness.adoptFixtureProjectTrust({ repoRoot });
	const selected = population.filter(
		(fx) => langs.length === 0 || langs.includes(fx.lang),
	);
	const service = getLSPService();
	const workspaces = harness.heldWorkspaces();
	for (const fx of harness.tracked(selected)) {
		const push = (state, detail, diags = 0) =>
			rows.push({ lang: fx.lang, runner: fx.serverHint, state, detail, diags });
		try {
			let missing;
			for (const tool of fx.tools)
				if (!(await ensureTool(tool, { allowInstall: Boolean(install) })))
					missing = tool;
			if (missing) {
				push(install ? "fail" : "skip", `${missing} is not installed`);
				continue;
			}
			const made = await harness.bootstrapFixtureWorkspace(fx, {
				initLSPConfig,
				repoRoot,
				tmpPrefix: "pi-lens-smoke-aged-",
			});
			workspaces.hold(made.cleanup);
			const check = {
				cwd: made.workspace,
				severity: "all",
				source: "lsp_diagnostics",
				sessionId: "smoke-aged-answer",
				serverScope: "all",
			};
			const result = await driveAgedAnswer({
				service,
				serverId: fx.finding.server,
				wanted: fx.finding.message,
				ask: async () =>
					(await checkFile(made.absFile, service, check)).verdict.diagnostics,
			});
			push(result.state, result.detail, result.diags);
		} catch (err) {
			push("fail", `driver error: ${err?.message ?? err}`);
		}
	}
	await workspaces.release(service);
	return harness.report(
		rows,
		"LSP aged answer (asked again after the cross-file read)",
		{
			failOnSkipOnly: true,
			expected: harness.asked(langs, selected, population),
		},
	);
}
