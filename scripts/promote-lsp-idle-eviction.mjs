#!/usr/bin/env node
/**
 * Nightly idle-eviction PROMOTION step (#3989).
 *
 * Reads the measurement's `--summary` JSON, advances the per-server
 * consecutive-night memory kept in the `## Capability matrix refresh state`
 * block of docs/lsp-capability-matrix.md (#3401's bookkeeping seam, so the
 * existing docs-refresh PR carries the state forward and the existing seed step
 * restores it each night), and, for every server that now satisfies the rule in
 * scripts/lib/lsp-idle-eviction-promote.mjs, flips its `idleEviction:
 * "unmeasured"` line to `"transparent"` in its definition module under
 * clients/lsp/servers/ (#277) and adds its
 * reason row to tests/config/lsp-idle-eviction-reasons.json, in the working
 * tree. The workflow's second create-pull-request step commits those edits and
 * the generated user-facing changelog fragment to `bot/lsp-idle-evict-promote`
 * as a DRAFT PR; it is never merged here.
 * It also emits one user-facing changelog fragment naming the promoted servers.
 *
 *   node scripts/promote-lsp-idle-eviction.mjs --summary <path> [--body <path>]
 *       [--matrix <path>] [--server-src <file-or-dir>] [--reasons <path>] [--today <YYYY-MM-DD>]
 *
 * Fail closed and best-effort: a missing or unparsable summary clears partial
 * night memory while keeping settled pairs (a night that measured nothing is
 * not a consecutive eligible night, nor a clearing event) and promotes nothing;
 * the script always exits 0. With `GITHUB_OUTPUT` set it writes
 * `promoted=true|false`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	isSettledPair,
	parseRejectedServers,
	planPromotions,
} from "./lib/lsp-idle-eviction-promote.mjs";
import {
	IDLE_EVICTION_KEY,
	parseRefreshState,
	setRefreshStateKey,
} from "./lib/md-matrix.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

/**
 * The servers of closed-unmerged promotion PRs, from the file the workflow
 * wrote (`gh pr list --state closed`). No path given: nothing was rejected. A
 * path that cannot be read is `null` ("unknown"), and the plan promotes nothing.
 */
function readRejected(file) {
	if (!file) return new Set();
	try {
		return parseRejectedServers(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

/**
 * #277: the definitions are one module per language family, so the source the
 * plan edits is a corpus of files. A directory names every `.ts` module in it;
 * a file names itself.
 */
function serverSourceFiles(target) {
	if (!fs.statSync(target).isDirectory()) return [target];
	return fs
		.readdirSync(target)
		.filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"))
		.sort((a, b) =>
			String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
		)
		.map((name) => path.join(target, name));
}

/**
 * The plan edits one text, located by its unique `id:` line. The files are
 * joined with a NUL-delimited separator line, which no definition line can
 * match (tracked sources hold no raw control bytes), and split back after.
 */
const CORPUS_SEPARATOR = /\n\0\d+\0\n/;

function joinServerCorpus(texts) {
	return texts
		.map((text, i) => (i === 0 ? text : `\n\0${i}\0\n${text}`))
		.join("");
}

function splitServerCorpus(corpus, count) {
	const parts = corpus.split(CORPUS_SEPARATOR);
	if (parts.length !== count)
		throw new Error(
			`server corpus split into ${parts.length} parts, expected ${count}`,
		);
	return parts;
}

/**
 * One nightly run. Returns the promoted server ids; never throws.
 *
 * `serverPath` is one definition file or a directory of them (#277).
 *
 * @param {{ summaryPath?: string, bodyPath?: string, changelogPath?: string, matrixPath: string, serverPath: string, reasonsPath: string, registryPath: string, rejectedPath?: string, today: string, runUrl?: string | null, log?: (line: string) => void }} opts
 * @returns {string[]}
 */
export function promoteFromSummary(opts) {
	const log = opts.log ?? ((line) => console.error(line));
	try {
		const matrixText = fs.readFileSync(opts.matrixPath, "utf8");
		let rows = null;
		try {
			const parsed = JSON.parse(
				fs.readFileSync(opts.summaryPath ?? "", "utf8"),
			);
			if (Array.isArray(parsed?.rows)) rows = parsed.rows;
		} catch {
			// handled below: no summary is a night that measured nothing.
		}
		const prior = parseRefreshState(matrixText)[IDLE_EVICTION_KEY];
		if (!rows) {
			const settled = Object.fromEntries(
				Object.entries(prior ?? {}).filter(([, entry]) => isSettledPair(entry)),
			);
			log(
				"idle-eviction promotion: no readable measurement summary; keeping settled pairs, clearing partial night memory, and promoting nothing",
			);
			fs.writeFileSync(
				opts.matrixPath,
				setRefreshStateKey(matrixText, IDLE_EVICTION_KEY, settled),
			);
			return [];
		}
		const serverFiles = serverSourceFiles(opts.serverPath);
		const serverTexts = serverFiles.map((file) =>
			fs.readFileSync(file, "utf8"),
		);
		const plan = planPromotions({
			rows,
			prior,
			today: opts.today,
			serverSource: joinServerCorpus(serverTexts),
			reasonsText: fs.readFileSync(opts.reasonsPath, "utf8"),
			registrySource: fs.readFileSync(opts.registryPath, "utf8"),
			rejected: readRejected(opts.rejectedPath),
			runUrl: opts.runUrl,
		});
		fs.writeFileSync(
			opts.matrixPath,
			setRefreshStateKey(matrixText, IDLE_EVICTION_KEY, plan.state),
		);
		for (const s of plan.skipped)
			log(`idle-eviction promotion: skip ${s.serverId}: ${s.reason}`);
		for (const p of plan.promoted)
			log(
				`idle-eviction promotion: promote ${p.serverId} (rss ${p.minRssMb} MB, cold start ${p.worstColdMs} ms)`,
			);
		if (plan.promoted.length === 0) return [];
		const edited = splitServerCorpus(plan.serverSource, serverFiles.length);
		for (const [i, file] of serverFiles.entries())
			fs.writeFileSync(file, edited[i]);
		fs.writeFileSync(opts.reasonsPath, plan.reasonsText);
		fs.writeFileSync(opts.registryPath, plan.registrySource);
		if (opts.bodyPath && plan.body) fs.writeFileSync(opts.bodyPath, plan.body);
		if (opts.changelogPath) {
			const previous = fs.existsSync(opts.changelogPath)
				? fs.readFileSync(opts.changelogPath, "utf8")
				: "";
			const previousIds = [...previous.matchAll(/`([^`]+)`/g)].map(
				([, serverId]) => serverId,
			);
			const serverIds = [
				...new Set([...previousIds, ...plan.promoted.map((p) => p.serverId)]),
			];
			fs.writeFileSync(
				opts.changelogPath,
				`---\nsection: Changed\naudience: user\narea: lsp\n---\n\n- **Measured language servers now shut down when they are idle.** Idle eviction is enabled for ${serverIds.map((serverId) => `\`${serverId}\``).join(", ")}, each after consecutive safe measurements. (refs #3989)\n`,
			);
		}
		return plan.promoted.map((p) => p.serverId);
	} catch (error) {
		log(`idle-eviction promotion: ${error?.message ?? error}`);
		return [];
	}
}

if (isMainModule(import.meta.url)) {
	const repoRoot = path.resolve(
		path.dirname(fileURLToPath(import.meta.url)),
		"..",
	);
	const argv = process.argv.slice(2);
	const flag = (name, fallback) => {
		const at = argv.indexOf(name);
		return at >= 0 ? argv[at + 1] : fallback;
	};
	const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
	const promoted = promoteFromSummary({
		summaryPath: flag("--summary", undefined),
		bodyPath: flag("--body", undefined),
		matrixPath: flag(
			"--matrix",
			path.join(repoRoot, "docs", "lsp-capability-matrix.md"),
		),
		serverPath: flag(
			"--server-src",
			path.join(repoRoot, "clients", "lsp", "servers"),
		),
		reasonsPath: flag(
			"--reasons",
			path.join(repoRoot, "tests", "config", "lsp-idle-eviction-reasons.json"),
		),
		registryPath: flag(
			"--registry-test",
			path.join(
				repoRoot,
				"tests",
				"config",
				"lsp-idle-eviction-registry.test.ts",
			),
		),
		changelogPath: path.join(
			repoRoot,
			".changelog",
			"3989-lsp-idle-eviction-promote.md",
		),
		rejectedPath: flag("--rejected", undefined),
		today: flag("--today", new Date().toISOString().slice(0, 10)),
		runUrl:
			GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID
				? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
				: null,
	});
	if (process.env.GITHUB_OUTPUT)
		fs.appendFileSync(
			process.env.GITHUB_OUTPUT,
			`promoted=${promoted.length > 0}\n`,
		);
}
