/**
 * Runs the whole-project rows of `smoke-scanner-events.mjs` (#6475): each tool
 * through `lens_diagnostics mode=full` and, where it has a lane, through
 * `handleTurnEnd`, on projects written for it. The `crash` event runs this file
 * as its own process, so no latch from an earlier row answers for the binary.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainModule } from "./is-main-module.mjs";
import { adoptFixtureProjectTrust } from "./lsp-fixture-workspace.mjs";
import { safeRm } from "./safe-rm.mjs";
import { claimScratchDir, SCRATCH_DIR_ROOT } from "./scratch-dir.mjs";
import { absentEnv } from "./smoke-absent.mjs";
import {
	AWKWARD_ROOT,
	changedPaths,
	declare,
	judgeEvent,
	judgeFolder,
} from "./smoke-linter-events.mjs";
import { SCANNER_DEFECTS, SCANNER_EVENTS } from "./smoke-scanner-events.mjs";

const self = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(self), "..", "..");
const dist = (...parts) =>
	import(pathToFileURL(path.join(repoRoot, "dist", ...parts)).href);

/** Each cache entry's production adapter to the findings it stands for. */
const ADAPTER_EXPORTS = {
	madge: ["madge", "circularDepsToProjectDiagnostics"],
	knip: ["knip", "knipIssuesToProjectDiagnostics"],
	jscpd: ["jscpd", "jscpdResultToProjectDiagnostics"],
	"dead-code": ["dead-code", "deadCodeResultToProjectDiagnostics"],
	gitleaks: ["gitleaks", "gitleaksResultToProjectDiagnostics"],
	trivy: ["trivy", "trivyResultToProjectDiagnostics"],
	govulncheck: ["govulncheck", "govulncheckResultToProjectDiagnostics"],
	opengrep: ["opengrep", "opengrepResultToProjectDiagnostics"],
};

async function findingsOf(tool, root, data) {
	const [module, name] = ADAPTER_EXPORTS[tool];
	const exports = await dist(
		"clients",
		"project-diagnostics",
		"runner-adapters",
		`${module}.js`,
	);
	// The madge and knip adapters take the list, the rest the whole result.
	const input = { madge: data.circular, knip: data.issues }[tool] ?? data;
	return exports[name](root, input);
}

function write(root, files) {
	for (const [rel, content] of Object.entries(files)) {
		const target = path.join(root, rel);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content);
	}
}

/** A fresh project of `files`, `git init`ed and set up as the tool asks. */
function project(spec, files, sub = "p") {
	const scratch = claimScratchDir(SCRATCH_DIR_ROOT, "pi-lens-smoke-scan-");
	const root = path.join(scratch, sub);
	fs.mkdirSync(root, { recursive: true });
	write(root, files);
	const run = (cmd, args) =>
		execFileSync(cmd, args, { cwd: root, stdio: "pipe" });
	if (spec.git) run("git", ["init", "-q"]);
	if (spec.setup) run(spec.setup[0], spec.setup.slice(1));
	return { scratch, root };
}

/** `mode=full` over `root`, and what its cache holds for the tool. */
async function fullScan(tool, root) {
	const { createLensDiagnosticsTool } = await dist(
		"tools",
		"lens-diagnostics.js",
	);
	const { CacheManager } = await dist("clients", "cache-manager.js");
	const spec = SCANNER_EVENTS[tool];
	const cacheManager = new CacheManager(false);
	const lens = createLensDiagnosticsTool(
		cacheManager,
		() => root,
		// The linter layer starts no language server.
		() => ({ runWorkspaceDiagnostics: async () => [] }),
	);
	const result = await lens.execute(
		`smoke-scan-${tool}`,
		{ mode: "full", refreshRunners: "all" },
		undefined,
		null,
		{ cwd: root },
	);
	const data =
		cacheManager.readCache(spec.cacheKey, root)?.data ??
		(tool === "jscpd"
			? cacheManager.readCache("jscpd-ts", root)?.data
			: undefined);
	const { details } = result;
	const failed = details.failedAnalyzers?.find((f) => f.id === tool);
	const cold = details.coldRunners?.includes(tool);
	const partial = details.partialRunners?.includes(tool);
	return {
		text: result.content[0].text,
		refused: failed
			? `failed: ${failed.summary}`
			: cold
				? `cold: ${details.coldReasons?.[tool]}`
				: partial
					? `partial: ${details.partialReasons?.[tool] ?? "coverage"}`
					: undefined,
		ran: Boolean(data) && data.analyzed !== false,
		diagnostics: data ? await findingsOf(tool, root, data) : [],
	};
}

/**
 * The one adapter shape the linter judge reads. `file` narrows the findings to
 * the planted file, and a finding the report does not name is not told. A
 * refusal with its reason is an answer only where the config or binary is bad.
 */
export function observe(
	scan,
	{ event, root, file, refusal: expected, advisories },
) {
	// `advisories`: the tool and planted rule of a `liveAdvisories` row.
	const unplanted =
		advisories && (event === "fixed" || event === "ignored")
			? scan.diagnostics.filter(
					(d) =>
						d.rule.startsWith(`${advisories.tool}:`) &&
						d.rule !== advisories.planted,
				)
			: [];
	const found = scan.diagnostics.filter((d) => !unplanted.includes(d));
	const refusal = scan.refused;
	if (event === "broken" || event === "crash") {
		// A normal scan, or a tool that never started, is no answer to either.
		const named =
			refusal !== undefined &&
			expected?.length > 0 &&
			expected.every((part) => refusal.includes(part));
		if (!named || (event === "crash" && !scan.shimRan))
			throw new Error(
				`${event}: expected the refusal ${JSON.stringify(expected)}` +
					(event === "crash" ? " from the planted binary" : "") +
					`; got ${refusal ?? "none"}` +
					(event === "crash" && !scan.shimRan ? " (it never ran)" : ""),
			);
		return {
			status: "failed",
			failureKind: "unconfirmed_output",
			diagnostics: [],
		};
	}
	if (refusal && !(scan.diagnostics.length && refusal.startsWith("partial")))
		return {
			status: "skipped",
			skipReason: "did-not-answer",
			diagnostics: [],
		};
	const told = found.filter((d) => {
		const rel = path.relative(root, path.resolve(root, d.filePath));
		return (
			(file === undefined || rel === file) &&
			scan.text.includes(path.basename(d.filePath))
		);
	});
	// Clean means nothing at all: findings elsewhere are their own answer.
	const answer = told.length
		? told
		: found.map((d) => ({
				...d,
				rule: `${d.rule} in ${path.relative(root, path.resolve(root, d.filePath))}`,
				line: undefined,
			}));
	return {
		status: "succeeded",
		// A clean answer counts only when a scan was stored.
		inconclusive: (event === "fixed" || event === "ignored") && !scan.ran,
		elsewhere: !told.length && found.length > 0,
		unplanted: unplanted.map((d) => d.rule),
		diagnostics: answer.map((d) => ({
			rule: d.rule,
			line: d.line,
			severity: d.severity,
			semantic: d.semantic,
		})),
	};
}

/** One `handleTurnEnd` session over `root`: edit, end the turn, read the text. */
async function turnSession(root) {
	const { handleTurnEnd } = await dist("clients", "runtime-turn.js");
	const { consumeTurnEndFindings } = await dist(
		"clients",
		"runtime-context.js",
	);
	const { CacheManager } = await dist("clients", "cache-manager.js");
	const { RuntimeCoordinator } = await dist(
		"clients",
		"runtime-coordinator.js",
	);
	const { loadBootstrapClients } = await dist("clients", "bootstrap.js");
	const clients = await loadBootstrapClients();
	const sessionId = "smoke-scan";
	const runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId });
	const cacheManager = new CacheManager(false);
	return {
		async turn(files) {
			runtime.beginTurn();
			write(root, files);
			for (const rel of Object.keys(files)) {
				// As pi's edit tool: the sequence moves, so no scan is a memo hit.
				runtime.recordProjectMutation({
					filePath: path.join(root, rel),
					source: "agent-edit",
					cwd: root,
					sessionId,
				});
				cacheManager.addModifiedRange(
					path.join(root, rel),
					{ start: 1, end: 1 },
					false,
					root,
					sessionId,
				);
			}
			await handleTurnEnd({
				ctxCwd: root,
				getFlag: () => false,
				dbg: () => {},
				runtime,
				cacheManager,
				knipClient: clients.knipClient,
				deadCodeClients: clients.deadCodeClients,
				depChecker: clients.depChecker,
				testRunnerClient: clients.testRunnerClient,
				sessionId,
				resetLSPService: () => {},
				resetFormatService: () => {},
			});
			return (
				consumeTurnEndFindings(cacheManager, root, runtime)?.messages?.[0]
					?.content ?? ""
			);
		},
	};
}

/** What the turn-end message said of `name`, in the shape the judge reads. */
const toldOf = (message, name) => ({
	status: "succeeded",
	diagnostics: new RegExp(`\\b${name}\\b`).test(message)
		? [{ rule: "told" }]
		: [],
});

/** The `crash` event: the tool hidden, a binary of its name that dies. */
async function crashed(tool, root) {
	const { mergeWindowsEnvironment } = await dist("clients", "safe-spawn.js");
	const spec = SCANNER_EVENTS[tool];
	const scratch = claimScratchDir(SCRATCH_DIR_ROOT, "pi-lens-smoke-scan-");
	try {
		// The npm global bin `absentEnv` points at: a client that looks past PATH
		// for a global install (jscpd) finds the dying binary there too.
		const shim = path.join(scratch, "npm", "bin");
		fs.mkdirSync(shim, { recursive: true });
		fs.writeFileSync(
			path.join(shim, spec.crash),
			'#!/bin/sh\ncase "$1" in --version|-version|version|-v) echo 99.0.0; exit 0;; esac\n: > "$0.ran"\necho "crashed on purpose" >&2\nexit 139\n',
			{ mode: 0o755 },
		);
		const hidden = absentEnv(
			process.env,
			[spec.crash],
			scratch,
			mergeWindowsEnvironment,
		);
		const env = mergeWindowsEnvironment(hidden, {
			PATH: [shim, hidden.PATH].join(path.delimiter),
		});
		const out = path.join(scratch, "seen.json");
		execFileSync(process.execPath, [self, tool, root, out], {
			cwd: root,
			env,
			stdio: ["ignore", "ignore", "pipe"],
			timeout: 300_000,
		});
		return {
			...JSON.parse(fs.readFileSync(out, "utf8")),
			shimRan: fs.existsSync(path.join(shim, `${spec.crash}.ran`)),
		};
	} finally {
		safeRm(scratch);
	}
}

/** One event's answer: `crash` hides the tool behind a binary that dies. */
const scanEvent = (event, tool, root) =>
	event === "crash" ? crashed(tool, root) : fullScan(tool, root);

/**
 * Every row of one whole-project tool, pushed onto `rows` and `expected`.
 * `snapshotTree` is the nightly's own; `scan` is how one event runs the tool.
 */
export async function runScannerEvents(
	tool,
	{ rows, expected, snapshotTree, verbose, scan: scanFor = scanEvent },
) {
	const spec = SCANNER_EVENTS[tool];
	const changes = new Set();
	let compared = 0;
	const push = (event, judged) => {
		expected.push({ lang: tool, runner: event });
		rows.push({
			lang: tool,
			runner: event,
			diags: 0,
			...declare(tool, event, judged, {
				skips: {},
				known: SCANNER_DEFECTS,
			}),
		});
	};
	const threw = (event, err) =>
		push(event, {
			kind: "threw",
			detail: `${event} threw: ${err?.message ?? err}`,
		});
	/** Scan a fresh project, note what it changed, judge `event`. */
	const see = async (event, files, context = {}) => {
		const { sub, file, judgeAs, after, elsewhere, ...judging } = context;
		const home = process.cwd();
		let made;
		try {
			made = project(spec, files, sub);
			if (after) write(made.root, after);
			// pi runs in the project it scans.
			if (!elsewhere) process.chdir(made.root);
			const before = snapshotTree(made.scratch);
			const scan = await scanFor(event, tool, made.root);
			compared += 1;
			for (const change of changedPaths(
				before,
				snapshotTree(made.scratch),
				tool,
			)) {
				// git refreshes its own index on a status read.
				if (!change.includes("/.git/")) changes.add(`${change} (${event})`);
			}
			const name = event.split(":")[0];
			const seen = observe(scan, {
				event: name,
				root: made.root,
				file,
				refusal: spec.refusal[name],
				advisories: spec.liveAdvisories && { tool, planted: want.rule },
			});
			const as = judgeAs ?? (name === "crash" ? "broken" : name);
			const judged = judgeEvent(as, seen, {
				notRun: scan.refused,
				sameRule: true,
				...judging,
			});
			if (seen.unplanted?.length)
				judged.detail += ` [advisories not planted: ${seen.unplanted.join(", ")}]`;
			if (verbose)
				console.error(
					`[${tool} ${event}] ${judged.kind}: ${judged.detail} ${scan.refused ?? ""}`,
				);
			push(event, judged);
			return judged.kind === "ok";
		} catch (err) {
			threw(event, err);
			return false;
		} finally {
			process.chdir(home);
			if (made) safeRm(made.scratch);
		}
	};

	const { file, ...want } = spec.planted;
	const planted = (at) => ({
		file: at,
		expected: want.line === undefined ? undefined : { line: want.line },
		rule: want.rule,
	});
	await see("planted", spec.project, planted(file));
	for (const [label, extra] of Object.entries(spec.also ?? {})) {
		await see(`planted:${label}`, extra.files, {
			file: extra.file,
			rule: extra.rule ?? want.rule,
		});
	}
	for (const at of spec.vendored ?? []) {
		const base = spec.vendoredBase ?? {
			...spec.project,
			[file]: "export {};\n",
		};
		// The skip in question is the secret search's, so a scanner that also
		// reads dependencies plants its secret here, not its lockfile (#6772).
		const secret = spec.also?.secret;
		await see(
			`planted:${at.split("/")[0]}`,
			{ ...base, [at]: secret?.files["config.js"] ?? spec.project[file] },
			{ file: at, ...(secret && { rule: secret.rule }) },
		);
	}
	await see("awkward", spec.project, { ...planted(file), sub: AWKWARD_ROOT });
	if (spec.elsewhere) {
		await see("planted:elsewhere", spec.project, {
			...planted(file),
			elsewhere: true,
		});
	}
	const corrected = { ...spec.project, ...spec.fixed };
	const proven = await see("fixed", corrected);
	if (!spec.ignored.none) {
		// The planted project, silenced by the tool's own setting.
		await see(
			"ignored",
			{ ...spec.project, ...spec.ignored },
			{
				// Judged as a clean read: the tool answered and told nothing.
				judgeAs: "fixed",
			},
		);
	}
	for (const event of ["broken", "crash"]) {
		if (event === "broken" && spec.broken.none) continue;
		// The broken config goes in after `setup`, which would reject it too.
		await see(event, event === "broken" ? corrected : spec.project, {
			after: event === "broken" ? spec.broken : undefined,
			proven,
			rule: want.rule,
		});
	}
	if (!spec.turn.none) await turnRows(spec, { push, threw, tool });
	push("folder", judgeFolder([...changes], compared));
}

/** A silence proves nothing until the lane has told the finding once. */
const silent = (proven, seen) =>
	proven
		? judgeEvent("fixed", seen)
		: {
				kind: "skip",
				detail: "the lane told nothing, so its silence proves nothing",
			};

/** The turn-end rows: an old problem is not new, a told one is told once. */
async function turnRows(spec, { push, threw, tool }) {
	let made;
	const home = process.cwd();
	try {
		if (spec.turn.cached) {
			made = project(spec, spec.project);
			process.chdir(made.root);
			await fullScan(tool, made.root);
			const session = await turnSession(made.root);
			const first = await session.turn({ "note.txt": "one\n" });
			const second = await session.turn({ "note.txt": "two\n" });
			const name = spec.turn.cached;
			const told = judgeEvent("planted", toldOf(first, name));
			push("turn-told", told);
			// With nothing told there is nothing to repeat, and no row that could fail.
			if (told.kind === "ok")
				push("turn-once", silent(true, toldOf(second, name)));
			return;
		}
		const { start, edit, add, later: again } = spec.turn;
		made = project(spec, start);
		process.chdir(made.root);
		// The lane reports against the last stored scan, so the old finding has
		// to be in it, or its silence about it proves nothing.
		const baseline = await fullScan(tool, made.root);
		if (!new RegExp(`\\b${spec.turn.old}\\b`).test(baseline.text))
			throw new Error(`the baseline scan did not report ${spec.turn.old}`);
		const session = await turnSession(made.root);
		const before = await session.turn(edit);
		const added = await session.turn(add);
		const later = await session.turn(again);
		const fresh = judgeEvent("planted", toldOf(added, spec.turn.new));
		const proven = fresh.kind === "ok";
		push("turn-new", fresh);
		push("turn-old", silent(proven, toldOf(before + added, spec.turn.old)));
		push("turn-once", silent(proven, toldOf(later, spec.turn.new)));
	} catch (err) {
		threw("turn", err);
	} finally {
		process.chdir(home);
		if (made) safeRm(made.scratch);
	}
}

if (isMainModule(import.meta.url)) {
	const [tool, root, out] = process.argv.slice(2);
	if (!SCANNER_EVENTS[tool]) {
		console.error("usage: smoke-scanner-run.mjs <tool> <root> <out.json>");
		process.exit(2);
	}
	await adoptFixtureProjectTrust({ repoRoot });
	fs.writeFileSync(out, JSON.stringify(await fullScan(tool, root)));
	process.exit(0);
}
