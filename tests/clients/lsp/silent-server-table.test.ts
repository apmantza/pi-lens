/**
 * A silent language server never reads as clean, on any route (refs #6475).
 * One table, route x scripted server. A cell passes when the visible answer
 * holds the finding, or says "not confirmed" and why.
 *
 * Recurrences, each replayed red on the code before its fix: `never` on the
 * runner (#5696, no cause), `old-bytes` on the cascade (#5046), `fallback`
 * (#5034) and `no-diagnostics` (#6106).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../../clients/cache-manager.js";
import {
	computeCascadeForFile,
	dispatchLintWithResult,
} from "../../../clients/dispatch/integration.js";
import {
	initLSPConfig,
	resetLSPConfigStateForTests,
} from "../../../clients/lsp/config.js";
import { getLSPService, resetLSPService } from "../../../clients/lsp/index.js";
import { analyzeFile } from "../../../clients/mcp/analyze.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { RuntimeCoordinator } from "../../../clients/runtime-coordinator.js";
import { consumeTurnEndFindings } from "../../../clients/runtime-context.js";
import { handleTurnEnd } from "../../../clients/runtime-turn.js";
import { createLensDiagnosticsTool } from "../../../tools/lens-diagnostics.js";
import { createLspDiagnosticsTool } from "../../../tools/lsp-diagnostics.js";
import { setupTestEnvironment } from "../test-utils.js";

// The sweep's own waits, shortened: a server that never answers waits them out.
vi.hoisted(() => {
	vi.stubEnv("PI_LENS_LSP_WARMUP_TIMEOUT_MS", "1000");
	vi.stubEnv("PI_LENS_LSP_WORKSPACE_PER_FILE_MS", "2000");
	vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "300");
});

afterAll(() => vi.unstubAllEnvs());

const SERVER = fileURLToPath(
	new URL("../../fixtures/scripted-lsp-server.mjs", import.meta.url),
);
const SCRIPTS = {
	never: { silent: true },
	"old-bytes": { push: true, firstOnly: true, items: [] },
	// Beside a primary that cannot start: its answer is not the primary's.
	fallback: { items: [] },
	"no-diagnostics": { noProvider: true },
};
type Kind = keyof typeof SCRIPTS;
const KINDS = Object.keys(SCRIPTS) as Kind[];
/** Cells that say "not confirmed" today without a cause: the exact gap known. */
// A push server that publishes nothing: lsp_diagnostics and the sweep name the
// cause, the touch carries none, and so neither do its readers.
const NO_CAUSE = new Set([
	"touch x no-diagnostics",
	"dispatch runner x no-diagnostics",
	"MCP analyze x no-diagnostics",
	"lens_diagnostics file x no-diagnostics",
]);
const EXPORTER = "export function foo(x: number): number {\n\treturn x;\n}\n";
const EDITED = "export function bar(x: number): number {\n\treturn x;\n}\n";
const IMPORTER = 'import { foo } from "./a";\nexport const b = foo(1);\n';
const TOUCH = {
	diagnostics: "document",
	collectDiagnostics: true,
	maxClientWaitMs: 1000,
} as const;
const NOT_CONFIRMED =
	/unconfirmed|not confirmed|not a clean|not fully checked|not checked|no clean result|not available|not the same as|inconclusive|indeterminate|did not (answer|respond)|timed out|unavailable|incomplete|does not cover/i;
const REASON =
	/did not (answer|respond)|timed out|timeout|no primary|unavailable|could not|not be started|not installed|no document diagnostics|never answered|not published|predates|silent \(diagnostics|diagnostics-wait|pre-edit-answer|primary-unavailable|cause:/i;
// #5696: a headline and a list of possible causes state no reason, and the
// full sweep's fixed footer is printed beside a clean answer too.
const GENERIC =
	/analysis unavailable|a language tool is missing, timed out, or failed to run|absence of their findings is not a clean verdict/gi;

let env: ReturnType<typeof setupTestEnvironment>;
afterEach(async () => {
	await getLSPService().shutdown({ fast: true, reason: "test" });
	resetLSPService();
	resetLSPConfigStateForTests();
	resetProjectTrust();
	env.cleanup();
});

async function project(kind: Kind) {
	env = setupTestEnvironment("pi-lens-quiet-");
	const dir = env.tmpDir;
	const write = (rel: string, text: string) => {
		const file = path.join(dir, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
		return file;
	};
	const control = write("control.json", JSON.stringify(SCRIPTS[kind]));
	const scripted = { env: { SCRIPTED_LSP_CONTROL: control } };
	const off = ["typos", "opengrep", "ast-grep", "zizmor"];
	const lsp =
		kind === "fallback"
			? {
					serverOverrides: {
						python: { command: [path.join(dir, "missing-pyright")] },
						"python-jedi": { command: [process.execPath, SERVER], ...scripted },
					},
					disabledServers: ["ty", "ruff", ...off],
				}
			: {
					servers: {
						scripted: {
							name: "scripted",
							command: process.execPath,
							args: [SERVER],
							extensions: [".ts"],
							rootMarkers: ["package.json"],
							...scripted,
						},
					},
					disabledServers: ["typescript", "deno", ...off],
				};
	write(".pi-lens/lsp.json", JSON.stringify(lsp));
	write("package.json", "{}\n");
	write("pyproject.toml", "[project]\nname='x'\n");
	setProjectTrustState("trusted");
	await initLSPConfig(dir);
	return { dir, write };
}

/** A file whose current bytes no primary server ever answered. */
async function unansweredFile(kind: Kind) {
	const { dir, write } = await project(kind);
	const rel = kind === "fallback" ? "src/a.py" : "src/a.ts";
	let text = kind === "fallback" ? "x = 1\n" : EXPORTER;
	const file = write(rel, text);
	if (kind === "old-bytes") {
		await getLSPService().touchFile(file, text, TOUCH);
		text = EDITED;
		write(rel, text);
	}
	return { dir, file, text };
}

/** An importer answered only before its exporter changed, or never. */
async function cascadeRun(kind: Kind) {
	const { dir, write } = await project(kind);
	const a = write("src/a.ts", EXPORTER);
	const b = write("src/b.ts", IMPORTER);
	const touch = (file: string) =>
		getLSPService().touchFile(file, fs.readFileSync(file, "utf8"), TOUCH);
	await touch(a);
	await touch(b);
	write("src/a.ts", EDITED);
	await touch(a);
	const run = await computeCascadeForFile(a, dir, {
		turnSeq: 1,
		writeSeq: 1,
		projectRoot: dir,
	});
	return { dir, a, run };
}

/** Every wording these routes use for clean; CLEAN stands for silence. */
const CLAIMS_CLEAN =
	/^CLEAN|[Pp]rimary confirmed clean|: confirmed clean|\b[1-9]\d* (?:other )?files? confirmed clean|No (?:\w+ )?issues across|No diagnostics found|✓/;

/** `said` is what a user or agent reads. */
function judge(route: string, kind: Kind, said: string): void {
	const stated = said.replace(GENERIC, "");
	expect({
		clean: CLAIMS_CLEAN.test(said),
		notConfirmed: NOT_CONFIRMED.test(stated),
		reason: REASON.test(stated),
		said,
	}).toMatchObject({
		clean: false,
		notConfirmed: true,
		reason: !NO_CAUSE.has(`${route} x ${kind}`),
	});
}

const textOf = (result: unknown): string =>
	(result as { content: { text: string }[] }).content
		.map((part) => part.text)
		.join("\n");

async function lens(
	dir: string,
	args: Record<string, unknown>,
): Promise<string> {
	const tool = createLensDiagnosticsTool(new CacheManager(false), () => dir);
	const none = undefined as never;
	return textOf(
		await tool.execute("t", args, none, none, { cwd: dir } as never),
	);
}

const ROUTES: Record<
	string,
	{ kinds: Kind[]; run: (kind: Kind, route: string) => Promise<void> }
> = {
	touch: {
		kinds: KINDS,
		run: async (kind, route) => {
			const { file, text } = await unansweredFile(kind);
			const r = await getLSPService().touchFile(file, text, TOUCH);
			const flagged = r?.inconclusive === true || r?.primaryAnswered === false;
			const why = r?.inconclusiveReason ?? r?.skipReason ?? "";
			const said = `${flagged ? "unconfirmed" : "CLEAN"} ${why}`;
			judge(route, kind, said);
		},
	},
	"dispatch runner": {
		kinds: KINDS,
		run: async (kind, route) => {
			const { dir, file } = await unansweredFile(kind);
			const r = await dispatchLintWithResult(
				file,
				dir,
				{ getFlag: () => undefined } as never,
				undefined,
				undefined,
				{ blockingOnly: false, dedupeCoverageNotice: false },
			);
			judge(route, kind, r.output || "CLEAN (no output)");
		},
	},
	cascade: {
		kinds: ["never", "old-bytes"],
		run: async (kind, route) => {
			const { run } = await cascadeRun(kind);
			const clean = run.observedNeighborPaths?.some((p) => p.endsWith("b.ts"));
			const why = run.unconfirmed?.servers.map((s) => s.reason).join(" ");
			const said = `${run.result?.formatted ?? ""} ${run.skipReason ?? ""} ${why}`;
			judge(route, kind, clean ? `CLEAN ${said}` : said);
		},
	},
	"turn end": {
		kinds: ["never", "old-bytes"],
		run: async (kind, route) => {
			const { dir, a, run } = await cascadeRun(kind);
			const runtime = new RuntimeCoordinator();
			const cacheManager = new CacheManager(false);
			cacheManager.addModifiedRange(a, { start: 1, end: 1 }, false, dir);
			runtime.appendCascadeRun(run);
			await handleTurnEnd({
				ctxCwd: dir,
				getFlag: () => false,
				dbg: () => {},
				runtime,
				cacheManager,
				knipClient: {
					ensureAvailable: async () => false,
					analyze: async () => ({ success: false, issues: [] }),
				},
				deadCodeClients: [],
				depChecker: { ensureAvailable: async () => false },
				testRunnerClient: { getTestRunTarget: () => null },
				resetLSPService: () => {},
				resetFormatService: () => {},
			} as never);
			const found = consumeTurnEndFindings(cacheManager, dir);
			judge(route, kind, found?.messages[0]?.content ?? "CLEAN (silent)");
		},
	},
	lsp_diagnostics: {
		kinds: KINDS,
		run: async (kind, route) => {
			const { dir, file } = await unansweredFile(kind);
			const result = await createLspDiagnosticsTool().execute(
				"t",
				{ path: file, waitMs: 1000 },
				undefined,
				undefined,
				{ cwd: dir },
			);
			judge(route, kind, textOf(result));
		},
	},
	"lens_diagnostics full": {
		kinds: KINDS,
		run: async (kind, route) => {
			const { dir, file } = await unansweredFile(kind);
			const said = await lens(dir, { mode: "full", path: file, waitMs: 1000 });
			judge(route, kind, said);
		},
	},
	"MCP analyze": {
		kinds: KINDS,
		run: async (kind, route) => {
			const { dir, file } = await unansweredFile(kind);
			const r = await analyzeFile(file, dir, {});
			const claim = r.verdict.checked ? "CLEAN " : "";
			const said = claim + JSON.stringify([r.verdict, r.diagnostics]);
			judge(route, kind, said);
		},
	},
	"lens_diagnostics file": {
		kinds: KINDS,
		run: async (kind, route) => {
			const { dir, file } = await unansweredFile(kind);
			await analyzeFile(file, dir, {});
			judge(route, kind, await lens(dir, { mode: "all", path: file }));
		},
	},
};

describe.each(Object.entries(ROUTES))("route %s", (route, { kinds, run }) => {
	it.each(kinds)(
		"server %s does not read clean",
		async (kind) => {
			await run(kind, route);
		},
		60_000,
	);
});
