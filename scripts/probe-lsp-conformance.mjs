#!/usr/bin/env node
/**
 * The nightly LSP conformance matrix (#6247): one row per spec rule
 * (`clients/lsp/spec-contract.ts`) per installed server, written as
 * `lsp-conformance-matrix.json` plus one wire log per server.
 *
 * The question is what the SERVER does, not how pi-lens reacts, so the
 * client's document logic stays out of the path. The server is spawned
 * exactly as pi-lens spawns it (the real service, launch, trust adoption and
 * root, on the tool-smoke fixtures `LSP_FIXTURES`), and then this script
 * drives the document sequence over the client's own connection with raw
 * notifications, never `touchFile`:
 *
 *   didOpen(seeded bytes) v1, wait; didChange(seeded bytes + a comment) v2,
 *   wait; didChange(the fixture's clean text) v3, wait, when the fixture has
 *   one; didClose.
 *
 * The client's wire tap (`setLspWireTap`) records every message both ways,
 * the `initialize` reply included. `scripts/lib/lsp-conformance.mjs` turns
 * the records into wire rows and owns every classifier and cell; this file
 * is the driver. A rule whose probe has not landed reads `pending`, so the
 * pending count is the visible coverage debt.
 *
 *   node scripts/probe-lsp-conformance.mjs [lang ...] --out-dir <dir>
 *       [--budget-seconds <n>] [--wait-ms <n>] [--per-server-seconds <n>]
 *
 * Requires `npm run build:dist`. Report-only: it installs nothing and
 * measures the servers earlier steps installed. It exits 1 only when it
 * measured no server at all (#4514's shape: an instrument that measured
 * nothing must not read green); a run stopped by its budget is a disclosed
 * partial run and exits 0.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	adoptFixtureProjectTrust,
	bootstrapFixtureWorkspace,
	fixtureTrustRefusal,
	withScratchHome,
} from "./lib/lsp-fixture-workspace.mjs";
import {
	artifactRows,
	MATRIX_SCHEMA,
	renderSummary,
	serverRuleRows,
	tallyCells,
	wireRow,
} from "./lib/lsp-conformance.mjs";
import { commentFor } from "./lib/probe-fixture.mjs";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const argv = process.argv.slice(2);
const flagNames = new Set([
	"--out-dir",
	"--budget-seconds",
	"--wait-ms",
	"--per-server-seconds",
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
// The design's budget: 25 minutes for the step, 60 s per server, and a 6 s
// window per send (the save-verdict probe's window).
const budgetMs = Number(flagValue("--budget-seconds", "1500")) * 1000;
const waitMs = Math.max(500, Number(flagValue("--wait-ms", "6000")));
const perServerMs = Number(flagValue("--per-server-seconds", "60")) * 1000;
const CLIENT_WAIT_MS = 30000;

// Pin PI_LENS_HOME/PILENS_DATA_DIR before the first dist/ import (#2670).
withScratchHome();
const imp = (rel) => import(pathToFileURL(path.join(repoRoot, rel)).href);

const { LSP_FIXTURES, runFixtureSetup } = await imp("scripts/smoke-tools.mjs");
const { getLSPService, resetLSPService } = await imp(
	"dist/clients/lsp/index.js",
);
const { getServersForFileWithConfig, initLSPConfig } = await imp(
	"dist/clients/lsp/config.js",
);
const { isAuxiliary } = await imp("dist/clients/lsp/server-traits.js");
const { setLspWireTap } = await imp("dist/clients/lsp/client.js");
const { getLanguageId } = await imp("dist/clients/lsp/language.js");
const { RULE_IDS, SPEC_RULES, deviationFor, ruleProbeKey } = await imp(
	"dist/clients/lsp/spec-contract.js",
);
await adoptFixtureProjectTrust({ repoRoot });

/** Every tapped record since the last server, with the client it came from. */
let tapped = [];
setLspWireTap((client, record) => {
	tapped.push({ client, record });
});

const rules = RULE_IDS.map((id) => ({ id, probe: ruleProbeKey(id) }));
const lsp = getLSPService();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The server the matrix measures for a fixture: its auxiliary, else its primary. */
function probeServerId(fx, servers) {
	const auxId = fx.auxiliaryServerIds?.[0];
	if (auxId) return auxId;
	return servers.find((server) => !isAuxiliary(server))?.id;
}

function withTimeout(promise, ms) {
	let timer;
	const guard = new Promise((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`per-server timeout after ${ms}ms`)),
			ms,
		);
	});
	return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

fs.mkdirSync(outDir, { recursive: true });
const fixtures = langs.length
	? LSP_FIXTURES.filter((f) => langs.includes(f.lang))
	: [...LSP_FIXTURES];
const startedAt = Date.now();
const servers = {};
const notReached = [];
let budgetExhausted = false;

for (const fx of fixtures) {
	if (Date.now() - startedAt > budgetMs) {
		budgetExhausted = true;
		notReached.push(fx.lang);
		continue;
	}
	const entry = { fixture: fx.lang };
	const running = probeFixture(fx, entry);
	try {
		await withTimeout(running, perServerMs);
	} catch (e) {
		entry.detail = `error: ${e?.message ?? e}`;
		// The race does not cancel the probe; let it finish its own waits so
		// its records cannot land in the next server's buffer.
		await running.catch(() => undefined);
	}
	tapped = [];
	if (!entry.serverId || servers[entry.serverId]?.status === "measured")
		continue;
	servers[entry.serverId] = {
		status: entry.status ?? "unavailable",
		fixture: fx.lang,
		...(entry.serverInfo ? { serverInfo: entry.serverInfo } : {}),
		...(entry.detail ? { detail: entry.detail } : {}),
		rows:
			entry.rows ??
			serverRuleRows(rules, {
				deviationFor: (id) => deviationFor(entry.info, id),
			}),
		...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
		...(entry.wire ? { wire: entry.wire } : {}),
		...(entry.wireOmitted ? { wireOmitted: entry.wireOmitted } : {}),
	};
	console.error(
		`[${fx.lang}] server=${entry.serverId} status=${servers[entry.serverId].status}${entry.detail ? ` — ${entry.detail}` : ""}`,
	);
}

async function probeFixture(fx, entry) {
	const { workspace, absFile, cleanup } = await bootstrapFixtureWorkspace(fx, {
		initLSPConfig,
		repoRoot,
		tmpPrefix: "lsp-conformance-",
	});
	let client;
	try {
		const candidates = getServersForFileWithConfig(absFile);
		entry.serverId = probeServerId(fx, candidates);
		if (!entry.serverId) {
			entry.detail = "no LSP server registered for this file";
			return;
		}
		if (servers[entry.serverId]?.status === "measured") return;
		entry.info = candidates.find((s) => s.id === entry.serverId);
		if (fx.setup) {
			const setup = runFixtureSetup(fx.setup, workspace, false);
			if (!setup.ok) {
				entry.detail = `setup failed: ${setup.detail}`;
				return;
			}
		}
		const spawned = fx.auxiliaryServerIds?.length
			? (
					await lsp.getAuxiliaryClientsForFile(
						absFile,
						new Set([entry.serverId]),
						undefined,
						CLIENT_WAIT_MS,
					)
				).find((s) => s.info.id === entry.serverId)
			: await lsp.getClientForFile(absFile, CLIENT_WAIT_MS);
		if (!spawned || spawned.info.id !== entry.serverId) {
			entry.status = "unavailable";
			entry.detail =
				(await fixtureTrustRefusal(repoRoot)) ??
				`server did not start${spawned ? ` (got ${spawned.info.id})` : ""}`;
			return;
		}
		client = spawned.client;
		const uri = pathToFileURL(absFile).href;
		const languageId = getLanguageId(absFile) ?? fx.lang;
		const seed = fs.readFileSync(absFile, "utf8");
		const clean = fx.kit?.cleanText;
		const { connection } = client;
		await connection.sendNotification("textDocument/didOpen", {
			textDocument: { uri, languageId, version: 1, text: seed },
		});
		await sleep(waitMs);
		await connection.sendNotification("textDocument/didChange", {
			textDocument: { uri, version: 2 },
			contentChanges: [
				{ text: `${seed}\n${commentFor(fx.file)} conformance probe edit\n` },
			],
		});
		await sleep(waitMs);
		if (clean !== undefined) {
			await connection.sendNotification("textDocument/didChange", {
				textDocument: { uri, version: 3 },
				contentChanges: [{ text: clean }],
			});
			await sleep(waitMs);
		}
		await connection.sendNotification("textDocument/didClose", {
			textDocument: { uri },
		});

		const workspaceUri = pathToFileURL(workspace).href.replace(/\/$/, "");
		const own = tapped.filter(
			({ client: c }) =>
				c.serverId === entry.serverId && c.root === client.root,
		);
		if (own.length === 0) {
			// The tap saw nothing: a cell built from no wire is no measurement,
			// so the server is not counted as measured.
			entry.status = "unavailable";
			entry.detail = "the wire tap captured no message";
			return;
		}
		const t0 = own[0]?.record?.timestamp ?? 0;
		const rows = own.map(({ record }) => wireRow(record, { t0, workspaceUri }));
		const relUri = rows.find((r) => r.method === "textDocument/didOpen")?.uri;
		entry.rows = serverRuleRows(rules, {
			rows,
			uri: relUri,
			cleanVersion: clean !== undefined ? 3 : undefined,
			deviationFor: (id) => deviationFor(entry.info, id),
		});
		const init = entry.rows.INITIALIZE_RAW;
		entry.serverInfo = init?.raw?.serverInfo ?? undefined;
		entry.capabilities = rows.find((r) => r.result)?.result?.capabilities;
		entry.wire = `${entry.serverId}.jsonl`;
		const kept = artifactRows(rows, relUri);
		if (kept.omitted > 0) entry.wireOmitted = kept.omitted;
		fs.writeFileSync(
			path.join(outDir, entry.wire),
			`${kept.rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
		);
		entry.status = "measured";
	} finally {
		try {
			await client?.shutdown({ fast: true });
		} catch {
			// A server that will not shut down is reaped by the reset below.
		}
		cleanup();
	}
}

const measured = Object.values(servers).filter((s) => s.status === "measured");
const matrix = {
	schema: MATRIX_SCHEMA,
	date: new Date().toISOString(),
	os: process.platform,
	piLensSha: process.env.GITHUB_SHA ?? "unknown",
	runner: process.env.CI ? "ci" : "dev",
	waitMs,
	rules: Object.fromEntries(
		SPEC_RULES.map((rule) => [
			rule.id,
			{ section: rule.section, since: rule.since, probe: rule.probe },
		]),
	),
	evaluated: {
		measured: measured.length,
		expected: Object.keys(servers).length,
		budgetExhausted,
		notReached,
	},
	servers,
};
matrix.cells = tallyCells(servers);
fs.writeFileSync(
	path.join(outDir, "lsp-conformance-matrix.json"),
	`${JSON.stringify(matrix, null, 2)}\n`,
);
const summary = renderSummary(matrix);
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) {
	try {
		fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
	} catch (e) {
		console.error(
			`probe-lsp-conformance: step summary not written (${e?.message ?? e})`,
		);
	}
}

setLspWireTap(undefined);
try {
	await resetLSPService?.({ fast: true });
} catch {}

if (measured.length === 0) {
	console.error(
		`probe-lsp-conformance: measured NO server${budgetExhausted ? " (budget exhausted first)" : ""}; this run proved nothing`,
	);
	process.exit(1);
}
process.exit(0);
