#!/usr/bin/env node
/**
 * The nightly LSP conformance matrix (#6247): one row per spec rule
 * (`clients/lsp/spec-contract.ts`) per installed server, written as
 * `lsp-conformance-matrix.json` plus one wire log per server.
 *
 * The question is what the SERVER does, not how pi-lens reacts, so the
 * client's document logic stays out of the path. The server is spawned
 * exactly as pi-lens spawns it (the real service, launch, trust adoption and
 * root, on the real-server tool-smoke fixtures), and then this script
 * drives the document sequence over the client's own connection with raw
 * notifications, never `touchFile`:
 *
 *   didOpen v1, then one full-text didChange per later text of
 *   `probeSequence` (scripts/lib/lsp-conformance.mjs), waiting after each;
 *   drain; didClose; then, for a server that advertises a command in
 *   `EDIT_COMMAND_PROBES`, that command on its own document through the
 *   client's executeCommand (#6247 slice 3, the edit family).
 *
 * With clean text the texts are seed, clean, clean + a comment, seed + a
 * comment. v3 changes clean text to clean text, the case the #6175
 * warm-clean known-reds name for terraform, cue, gleam and dart, and v4's
 * answer shows the server was still publishing, so a silence on v3 reads
 * `no`.
 *
 * The client's wire tap (`setLspWireTap`) records every message both ways,
 * the `initialize` reply included. `scripts/lib/lsp-conformance.mjs` turns
 * the records into wire rows and owns every classifier, cell and
 * declared-versus-observed verdict; this file is the driver. Rules the
 * client decides (`decidedBy: "client"`) go in one client row, and the
 * matrix ends with the per-flag evidence (`flagEvidence`). A rule whose
 * probe has not landed reads `pending`, so the pending count is the visible
 * coverage debt.
 *
 * #6279: the sends follow `sendPlan`: after the drain the last text goes
 * once more, unchanged, as `resendVersion`, with one more wait, and
 * RESEND_IDENTICAL_ANSWERED asks whether that version-only change is
 * answered. #6279 slice 2 adds a bare didSave, a burst of two changes in one
 * tick (with a documentSymbol request after the second, where the server
 * provides one), and, on an incremental server, a ranged change with a
 * didSave in the same tick; each is followed by one more wait. A didSave
 * carries the text when the server declared `includeText`.
 *
 * #6279 slice 3 adds, after the last wait: a documentSymbol request
 * cancelled as it goes (CANCEL_REQUEST) and, on a pull server, two pulls of
 * the document (the pull family); then the didClose. On a server that
 * registered a watcher or carries a watch flag, a second document gets a
 * Created event while unopened, its open, a settle, a Changed event and one
 * more wait (WATCHED_FILES_NOTICE). A third document is opened, changed and
 * closed through the client's own document logic, and the client shuts the
 * server down gracefully, so the client row judges the client's sends.
 *
 *   node scripts/probe-lsp-conformance.mjs [lang ...] --out-dir <dir>
 *       [--budget-seconds <n>] [--wait-ms <n>] [--drain-ms <n>]
 *       [--per-server-seconds <n>] [--previous <matrix file or dir>]
 *
 * The matrix is rewritten after every server (`complete: false` until the
 * last), so a run killed by its step bound still leaves every row it
 * measured. `--previous` is the last run's matrix: each cell then says whether
 * it reproduced and on how many days in a row (`carryNights`).
 *
 * Requires `npm run build:dist`. Report-only: it installs nothing and
 * measures the servers earlier steps installed. It exits 1 when it measured
 * no server at all (#4514) OR when the step budget cut the run short (#6279
 * slice 4: a partial matrix is written and never passes as green).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CancellationToken } from "vscode-jsonrpc";
import {
	artifactRows,
	carryNights,
	clientRuleCells,
	clientRuleRows,
	conformanceExitCode,
	createBoundedPullSender,
	createPullProbe,
	DECLARED,
	driveFileOperationProbes,
	editCommandProbe,
	evaluation,
	fileOperationProbePlan,
	flagEvidence,
	lastSentText,
	MATRIX_SCHEMA,
	probePosition,
	probeRequestWindowMs,
	probeSequenceForFixture,
	resultShapeProbePlan,
	renderSummary,
	runGracefulShutdown,
	saveKind,
	serverFlags,
	setConformanceIdleEvictEnv,
	serverRuleRows,
	settleWithin,
	splitRules,
	startFixtureWithPreload,
	syncKind,
	tallyCells,
	trackConnectionRequests,
	visitFixtures,
	watchedControlWindowMs,
	writeWatchedControlIfNeeded,
	wireRow,
} from "./lib/lsp-conformance.mjs";
import {
	adoptFixtureProjectTrust,
	bootstrapFixtureWorkspace,
	fixtureTrustRefusal,
	withScratchHome,
} from "./lib/lsp-fixture-workspace.mjs";
import { commentFor } from "./lib/probe-fixture.mjs";
import { readLaunchedVersion } from "./lib/server-provenance.mjs";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const argv = process.argv.slice(2);
const flagNames = new Set([
	"--out-dir",
	"--budget-seconds",
	"--wait-ms",
	"--drain-ms",
	"--per-server-seconds",
	"--previous",
]);
const flagValue = (name, fallback) => {
	const i = argv.indexOf(name);
	if (i < 0) return fallback;
	const value = argv[i + 1];
	return value === undefined || value.startsWith("--") ? fallback : value;
};
const langs = argv.filter(
	(a, i) => !a.startsWith("--") && !flagNames.has(argv[i - 1]),
);
const outDirFlag = flagValue("--out-dir", undefined);
if (!outDirFlag) {
	console.error("probe-lsp-conformance: --out-dir <dir> is required");
	process.exit(2);
}
const outDir = path.resolve(outDirFlag);
// The budget: 3000 s for the step (#6279 slice 4: tool-smoke.yml states the
// arithmetic), 90 s per server, and a 6 s window per send (the
// save-verdict probe's window).
const budgetMs = Number(flagValue("--budget-seconds", "3000")) * 1000;
const waitMs = Math.max(500, Number(flagValue("--wait-ms", "6000")));
// After the last send the capture stays open this long before didClose, so
// an answer still in flight lands in the last window instead of past its
// edge (a server answering 7 s after each send read `lagging` on 6 s
// windows alone).
const drainMs = Math.max(0, Number(flagValue("--drain-ms", "8000")));
// #6279 slice 2: the sequence is eight waits and the drain (56 s on 6 s
// windows), plus the spawn and the edit command's 14 s, so 60 s cut it.
const perServerMs = Number(flagValue("--per-server-seconds", "90")) * 1000;
// The fixture workspace sits under TMPDIR, which the client registry treats as
// an ephemeral checkout with a 60 s idle eviction window; one server's probe
// sequence runs past that, so keep the window past the per-server bound.
setConformanceIdleEvictEnv(perServerMs);
const CLIENT_WAIT_MS = 30000;
// #6247 slice 3: the edit command's bound, and the settle on each side of
// it (typescript-language-server 5.3.0 answers organizeImports within 2 s of
// the open on the maintainer host).
const EDIT_COMMAND_MS = 10000;
const EDIT_SETTLE_MS = 2000;
const SHUTDOWN_WAIT_MS = 5000;
// #6279 slice 3: the bound on each pull and on each of the client's own
// sends, and the settle between the watched document's open and the Changed
// event for it (a first answer lands within 1 s on every server the
// slice-2 nights measured).
const PULL_MS = 3000;
const CLIENT_STEP_MS = 5000;
const WATCH_SETTLE_MS = 2000;
/** #6279 slice 3: the flags whose subject is the watched-files step. */
const WATCH_FLAGS = ["skipUnopenedCreatedWatch", "echoesOwnNotice"];

/**
 * Last night's matrix from `--previous <file or directory>` (the newest
 * `lsp-conformance-matrix.json` under a directory). Anything else is
 * recorded and reads as absent: the comparison is bookkeeping, never a
 * reason to skip the measurement.
 */
function readPrevious(target) {
	if (!target) return { status: "not-given" };
	const found = [];
	const walk = (p) => {
		let stat;
		try {
			stat = fs.statSync(p);
		} catch {
			return;
		}
		if (stat.isDirectory()) {
			for (const name of fs.readdirSync(p)) walk(path.join(p, name));
		} else if (path.basename(p) === "lsp-conformance-matrix.json") {
			found.push({ p, mtime: stat.mtimeMs });
		}
	};
	walk(path.resolve(target));
	const newest = found.sort((a, b) => b.mtime - a.mtime)[0];
	if (!newest) return { status: "not-found" };
	try {
		return {
			status: "read",
			matrix: JSON.parse(fs.readFileSync(newest.p, "utf8")),
		};
	} catch {
		return { status: "unreadable" };
	}
}
const previous = readPrevious(flagValue("--previous", undefined));
// One run is one capture day: every checkpoint takes the run's start time, so
// a run that crosses UTC midnight does not count a retained row twice.
const date = new Date().toISOString();

// Pin PI_LENS_HOME/PILENS_DATA_DIR before the first dist/ import (#2670).
withScratchHome();
const imp = (rel) => import(pathToFileURL(path.join(repoRoot, rel)).href);

const { realServerFixtures, runFixtureSetup } = await imp(
	"scripts/smoke-tools.mjs",
);
const { getLSPService, resetLSPService } = await imp(
	"dist/clients/lsp/index.js",
);
const { getServersForFileWithConfig, initLSPConfig } = await imp(
	"dist/clients/lsp/config.js",
);
const { isAuxiliary } = await imp("dist/clients/lsp/server-traits.js");
const { setLspWireTap } = await imp("dist/clients/lsp/client.js");
const { wireSummaryFor } = await imp("dist/clients/lsp/wire-observability.js");
const installer = await imp("dist/clients/installer/index.js");
const { getLanguageId } = await imp("dist/clients/lsp/language.js");
const { SPEC_RULES, deviationFor, noDiagnosticsDeclarationFor } = await imp(
	"dist/clients/lsp/spec-contract.js",
);
const { SERVER_DIAGNOSTIC_STRATEGIES } = await imp(
	"dist/clients/lsp/wait-policy/strategies.js",
);
await adoptFixtureProjectTrust({ repoRoot });

/**
 * Local-only terminal view of a server error message (#6424): the retained
 * artifacts carry no text, so a developer running the probe in a terminal may
 * see it there. Gated on a real TTY and never on CI/captured stdout/stderr.
 */
function printLocalServerError(record) {
	if (!process.stdout.isTTY || process.env.CI || process.env.GITHUB_ACTIONS)
		return;
	const message = record?.message?.error?.message;
	if (typeof message === "string")
		process.stdout.write(`[lsp-conformance] server error: ${message}\n`);
}

/** Every tapped record since the last server, with the client it came from. */
let tapped = [];
setLspWireTap((client, record) => {
	printLocalServerError(record);
	tapped.push({ client, record });
});

// #6279: a rule the client decides reads the same on every server, so it is
// reported once, in the client row.
const { server: rules, client: clientRules } = splitRules(SPEC_RULES);
const lsp = getLSPService();

/** Thrown inside a probe once its server's bound has passed. */
class ProbeAborted extends Error {}

/**
 * One server's bound. `checkpoint` throws once the bound has passed, so a
 * probe that resumes after its server was given up stops before it touches
 * the capture or the matrix; `sleep` wakes early when the bound passes.
 */
function serverBound() {
	const bound = { aborted: false, wake: new Set() };
	bound.checkpoint = () => {
		if (bound.aborted) throw new ProbeAborted("per-server bound passed");
	};
	bound.sleep = (ms) =>
		new Promise((resolve) => {
			const timer = setTimeout(done, ms);
			function done() {
				clearTimeout(timer);
				bound.wake.delete(done);
				resolve();
			}
			bound.wake.add(done);
		}).then(bound.checkpoint);
	bound.abort = () => {
		bound.aborted = true;
		for (const wake of bound.wake) wake();
	};
	return bound;
}

/** The server the matrix measures for a fixture: its auxiliary, else its primary. */
function probeServerId(fx, servers) {
	const auxId = fx.auxiliaryServerIds?.[0];
	if (auxId) return auxId;
	return servers.find((server) => !isAuxiliary(server))?.id;
}

fs.mkdirSync(outDir, { recursive: true });
const selected = langs.length
	? realServerFixtures().filter((f) => langs.includes(f.lang))
	: [...realServerFixtures()];
const fixtures = selected;
const servers = {};

/**
 * Write the matrix as it stands, with the loop's `progress` (`visitFixtures`).
 * Called after every fixture and at the end, so a run cut by its step bound
 * keeps every row it measured and says how many fixtures it visited.
 */
function writeMatrix(finished, progress) {
	// #6279 F4: a night the budget cut is never complete.
	const { complete, evaluated } = evaluation({ servers, ...progress });
	const matrix = {
		schema: MATRIX_SCHEMA,
		complete: finished && complete,
		date,
		os: process.platform,
		piLensSha: process.env.GITHUB_SHA ?? "unknown",
		runner: process.env.CI ? "ci" : "dev",
		waitMs,
		drainMs,
		rules: Object.fromEntries(
			SPEC_RULES.map((rule) => [
				rule.id,
				{
					section: rule.section,
					since: rule.since,
					kind: rule.kind,
					probe: rule.probe,
					// #6279 slice 2: what the probe reads off the wire.
					...(DECLARED[rule.id]?.measures
						? { measures: DECLARED[rule.id].measures }
						: {}),
					...(rule.decidedBy ? { decidedBy: rule.decidedBy } : {}),
				},
			]),
		),
		evaluated,
		previous: {
			status: previous.status,
			...(previous.matrix?.date ? { date: previous.matrix.date } : {}),
			compared: carryNights(servers, previous.matrix, date),
		},
		servers,
		// #6279 slice 3: judged on every measured server's trace.
		client: { rows: clientRuleRows(clientRules, servers) },
	};
	matrix.cells = tallyCells(servers);
	matrix.flags = flagEvidence(servers, matrix.rules, progress.notReached);
	fs.writeFileSync(
		path.join(outDir, "lsp-conformance-matrix.json"),
		`${JSON.stringify(matrix, null, 2)}\n`,
	);
	return matrix;
}

/** One fixture: probe its server within the per-server bound, record the row. */
async function visit(fx) {
	const entry = { fixture: fx.lang };
	const bound = serverBound();
	const running = probeFixture(fx, entry, bound).catch((e) => {
		if (e instanceof ProbeAborted) return;
		entry.detail = "probe rejected";
		// Thrown with the server spawned (a server that died mid-sequence
		// throws "Connection is disposed."): it started, so not unavailable.
		if (entry.client !== undefined) entry.crashed = true;
	});
	if ((await settleWithin(running, perServerMs)) === "timeout") {
		// The bound passed: wake the probe so it stops at its next checkpoint,
		// stop its server, and give the server up. Late records from it carry
		// its own server id and root, so they never enter the next capture.
		bound.abort();
		entry.timedOut = true;
		entry.detail = `per-server timeout after ${perServerMs}ms`;
		const stopping = entry.client?.shutdown({ fast: true });
		if (stopping) await settleWithin(stopping, SHUTDOWN_WAIT_MS);
		await settleWithin(running, SHUTDOWN_WAIT_MS);
	}
	tapped = [];
	if (!entry.serverId || servers[entry.serverId]?.status === "measured") return;
	const flags = serverFlags(
		entry.info,
		SERVER_DIAGNOSTIC_STRATEGIES[entry.serverId],
	);
	const interrupted = entry.timedOut
		? "timeout"
		: entry.crashed
			? "crash"
			: undefined;
	servers[entry.serverId] = {
		status: interrupted ?? entry.status ?? "unavailable",
		fixture: fx.lang,
		flags,
		// #6279 slice 2: a subject read judges a measured window against the
		// carrier's own value.
		flagValues: Object.fromEntries(
			flags.map((flag) => [
				flag,
				entry.info?.[flag] ??
					SERVER_DIAGNOSTIC_STRATEGIES[entry.serverId]?.[flag],
			]),
		),
		...(entry.serverInfo ? { serverInfo: entry.serverInfo } : {}),
		...(entry.serverVersion ? { serverVersion: entry.serverVersion } : {}),
		...(entry.detail ? { detail: entry.detail } : {}),
		...(entry.shutdown ? { shutdown: entry.shutdown } : {}),
		rows:
			entry.rows ||
			serverRuleRows(rules, {
				interrupted: entry.client !== undefined ? interrupted : undefined,
				exitedAt: entry.exitedAt,
				noDiagnostics: noDiagnosticsDeclarationFor(entry.info),
				deviationFor: (id) => deviationFor(entry.info, id),
			}),
		...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
		...(!interrupted && entry.clientCells
			? { clientCells: entry.clientCells }
			: {}),
		...(entry.editProbe ? { editProbe: entry.editProbe } : {}),
		...(entry.wire ? { wire: entry.wire } : {}),
		wireCounts: entry.wireCounts,
		...(entry.wireOmitted ? { wireOmitted: entry.wireOmitted } : {}),
	};
	console.error(
		`[${fx.lang}] server=${entry.serverId} status=${servers[entry.serverId].status}${entry.detail ? ` — ${entry.detail}` : ""}`,
	);
}

const progress = await visitFixtures(fixtures, {
	budgetMs,
	visit,
	checkpoint: (soFar) => writeMatrix(false, soFar),
});

/**
 * Open the probe's document, run its command, and close it. The wire tap
 * holds the applyEdit request and the client's answer, which the edit
 * classifiers read; the command's own outcome is returned, so a command that
 * timed out or was rejected reads inconclusive rather than "sent no edit"
 * (#6276 r1 C5). The settle after the command covers a server that answers
 * the command before its edit arrives (ruff 0.17.3 does).
 */
async function runEditCommandProbe(client, probe, workspace, bound) {
	const filePath = path.join(workspace, probe.file);
	fs.writeFileSync(filePath, probe.text);
	const uri = pathToFileURL(filePath).href;
	await client.connection.sendNotification("textDocument/didOpen", {
		textDocument: {
			uri,
			languageId: probe.languageId,
			version: 1,
			text: probe.text,
		},
	});
	await bound.sleep(EDIT_SETTLE_MS);
	let outcome = "executed";
	const running = client
		.executeCommand(probe.command, probe.args(filePath))
		.then(
			(result) => {
				if (result?.executed !== true) outcome = "not executed";
			},
			() => {
				outcome = "rejected";
			},
		);
	if ((await settleWithin(running, EDIT_COMMAND_MS)) === "timeout")
		outcome = "timeout";
	await bound.sleep(EDIT_SETTLE_MS);
	await client.connection.sendNotification("textDocument/didClose", {
		textDocument: { uri },
	});
	bound.checkpoint();
	return { command: probe.command, outcome };
}

async function probeFixture(fx, entry, bound) {
	const { workspace, absFile, cleanup } = await bootstrapFixtureWorkspace(fx, {
		initLSPConfig,
		repoRoot,
		tmpPrefix: "lsp-conformance-",
	});
	let client;
	let sequence;
	let lastDriverSend = "initialize";
	try {
		bound.checkpoint();
		const candidates = getServersForFileWithConfig(absFile);
		entry.serverId = probeServerId(fx, candidates);
		if (!entry.serverId) {
			entry.detail = "no LSP server registered for this file";
			return;
		}
		if (servers[entry.serverId]?.status === "measured") return;
		entry.info = candidates.find((s) => s.id === entry.serverId);
		if (fx.setup) {
			// Synchronous: the bound cannot cut it, only stop what follows.
			const setup = runFixtureSetup(fx.setup, workspace, false);
			if (!setup.ok) {
				entry.detail = "setup failed";
				return;
			}
		}
		const seedText = fs.readFileSync(absFile, "utf8");
		const dir = path.dirname(absFile);
		const base = path.basename(absFile);
		const controlFile = path.join(dir, `watched-control-${base}`);
		const editText = `\n${commentFor(fx.file)} conformance probe edit\n`;
		const probePlan = probeSequenceForFixture(fx, {
			seed: seedText,
			edit: editText,
			controlFile,
		});
		bound.checkpoint();
		const spawned = await startFixtureWithPreload(probePlan, {
			writeFile: (file, text) => fs.writeFileSync(file, text),
			start: async () =>
				fx.auxiliaryServerIds?.length
					? (
							await lsp.getAuxiliaryClientsForFile(
								absFile,
								new Set([entry.serverId]),
								undefined,
								CLIENT_WAIT_MS,
							)
						).find((s) => s.info.id === entry.serverId)
					: await lsp.getClientForFile(absFile, CLIENT_WAIT_MS),
		});
		client = spawned?.client;
		entry.client = client;
		bound.checkpoint();
		if (!spawned || spawned.info.id !== entry.serverId) {
			entry.status = "unavailable";
			entry.detail =
				(await fixtureTrustRefusal(repoRoot)) ??
				`server did not start${spawned ? ` (got ${spawned.info.id})` : ""}`;
			return;
		}
		const uri = pathToFileURL(absFile).href;
		const languageId = getLanguageId(absFile) ?? fx.lang;
		const { connection } = client;
		const rawNotify = connection.sendNotification.bind(connection);
		const trackSend = (method, run) => {
			lastDriverSend = method;
			try {
				return run();
			} catch (e) {
				entry.exitedAt ??= method;
				throw e;
			}
		};
		connection.sendNotification = (method, params) =>
			trackSend(method, () => rawNotify(method, params));
		trackConnectionRequests(connection, trackSend);
		const pause = { wait: waitMs, drain: drainMs };
		// #6279 slice 2: what the server declared decides the save's text, the
		// ranged step and the symbols request. zizmor registers its didSave
		// dynamically, with includeText, after `initialized`, so a save reads
		// the registrations seen by the time it is sent.
		const ownMessage = (match) =>
			tapped.find(
				({ client: c, record: r }) =>
					c.serverId === entry.serverId &&
					c.root === client.root &&
					match(r.message),
			)?.record.message;
		const declared = ownMessage((m) => m?.result?.capabilities)?.result
			.capabilities;
		const registeredSaveText = () =>
			ownMessage(
				(m) =>
					m?.method === "client/registerCapability" &&
					m.params?.registrations?.some(
						(r) =>
							r?.method === "textDocument/didSave" &&
							r.registerOptions?.includeText === true,
					),
			) !== undefined;
		const workspaceUri = pathToFileURL(workspace).href.replace(/\/$/, "");
		const pullMessages = () =>
			tapped
				.filter(
					({ client: c }) =>
						c.serverId === entry.serverId && c.root === client.root,
				)
				.map(({ record }) => record);
		const pullProbe = createPullProbe({
			capabilities: declared,
			rows: () =>
				pullMessages().map((record) =>
					wireRow(record, { t0: 0, workspaceUri, serverId: entry.serverId }),
				),
			messages: pullMessages,
			sendPull: createBoundedPullSender({
				connection,
				checkpoint: bound.checkpoint,
				ms: PULL_MS,
			}),
		});
		const incremental = syncKind(declared) === "incremental";
		sequence = probeSequenceForFixture(fx, {
			seed: seedText,
			edit: editText,
			controlFile,
			incremental,
		});
		const { watchedControl } = sequence;
		const save = (text) =>
			connection.sendNotification("textDocument/didSave", {
				textDocument: { uri },
				...(saveKind(declared) === "save+text" || registeredSaveText()
					? { text }
					: {}),
			});
		const plan = sequence.sends;
		for (const step of plan) {
			const { method, version, text, range, after } = step;
			const pullAfterStep = step.pullsAfter !== false;
			if (step.incremental && !incremental) continue;
			if (method === "textDocument/didSave") await save(text);
			else
				await connection.sendNotification(
					method,
					method === "textDocument/didOpen"
						? { textDocument: { uri, languageId, version, text } }
						: {
								textDocument: { uri, version },
								contentChanges: [range ? { range, text } : { text }],
							},
				);
			if (step.saveAfter) await save(text);
			if (step.symbols && declared?.documentSymbolProvider)
				// The reply is read off the wire; its value and any error are not.
				connection
					.sendRequest("textDocument/documentSymbol", { textDocument: { uri } })
					.catch(() => {});
			if (
				pullAfterStep &&
				(method === "textDocument/didOpen" ||
					method === "textDocument/didSave" ||
					method === "textDocument/didChange")
			)
				await pullProbe.pullDocument(uri);
			for (const pauseName of after) await bound.sleep(pause[pauseName]);
			if (method === "textDocument/didSave") await pullProbe.pullDocument(uri);
			if (pullAfterStep) await pullProbe.repullOnRefresh(uri);
		}
		// #6279 slice 3, CANCEL_REQUEST: a documentSymbol request cancelled as
		// it goes; its response, if any, is read off the wire up to shutdown.
		if (declared?.documentSymbolProvider)
			connection
				.sendRequest(
					"textDocument/documentSymbol",
					{ textDocument: { uri } },
					CancellationToken.Cancelled,
				)
				.catch(() => {});
		// The pull family: two pulls of the document on a pull server, the
		// second with the first report's resultId when it carried one.
		const pulls = pullProbe.isPull();
		if (pulls) {
			let first;
			await settleWithin(
				connection
					.sendRequest("textDocument/diagnostic", { textDocument: { uri } })
					.then((report) => {
						first = report;
					})
					.catch(() => {}),
				PULL_MS,
			);
			const previousResultId =
				typeof first?.resultId === "string" ? first.resultId : undefined;
			await settleWithin(
				connection
					.sendRequest("textDocument/diagnostic", {
						textDocument: { uri },
						...(previousResultId === undefined ? {} : { previousResultId }),
					})
					.catch(() => {}),
				PULL_MS,
			);
			bound.checkpoint();
		}
		// #6279 slice 5: batched result-shape, rename, code-action and
		// file-operation probes on the open document. The wait is derived from
		// the server's own measured request-response span, never a fixed cap.
		const provider = (v) => v !== undefined && v !== null && v !== false;
		const cap = declared ?? {};
		const requested = [...tapped].filter(
			({ client: c }) =>
				c.serverId === entry.serverId && c.root === client.root,
		);
		const sentAt = new Map();
		let maxSpan = 0;
		for (const { record: r } of requested) {
			const type = String(r?.type ?? "");
			const id = r?.message?.id;
			if (type.startsWith("send-") && id !== undefined && id !== null)
				sentAt.set(id, r.timestamp);
			if (type.includes("response") && sentAt.has(id)) {
				const span = r.timestamp - sentAt.get(id);
				if (Number.isFinite(span) && span > maxSpan) maxSpan = span;
			}
		}
		const probeWindowMs = probeRequestWindowMs(maxSpan);
		const batch = [];
		const settle = (p, ms = probeWindowMs) =>
			batch.push(
				settleWithin(
					Promise.resolve(p).catch(() => {}),
					ms,
				),
			);
		let documentSymbols;
		if (provider(cap.documentSymbolProvider)) {
			await settleWithin(
				connection
					.sendRequest("textDocument/documentSymbol", { textDocument: { uri } })
					.then((result) => {
						documentSymbols = result;
					})
					.catch(() => {}),
				probeWindowMs,
			);
		}
		const probe = probePosition(
			lastSentText(plan, incremental),
			documentSymbols,
		);
		const pos = { line: probe.line, character: probe.character };
		const positionResolved = probe.resolved === true;
		const shapePlan = resultShapeProbePlan({
			capabilities: cap,
			uri,
			position: pos,
			workspaceSymbolQuery: path.basename(absFile, path.extname(absFile)),
			windowMs: probeWindowMs,
		});
		// #6247 slice S8: where the server supports prepareRename, ask whether
		// the position is renameable. A null result means no rename is sent;
		// a non-null result names the position to rename.
		let prepared;
		if (shapePlan.prepare) {
			const prep = connection
				.sendRequest(shapePlan.prepare.method, shapePlan.prepare.params)
				.then((result) => {
					prepared = result;
				})
				.catch(() => {});
			await settleWithin(prep, probeWindowMs);
		}
		const req = (method, params) => {
			const p = connection.sendRequest(method, params).catch(() => {});
			settle(p);
		};
		const locationProviders = [
			["textDocument/definition", "definitionProvider"],
			["textDocument/declaration", "declarationProvider"],
			["textDocument/typeDefinition", "typeDefinitionProvider"],
			["textDocument/implementation", "implementationProvider"],
		];
		for (const [method, key] of locationProviders)
			if (provider(cap[key]))
				req(method, { textDocument: { uri }, position: pos });
		if (provider(cap.referencesProvider))
			req("textDocument/references", {
				textDocument: { uri },
				position: pos,
				context: { includeDeclaration: true },
			});
		if (provider(cap.hoverProvider))
			req("textDocument/hover", { textDocument: { uri }, position: pos });
		if (provider(cap.signatureHelpProvider))
			req("textDocument/signatureHelp", {
				textDocument: { uri },
				position: pos,
			});
		if (shapePlan.workspaceSymbol)
			settle(
				connection
					.sendRequest(
						shapePlan.workspaceSymbol.method,
						shapePlan.workspaceSymbol.params,
					)
					.catch(() => {}),
				shapePlan.workspaceSymbol.waitMs,
			);
		const renameSend = shapePlan.rename(prepared);
		if (renameSend) req(renameSend.method, renameSend.params);
		if (provider(cap.codeActionProvider))
			settle(client.codeAction(absFile, 0, 0, 0, 1).catch(() => undefined));
		if (provider(cap.callHierarchyProvider)) {
			const hierarchy = (async () => {
				const prepared = await connection
					.sendRequest("textDocument/prepareCallHierarchy", {
						textDocument: { uri },
						position: pos,
					})
					.catch(() => undefined);
				const items = Array.isArray(prepared)
					? prepared
					: prepared
						? [prepared]
						: [];
				if (items.length === 0) return;
				await Promise.all([
					connection
						.sendRequest("callHierarchy/incomingCalls", { item: items[0] })
						.catch(() => {}),
					connection
						.sendRequest("callHierarchy/outgoingCalls", { item: items[0] })
						.catch(() => {}),
				]);
			})();
			settle(hierarchy, probeRequestWindowMs(maxSpan) * 2);
		}
		const fileOps = cap.workspace?.fileOperations;
		const fileOpPlan = fileOps
			? fileOperationProbePlan(cap, entry.info)
			: {
					sends: { willRename: false, didRename: false, didCreate: false },
					notDriven: {},
				};
		let fileOpOld;
		let fileOpNew;
		let fileOpCreate;
		if (Object.values(fileOpPlan.sends).some(Boolean)) {
			const probeDir = path.dirname(absFile);
			const probeBase = path.basename(absFile);
			if (fileOpPlan.sends.willRename || fileOpPlan.sends.didRename) {
				fileOpOld = path.join(probeDir, `fileop-old-${probeBase}`);
				fileOpNew = path.join(probeDir, `fileop-new-${probeBase}`);
				fs.writeFileSync(fileOpOld, sequence.texts[0]);
				fs.writeFileSync(fileOpNew, sequence.texts[0]);
			}
			if (fileOpPlan.sends.didCreate) {
				fileOpCreate = path.join(probeDir, `fileop-create-${probeBase}`);
				fs.writeFileSync(fileOpCreate, sequence.texts[0]);
			}
			await driveFileOperationProbes(
				fileOpPlan,
				{
					oldPath: fileOpOld,
					newPath: fileOpNew,
					createUri: fileOpCreate
						? pathToFileURL(fileOpCreate).href
						: undefined,
				},
				{
					willRename: (oldP, newP) =>
						settle(client.willRenameFiles(oldP, newP)),
					didRename: (oldP, newP) => settle(client.didRenameFiles(oldP, newP)),
					didCreate: (createUri) =>
						settle(
							connection.sendNotification("workspace/didCreateFiles", {
								files: [{ uri: createUri }],
							}),
						),
				},
			);
		}
		await Promise.all(batch);
		await pullProbe.repullOnRefresh(uri);
		for (const file of [fileOpOld, fileOpNew, fileOpCreate])
			if (file) fs.rmSync(file, { force: true });
		bound.checkpoint();
		await connection.sendNotification("textDocument/didClose", {
			textDocument: { uri },
		});
		bound.checkpoint();
		// #6279 slice 3, WATCHED_FILES_NOTICE: a server that registered a
		// watcher, or that carries a flag naming the rule, gets a Created
		// event for a new unopened document, its open, and after a settle a
		// Changed event for its unchanged bytes.
		const watcher =
			ownMessage(
				(m) =>
					m?.method === "client/registerCapability" &&
					m.params?.registrations?.some(
						(r) => r?.method === "workspace/didChangeWatchedFiles",
					),
			) !== undefined;
		const carried = serverFlags(
			entry.info,
			SERVER_DIAGNOSTIC_STRATEGIES[entry.serverId],
		).some((flag) => WATCH_FLAGS.includes(flag));
		if (watcher || carried) {
			const watchedFile = path.join(dir, `watched-probe-${base}`);
			const watchedUri = pathToFileURL(watchedFile).href;
			const seedText = sequence.texts[0];
			const event = (type) =>
				connection.sendNotification("workspace/didChangeWatchedFiles", {
					changes: [{ uri: watchedUri, type }],
				});
			fs.writeFileSync(watchedFile, seedText);
			await event(1);
			const watchedStartedAt = Date.now();
			await connection.sendNotification("textDocument/didOpen", {
				textDocument: {
					uri: watchedUri,
					languageId,
					version: 1,
					text: seedText,
				},
			});
			await bound.sleep(WATCH_SETTLE_MS);
			await pullProbe.watchPull(watchedUri);
			await event(2);
			await bound.sleep(waitMs);
			await pullProbe.watchPull(watchedUri);
			await connection.sendNotification("textDocument/didClose", {
				textDocument: { uri: watchedUri },
			});
			const watchedSpanMs = Date.now() - watchedStartedAt;
			bound.checkpoint();
			// #6279 slice 4: fresh-document control (terraform, gleam). Open a
			// second fresh post-start document with no Created watched-files
			// notice to separate a server that ignores Created from one that
			// stays silent on any newly created document.
			const controlUri = pathToFileURL(watchedControl.file).href;
			writeWatchedControlIfNeeded(watchedControl, (file, text) =>
				fs.writeFileSync(file, text),
			);
			await connection.sendNotification("textDocument/didOpen", {
				textDocument: {
					uri: controlUri,
					languageId,
					version: 1,
					text: watchedControl.text,
				},
			});
			// #6279 R3-2: the control runs at least the watched document's real
			// open-to-close span (including the Changed event send), plus a
			// margin, so the classifier's same-span guard sees a full window.
			await pullProbe.controlPulls(controlUri, () =>
				bound.sleep(watchedControlWindowMs(watchedSpanMs)),
			);
			await connection.sendNotification("textDocument/didClose", {
				textDocument: { uri: controlUri },
			});
			bound.checkpoint();
		}
		// #6279 slice 3, the client row: one document opened, changed and
		// closed through the client's own document logic, so the client's
		// rules are judged on the client's sends, not the driver's.
		const clientFile = path.join(dir, `client-probe-${base}`);
		const clientTexts = [sequence.texts[0], sequence.texts.at(-1)];
		for (const text of clientTexts) {
			fs.writeFileSync(clientFile, text);
			await settleWithin(
				Promise.resolve(client.notify.open(clientFile, text, languageId)),
				CLIENT_STEP_MS,
			);
			bound.checkpoint();
		}
		await settleWithin(client.closeDocument(clientFile), CLIENT_STEP_MS);
		bound.checkpoint();
		// #6247 slice 3, the edit family: a server that advertises an edit
		// command the driver knows runs it through the client's real
		// executeCommand, so its workspace/applyEdit meets the real handler.
		// It runs on its own document after the probed one closed, so no
		// publish it causes lands in a send window above.
		const editCommand = editCommandProbe(client.getAdvertisedCommands());
		const editProbe = editCommand
			? await runEditCommandProbe(client, editCommand, workspace, bound)
			: undefined;
		if (editProbe) entry.editProbe = editProbe;
		// #6279 slice 3, SHUTDOWN_THEN_EXIT, and slice 4 CR-5: run graceful
		// shutdown, snapshot the wire before any fast teardown, and fall back
		// to fast teardown when graceful shutdown times out.
		let own = [];
		let shutdownOutcome;
		try {
			shutdownOutcome = await runGracefulShutdown(
				client,
				SHUTDOWN_WAIT_MS,
				() => {
					bound.checkpoint();
					own = tapped.filter(
						({ client: c }) =>
							c.serverId === entry.serverId && c.root === client.root,
					);
				},
			);
		} catch {
			shutdownOutcome = "rejected";
			entry.shutdown = "rejected";
		}
		entry.shutDown = true;
		if (shutdownOutcome !== "done") {
			// Fast teardown already ran inside runGracefulShutdown's finally.
			entry.shutdown ??= shutdownOutcome;
		}

		if (own.length === 0) {
			// The tap saw nothing: a cell built from no wire is no measurement,
			// so the server is not counted as measured.
			entry.status = "unavailable";
			entry.detail = "the wire tap captured no message";
			return;
		}
		const t0 = own[0]?.record?.timestamp ?? 0;
		const rows = own.map(({ record }) =>
			wireRow(record, { t0, workspaceUri, serverId: entry.serverId }),
		);
		const relUri = rows.find((r) => r.method === "textDocument/didOpen")?.uri;
		// The client spells its own document's URI (`documentUri`), so each
		// step's document is found by its name.
		const openedUri = (name) =>
			rows.find(
				(r) =>
					r.method === "textDocument/didOpen" &&
					r.uri?.endsWith(`/${encodeURIComponent(name)}`),
			)?.uri;
		const watchedUri = openedUri(`watched-probe-${base}`);
		const watchedControlUri = openedUri(`watched-control-${base}`);
		const clientUri = openedUri(`client-probe-${base}`);
		const input = {
			rows,
			uri: relUri,
			cleanVersion: sequence.cleanVersion,
			cleanAgainVersion: sequence.cleanAgainVersion,
			resendVersion: sequence.resendVersion,
			burst: sequence.burst,
			saveOrderVersion: sequence.saveOrderVersion,
			editProbe,
			watchedUri,
			watchedControlUri,
			clientUri,
			positionResolved,
			noDiagnostics: noDiagnosticsDeclarationFor(entry.info),
			deviationFor: (id) => deviationFor(entry.info, id),
		};
		entry.rows = serverRuleRows(rules, input);
		entry.clientCells = clientRuleCells(clientRules, input);
		const init = entry.rows.INITIALIZE_RAW;
		entry.serverInfo = init?.raw?.serverInfo ?? undefined;
		if (!entry.serverInfo?.version)
			entry.serverVersion = readLaunchedVersion(
				client.getLaunchCommand?.(),
				installer,
			);
		entry.capabilities = rows.find((r) => r.result)?.result?.capabilities;
		entry.wireCounts = wireSummaryFor(client.connection).methods;
		entry.wire = `${entry.serverId}.jsonl`;
		const kept = artifactRows(rows, relUri, [
			watchedUri,
			watchedControlUri,
			clientUri,
		]);
		if (kept.omitted > 0) entry.wireOmitted = kept.omitted;
		fs.writeFileSync(
			path.join(outDir, entry.wire),
			`${kept.rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
		);
		entry.status = "measured";
	} catch (e) {
		if (client && entry.exitedAt === undefined) entry.exitedAt = lastDriverSend;
		const own = tapped.filter(
			({ client: c }) =>
				c.serverId === entry.serverId && c.root === client?.root,
		);
		if (!bound.aborted && own.length > 0 && entry.serverId) {
			const workspaceUri = pathToFileURL(workspace).href.replace(/\/$/, "");
			const t0 = own[0]?.record?.timestamp ?? 0;
			const rows = own.map(({ record }) =>
				wireRow(record, { t0, workspaceUri, serverId: entry.serverId }),
			);
			const relUri = rows.find((r) => r.method === "textDocument/didOpen")?.uri;
			const base = path.basename(absFile);
			const openedUri = (name) =>
				rows.find(
					(r) =>
						r.method === "textDocument/didOpen" &&
						r.uri?.endsWith(`/${encodeURIComponent(name)}`),
				)?.uri;
			const watchedUri = openedUri(`watched-probe-${base}`);
			const watchedControlUri = openedUri(`watched-control-${base}`);
			const clientUri = openedUri(`client-probe-${base}`);
			entry.rows = serverRuleRows(rules, {
				rows,
				uri: relUri,
				cleanVersion: sequence?.cleanVersion,
				cleanAgainVersion: sequence?.cleanAgainVersion,
				resendVersion: sequence?.resendVersion,
				burst: sequence?.burst,
				saveOrderVersion: sequence?.saveOrderVersion,
				editProbe: entry.editProbe,
				watchedUri,
				watchedControlUri,
				clientUri,
				noDiagnostics: noDiagnosticsDeclarationFor(entry.info),
				deviationFor: (id) => deviationFor(entry.info, id),
				interrupted: "crash",
				exitedAt: entry.exitedAt,
			});
			const init = entry.rows.INITIALIZE_RAW;
			entry.serverInfo = init?.raw?.serverInfo ?? undefined;
			if (!entry.serverInfo?.version)
				entry.serverVersion = readLaunchedVersion(
					client?.getLaunchCommand?.(),
					installer,
				);
			entry.capabilities = rows.find((r) => r.result)?.result?.capabilities;
			entry.wireCounts = wireSummaryFor(client.connection).methods;
			entry.wire = `${entry.serverId}.jsonl`;
			const kept = artifactRows(rows, relUri, [
				watchedUri,
				watchedControlUri,
				clientUri,
			]);
			if (kept.omitted > 0) entry.wireOmitted = kept.omitted;
			fs.writeFileSync(
				path.join(outDir, entry.wire),
				`${kept.rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
			);
		}
		throw e;
	} finally {
		if (!bound.aborted && !entry.shutDown) {
			try {
				await client?.shutdown({ fast: true });
			} catch {
				// A server that will not shut down is reaped by the reset below.
			}
		}
		cleanup();
	}
}

const matrix = writeMatrix(true, progress);
const summary = renderSummary(matrix);
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) {
	try {
		fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
	} catch {
		console.error("probe-lsp-conformance: step summary not written");
	}
}

setLspWireTap(undefined);
try {
	await resetLSPService?.({ fast: true });
} catch {}

const exitCode = conformanceExitCode(matrix);
if (matrix.evaluated.measured === 0) {
	console.error(
		`probe-lsp-conformance: measured NO server${progress.budgetExhausted ? " (budget exhausted first)" : ""}; this run proved nothing`,
	);
} else if (exitCode !== 0) {
	console.error(
		`probe-lsp-conformance: budget exhausted (${matrix.evaluated.fixtures.reached}/${matrix.evaluated.fixtures.total} fixtures reached; notReached: ${progress.notReached.join(", ")}) — partial matrix written`,
	);
}
process.exit(exitCode);
