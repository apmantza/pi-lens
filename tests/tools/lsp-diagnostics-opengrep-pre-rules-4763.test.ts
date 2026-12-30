// flake-shape: in-process-mock — the lsp_aux_wait_outcome and lsp_rules_refreshed rows are outside the getRecentLoggedPhases ring (LAST_PHASE_EXCLUDED) and test mode skips the file sink, so a passed-through logLatency spy is the only reader of the per-touch published counts and held-publish counter (#4763)
/**
 * #4763: Opengrep with `--config auto` loads its rules after `didOpen`. A scan
 * before that logs "Rules not loaded yet, not scanning anything", publishes an
 * EMPTY set, and the real set follows `semgrep/rulesRefreshed` 0.7 to 1.0 s
 * later (measured on 1.30.0 and 1.32.0; opengrep@60ed3b3
 * `Scan_helpers.run_semgrep` and `refresh_rules`). pi-lens read that empty set
 * as the auxiliary's answer, so the cold touch reported "No auxiliary
 * findings." while the finding arrived after the wait (0 of 86 aux waits in
 * the field carried findings).
 *
 * Since #6506 the document reaches opengrep as a private copy, sent only after
 * the rules load, so the pre-rules empty set cannot answer it. The client hold
 * itself stays pinned by `opengrep-pre-rules-publish-4763.test.ts`.
 *
 * These cases drive the REAL `lsp_diagnostics` handler, the real `LSPService`
 * and a real client over stdio. The command of the real `opengrep` registry
 * entry (so the strategy lookup is the production one, keyed by the server id)
 * is overridden to a shim around the shared fake server, which publishes the
 * measured sequence. Each case owns a workspace and so its own client, which is
 * what a cold session is.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

// `vi.hoisted`: the factory is hoisted above the static imports, and the
// degradation ledger imports the real logger during that window.
const { logLatency } = vi.hoisted(() => ({ logLatency: vi.fn() }));
vi.mock("../../clients/latency-logger.js", async (importActual) => ({
	...(await importActual<typeof import("../../clients/latency-logger.js")>()),
	logLatency,
}));

import { takeAgentNudge } from "../support/agent-nudges.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { collectSettledLateAnswers } from "../../clients/late-answer-drain.js";
import {
	hasPendingAuxiliaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { getLSPService, resetLSPService } from "../../clients/lsp/index.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { REAL_CHILD_SPEED, startFastClock } from "../support/fast-clock.js";

// One clock for the whole file: its cases share a service, and time stamps in
// it must never lie in the future of a later case.
let stopFastClock: () => void;
beforeAll(() => {
	stopFastClock = startFastClock(REAL_CHILD_SPEED);
});
afterAll(() => stopFastClock());

const fakeServer = fileURLToPath(
	new URL("../fixtures/fake-lsp-server.mjs", import.meta.url),
);
const env = setupTestEnvironment("pi-lens-4763-");
const root = fs.realpathSync(env.tmpDir);
const FINDING = "diagnostic published after the index warmed";
/** Gap between the shim's publishes: the stand-in for the rule-load window. */
const GAP_MS = 250;

/**
 * A workspace whose `opengrep` command is the fake server pinned to one
 * publish sequence, and whose JSON primary answers clean. `.git` is the root
 * marker `OpengrepServer` keys on.
 */
function createWorkspace(
	name: string,
	sequence: string,
	primary = ['process.env.FAKE_LSP_RESPOND_PULL_WITH = "empty";'],
	/** Delay from the scan's end to its publish. */
	publishAfterMs = 0,
): string {
	const workspace = path.join(root, name);
	fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
	fs.mkdirSync(path.join(workspace, ".pi-lens"), { recursive: true });
	const shim = (file: string, lines: string[]) => {
		fs.writeFileSync(
			file,
			[
				...lines,
				`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
				"",
			].join("\n"),
		);
	};
	const opengrepShim = path.join(workspace, "opengrep-server.mjs");
	shim(opengrepShim, [
		// Push-only, as measured: opengrep advertises no pull provider.
		'process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER = "1";',
		// #6506: opengrep is read through its private-root transport.
		'process.env.FAKE_LSP_FOLDER_SCAN = "1";',
		`process.env.FAKE_LSP_PUBLISH_SEQUENCE = ${JSON.stringify(sequence)};`,
		`process.env.FAKE_LSP_PUBLISH_SEQUENCE_GAP_MS = ${JSON.stringify(String(GAP_MS))};`,
		`process.env.FAKE_LSP_PUBLISH_SEQUENCE_FIRST_MS = ${JSON.stringify(String(publishAfterMs))};`,
	]);
	const jsonShim = path.join(workspace, "json-server.mjs");
	shim(jsonShim, primary);
	fs.writeFileSync(
		path.join(workspace, "package.json"),
		'{"name":"synthetic-4763-fixture","private":true}\n',
	);
	fs.writeFileSync(
		path.join(workspace, ".pi-lens", "lsp.json"),
		JSON.stringify({
			serverOverrides: {
				json: { command: [process.execPath, jsonShim] },
				opengrep: { command: [process.execPath, opengrepShim] },
			},
			disabledServers: ["ast-grep", "typos", "zizmor"],
		}),
	);
	return workspace;
}

async function diagnose(
	workspace: string,
	file: string,
	waitMs = 3000,
): Promise<{ text: string; details: Record<string, unknown> }> {
	const config = await import("../../clients/lsp/config.js");
	await config.initLSPConfig(workspace);
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool().execute(
		"probe-4763",
		{ path: file, serverScope: "all", waitMs },
		undefined,
		null,
		{ cwd: workspace },
	)) as {
		content: Array<{ text?: string }>;
		details?: Record<string, unknown>;
	};
	return {
		text: String(result.content[0]?.text),
		details: result.details ?? {},
	};
}

const SESSION = "session-6506";

/** The touch an edit makes. */
const editTouch = (file: string, text: string) =>
	getLSPService().touchFile(file, text, {
		diagnostics: "document",
		collectDiagnostics: true,
		clientScope: "with-auxiliary",
		auxiliaryServerIds: ["opengrep"],
		maxClientWaitMs: 5_000,
		maxDiagnosticsWaitMs: 3_000,
		source: "test-6506",
		sessionId: SESSION,
	});

/** The real late-answer reader; what it returns is told to the agent. */
const settle = (cwd: string) =>
	collectSettledLateAnswers({
		cwd,
		sessionId: SESSION,
		signal: undefined,
		isCurrent: () => true,
		runtime: new RuntimeCoordinator(),
		cacheManager: new CacheManager(false),
		lensGuardEnabled: false,
	});

/** A real turn end with one edited file, so it runs past the quiet-turn exit. */
async function turnEnd(cwd: string) {
	const edited = path.join(cwd, "edited.py");
	fs.writeFileSync(edited, "value = 1\n");
	const cacheManager = new CacheManager(false);
	cacheManager.addModifiedRange(
		edited,
		{ start: 1, end: 1 },
		false,
		cwd,
		SESSION,
	);
	const runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: SESSION });
	await handleTurnEnd({
		ctxCwd: cwd,
		sessionId: SESSION,
		getFlag: () => false,
		dbg: () => {},
		runtime,
		cacheManager,
		knipClient: {
			ensureAvailable: async () => false,
			analyze: async () => ({
				success: true,
				issues: [],
				unusedExports: [],
				unusedFiles: [],
				unusedDeps: [],
				summary: "skipped",
			}),
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
	} as any);
	return { cacheManager, runtime };
}

/** The `lsp_aux_wait_outcome` outcome rows for opengrep, oldest first. */
function opengrepOutcomes(): Array<{
	outcome: string;
	publishedCount?: number;
}> {
	return logLatency.mock.calls
		.map(([row]) => row as { phase?: string; metadata?: { outcomes?: any[] } })
		.filter((row) => row.phase === "lsp_aux_wait_outcome")
		.flatMap((row) => row.metadata?.outcomes ?? [])
		.filter((entry) => entry.serverId === "opengrep");
}

describe("#4763 opengrep's empty publish before its rules load", () => {
	const savedInstall = process.env.PI_LENS_DISABLE_LSP_INSTALL;

	beforeAll(() => {
		process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
		// Host-boundary stub: the command overrides are project config, which
		// #4248 admits only in a project pi has trusted.
		setProjectTrustState("trusted");
	});

	beforeEach(() => {
		logLatency.mockClear();
		resetPendingAuxiliaryCoverage();
		resetLSPService();
		getLSPService();
	});

	afterAll(async () => {
		await cleanupTestEnvironmentsDrained("pi-lens-4763-", {
			beforeDrain: async () => {
				await getLSPService().shutdown();
			},
		});
		resetProjectTrust();
		if (savedInstall === undefined)
			delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
		else process.env.PI_LENS_DISABLE_LSP_INSTALL = savedInstall;
	});

	it("delivers the finding opengrep publishes after its rules load, not 'No auxiliary findings.'", async () => {
		// The reported defect, verbatim: `[]` first, the notification, then the
		// finding. The empty set used to end the touch as `answered`.
		const workspace = createWorkspace("cold", "empty,refreshed,dirty");
		const file = path.join(workspace, "app.json");
		fs.writeFileSync(file, '{"a": 1}\n');

		const { text } = await diagnose(workspace, file);

		// #6680: the delivered row renders through the default summary; the
		// latency outcome below pins the published row itself.
		expect(text).toContain(
			"Auxiliary summary (1 remaining — 1 error across 1 file):",
		);
		expect(text).toContain("- opengrep:P3310 [error] ×1");
		expect(text).not.toContain("No auxiliary findings.");
		// R5: the row says how many diagnostics opengrep published for the touch.
		expect(opengrepOutcomes()).toEqual([
			expect.objectContaining({ outcome: "answered", publishedCount: 1 }),
		]);
	});

	it("still confirms a clean file, on the republish after the rules load", async () => {
		// The overcorrection guard: the hold must release on the server's own
		// notification, so a genuinely clean file is an affirmative clean and
		// never a timeout.
		const workspace = createWorkspace("clean", "empty,refreshed,empty");
		const file = path.join(workspace, "ok.json");
		fs.writeFileSync(file, '{"a": 1}\n');

		const { text, details } = await diagnose(workspace, file);

		expect(text).toContain("No auxiliary findings.");
		expect(details.unconfirmed).not.toBe(true);
		expect(opengrepOutcomes()).toEqual([
			expect.objectContaining({ outcome: "answered", publishedCount: 0 }),
		]);
	});

	it("does not report a scanner whose rules never load as having found nothing", async () => {
		// Offline `auto`: the rules never load, so the only publish is the empty
		// one. That is not an answer, and it must not read as a clean file.
		const workspace = createWorkspace("never", "empty");
		const file = path.join(workspace, "off.json");
		fs.writeFileSync(file, '{"a": 1}\n');

		const { text } = await diagnose(workspace, file);

		// The coverage notice is the honest reading: nothing answered, so the
		// absence of findings says nothing about the file.
		expect(text).toContain(
			"Auxiliary coverage INCOMPLETE — opengrep did not answer within the wait budget",
		);
		expect(opengrepOutcomes()).toEqual([
			expect.objectContaining({ outcome: "silent", publishedCount: 0 }),
		]);
	});

	// Recurrence (#6506, #6512 F2): a file opengrep scanned and said nothing
	// about (ignored, or targeted by no rule) read "silent, findings arrive at
	// turn end" on every edit.
	it("reads a scan that published nothing as not covered: no gap, no turn-end promise", async () => {
		// The primary publishes once per change, as typescript does, so an ask
		// that sends nothing runs out its wait. In a warm process the new file's
		// Created record makes the second ask send again, hence three.
		const workspace = createWorkspace("skipped", "refreshed", [
			'process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER = "1";',
			'process.env.FAKE_LSP_PUBLISH_SEQUENCE = "empty";',
		]);
		const file = path.join(workspace, "skip.json");
		fs.writeFileSync(file, '{"a": 1}\n');
		resetDegradationLedger();

		// #6512 V1: once a wait lapsed, a separate check read "did not answer".
		for (const ask of [1, 2, 3]) {
			const { text, details } = await diagnose(workspace, file, 4000);

			expect(text, `ask ${ask}`).not.toContain("Auxiliary coverage INCOMPLETE");
			expect(details.unconfirmed, `ask ${ask}`).not.toBe(true);
		}
		expect(opengrepOutcomes().map((row) => row.outcome)).toEqual(
			Array(3).fill("not_covered"),
		);
		const touches = logLatency.mock.calls
			.map(([row]) => row as { phase?: string; metadata?: any })
			.filter((row) => row.phase === "lsp_touch_file");
		expect(touches.at(-1)?.metadata.notifySkipped).toBe(true);

		// The edit path: complete, and turn end has nothing to tell.
		const touched = await editTouch(file, '{"a": 2}\n');
		expect(touched?.unconfirmedServerIds).toBeUndefined();
		expect(touched?.deferredServerIds).toBeUndefined();
		expect(touched?.confirmation).toBe("confirmed");
		// One read answers: settle does not poll for a publish that never comes.
		const spy = vi.spyOn(getLSPService(), "readCachedDiagnosticsForServers");
		const reads = () =>
			spy.mock.calls.filter(([, servers]) => servers.has("opengrep")).length;
		expect(await settle(workspace)).toBeUndefined();
		expect(reads()).toBe(1);
		// #6512 V5: the pair settle kept leaves at turn end, which adds no read
		// wait, gap, notice or finding for the file.
		expect(hasPendingAuxiliaryCoverage(file, "opengrep", SESSION)).toBe(true);
		const { cacheManager, runtime } = await turnEnd(workspace);
		// Turn end reads the cache twice: the gate's absorb (#3897), then its drain.
		expect(reads()).toBe(3);
		spy.mockRestore();
		expect(hasPendingAuxiliaryCoverage(file, "opengrep", SESSION)).toBe(false);
		expect(cacheManager.readCache("turn-end-findings", workspace)).toBeFalsy();
		expect(takeAgentNudge(runtime.sessionScope)).toBeUndefined();
		expect(
			getDegradationSummary().find(
				(entry) => entry.kind === "lsp-scanner-coverage-gap",
			),
		).toBeUndefined();
	}, 20_000);

	// Recurrence (#6512 V5): with our event loop busy past the settle wait, real
	// opengrep's publish was read after "not covered" and told to nobody.
	it("tells a publish that lands after the scan read as not covered", async () => {
		const workspace = createWorkspace(
			"late",
			"refreshed,dirty",
			undefined,
			900,
		);
		const file = path.join(workspace, "late.json");
		fs.writeFileSync(file, '{"a": 1}\n');
		const config = await import("../../clients/lsp/config.js");
		await config.initLSPConfig(workspace);

		const touched = await editTouch(file, '{"a": 1}\n');

		expect(opengrepOutcomes().map((row) => row.outcome)).toEqual([
			"not_covered",
		]);
		expect(touched?.unconfirmedServerIds).toBeUndefined();
		const { clients } = await getLSPService().getClientsForFile(file);
		const opengrep = clients.find((entry) => entry.info.id === "opengrep");
		await opengrep?.client.waitForStoredFindings?.(file, Date.now() + 5_000);
		expect(await settle(workspace)).toContain(FINDING);
	});

	// Recurrence (#6512 V5): settle consumed the pair on "not covered", so a
	// publish just after that reading had no reader left.
	it("keeps the pair settle read as not covered, for a publish still to come", async () => {
		const workspace = createWorkspace(
			"after-settle",
			"refreshed,dirty",
			undefined,
			1,
		);
		const release = path.join(workspace, "release");
		fs.appendFileSync(
			path.join(workspace, "opengrep-server.mjs"),
			"process.env.FAKE_LSP_PUBLISH_HOLD_FILE = " +
				JSON.stringify(release) +
				";",
		);
		const file = path.join(workspace, "after.json");
		fs.writeFileSync(file, '{"a": 1}\n');
		const config = await import("../../clients/lsp/config.js");
		await config.initLSPConfig(workspace);
		await editTouch(file, '{"a": 1}\n');

		expect(await settle(workspace)).toBeUndefined();
		fs.writeFileSync(release, "");
		const { clients } = await getLSPService().getClientsForFile(file);
		const opengrep = clients.find((entry) => entry.info.id === "opengrep");
		await opengrep?.client.waitForStoredFindings?.(file, Date.now() + 5_000);
		expect(await settle(workspace)).toContain(FINDING);
	}, 20_000);

	// A dead scanner after "not covered" still owes nothing.
	it("tells no missing answer when the scanner is gone before turn end", async () => {
		const workspace = createWorkspace("gone", "refreshed");
		const file = path.join(workspace, "gone.json");
		fs.writeFileSync(file, '{"a": 1}\n');
		const config = await import("../../clients/lsp/config.js");
		await config.initLSPConfig(workspace);
		await editTouch(file, '{"a": 1}\n');
		resetDegradationLedger();
		await getLSPService().shutdown();
		resetLSPService();

		expect(await settle(workspace)).toBeUndefined();
		expect(
			getDegradationSummary().find(
				(entry) => entry.kind === "lsp-scanner-coverage-gap",
			),
		).toBeUndefined();
	});

	it("delivers the finding on an edit after the rules loaded (a new private copy)", async () => {
		// The warm edit path: the edit is scanned as a new private copy, and the
		// warm server publishes that scan alone, so nothing is held.
		const workspace = createWorkspace("warm", "empty,refreshed,dirty");
		const file = path.join(workspace, "edit.json");
		fs.writeFileSync(file, '{"a": 1}\n');
		await diagnose(workspace, file);
		logLatency.mockClear();

		fs.writeFileSync(file, '{"a": 2}\n');
		const edited = await diagnose(workspace, file);

		expect(edited.text).toContain(
			"Auxiliary summary (1 remaining — 1 error across 1 file):",
		);
		expect(edited.text).toContain("- opengrep:P3310 [error] ×1");
		expect(opengrepOutcomes()).toEqual([
			expect.objectContaining({ outcome: "answered", publishedCount: 1 }),
		]);
	});
});
