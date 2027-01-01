// flake-shape: real-process-spawn — #6500: the moment under test is the client's
// own stamp of a didChange it wrote, against the stamp of a publish it read off
// a real stdio wire; a client double would supply both.
// flake-shape: in-process-mock — the dispatch runners stand in as one slow
// runner; the pipeline, the review graph, the LSP service, the client and the
// cascade are the production code.
// flake-shape: raw-timer-wait — #6745: edits, publishes and file times are real
// stamps, and their order shows only past the freshness gate's tolerance; no
// event marks that moment and a fake clock does not move the child or the disk.
/**
 * #6500: an edit breaks an importer, the server says so while a slow dispatch
 * runner is still going, and the cascade starts afterwards. The cascade judged
 * that answer against its own start, called it older than the edit and dropped
 * the importer error; a push-only server never says it twice.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BiomeClient } from "../../clients/biome-client.js";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	listCascadePendingNeighbors,
	recordDeliveredCascadeNeighbor,
	resetCascadePendingNeighbors,
} from "../../clients/cascade-format.js";
import {
	computeCascadeForFile,
	dispatchLintWithResult,
} from "../../clients/dispatch/integration.js";
import { resetLateDelta } from "../../clients/dispatch/late-delta.js";
import { evaluateGitGuard } from "../../clients/git-guard.js";
import { hashContentBytes } from "../../clients/content-stamp.js";
import { MTIME_DRIFT_TOLERANCE_MS } from "../../clients/freshness.js";
import { getFormatService } from "../../clients/format-service.js";
import { resolvePiLensFlag } from "../../clients/lens-config.js";
import { _setServersForFileForTests } from "../../clients/lsp/config.js";
import { LSPService } from "../../clients/lsp/index.js";
import { launchLSP } from "../../clients/lsp/launch.js";
import {
	MAX_PENDING_AUX_ENTRIES,
	oweDependentAnswer,
	peekLatePrimaryPairsToSettle,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import { pathsEqual } from "../../clients/path-utils.js";
import { runPipeline } from "../../clients/pipeline.js";
import { loadPiLensProjectConfig } from "../../clients/project-lens-config.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import {
	absorbLatePrimaryBlockers,
	collectSettledLateAnswers,
	hasStoredLateAnswer,
	reconcileLateAnswer,
} from "../../clients/late-answer-drain.js";
import { consumeTurnEndFindings } from "../../clients/runtime-context.js";
import {
	type CascadeCapture,
	RuntimeCoordinator,
} from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import { STALE_LINE_MARKER } from "../../clients/stale-marker.js";
import type { RuffClient } from "../../clients/ruff-client.js";
import { RUNTIME_CONFIG } from "../../clients/runtime-config.js";
import { CHECKED_BY_FIXTURE } from "../support/dispatch-verdict.js";
import { dispatchEditedLine } from "../support/late-delta-dispatch.js";
import { installLspService } from "../support/lsp-service-seam.js";
import {
	clearWidgetState,
	getFileDiagnostics,
} from "../../clients/widget-state.js";
import { setupTestEnvironment } from "./test-utils.js";

// Each cascade that a server leaves unanswered waits its real silent-push limit
// (about 1 s), and a test makes up to five of them.
vi.setConfig({ testTimeout: 20_000 });

vi.mock("../../clients/dispatch/integration.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../clients/dispatch/integration.js")
	>()),
	dispatchLintWithResult: vi.fn(),
}));

const SERVER = path.resolve("tests/fixtures/scripted-lsp-server.mjs");
const BEFORE = "package p\n\nfunc Value() int { return 1 }\n";
const AFTER = "package p\n\nfunc Value() string { return BROKEN }\n";
const AFTER_AGAIN = AFTER + "\n";
const IMPORTER = "package p\n\nvar n int = Value()\n";
/** The importer in a package of its own, with an import pi-lens can follow. */
const IMPORTS_P = 'package q\n\nimport "m/p"\n\nvar n int = p.Value()\n';
const ERROR = "cannot use Value() as int value";

let env: ReturnType<typeof setupTestEnvironment>;
let service: LSPService;

beforeEach(() => {
	env = setupTestEnvironment("cascade-6500-");
	setProjectTrustState("trusted");
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await service.shutdown();
	_setServersForFileForTests(undefined);
	resetProjectTrust();
	resetCascadePendingNeighbors();
	resetLateDelta();
	resetPendingAuxiliaryCoverage();
	clearWidgetState();
	env.cleanup();
});

/** Both files open and clean on a real server that reports `importer.go`
 * once, when the exporter it is sent contains BROKEN. */
async function setup(importerText = IMPORTER, serverId = "scripted") {
	const exporter = path.join(
		env.tmpDir,
		importerText === IMPORTS_P ? "p" : "",
		"exporter.go",
	);
	const importer = path.join(env.tmpDir, "importer.go");
	fs.mkdirSync(path.dirname(exporter), { recursive: true });
	fs.writeFileSync(path.join(env.tmpDir, "go.mod"), "module m\n");
	const control = path.join(env.tmpDir, "control.json");
	fs.writeFileSync(exporter, BEFORE);
	fs.writeFileSync(importer, importerText);
	fs.writeFileSync(
		control,
		JSON.stringify({
			push: true,
			whenText: "BROKEN",
			importers: [pathToFileURL(importer).href],
			items: [{ severity: 1, message: ERROR }],
		}),
	);
	fs.writeFileSync(
		path.join(env.tmpDir, ".pi-lens.json"),
		JSON.stringify({
			format: { enabled: false },
			autofix: { enabled: false },
		}),
	);
	_setServersForFileForTests(() => [
		{
			id: serverId,
			name: serverId,
			idleEviction: "resident",
			role: "language",
			extensions: [".go"],
			root: async () => env.tmpDir,
			spawn: async () => ({
				process: await launchLSP(process.execPath, [SERVER], {
					cwd: env.tmpDir,
					env: { ...process.env, SCRIPTED_LSP_CONTROL: control },
				}),
				source: "direct",
			}),
		},
	]);
	service = installLspService(new LSPService());
	// Both files are open and clean on the server before the edit.
	for (const [file, content] of [
		[exporter, BEFORE],
		[importer, importerText],
	] as const)
		await service.touchFile(file, content, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test-6500",
		});
	const client = (await service.getClientForFile(importer))?.client;
	if (!client) throw new Error("the scripted server did not start");
	const before = client.getDiagnosticsVersionForPath?.(importer);
	/** Resolves with the importer answer's stamp, once the clock is past it. */
	const answered = async () => {
		await client.waitForDiagnostics(importer, 10_000, { minVersion: before });
		const publishedAt = client.getDiagnosticsPublishedAt?.(importer) ?? 0;
		expect(publishedAt).toBeGreaterThan(0);
		while (Date.now() <= publishedAt)
			await new Promise((resolve) => setImmediate(resolve));
		return publishedAt;
	};
	return { exporter, importer, control, client, answered };
}

/** `runPipeline` for one edit of `exporter`, with `slowRunner` as the whole
 * dispatch between the LSP sync and the cascade. */
async function edit(
	exporter: string,
	content: string,
	slowRunner: () => Promise<unknown>,
	sessionId?: string,
	cascadeOwner?: CascadeCapture,
) {
	vi.mocked(dispatchLintWithResult).mockImplementation(async () => {
		await slowRunner();
		return {
			diagnostics: [],
			blockers: [],
			warnings: [],
			baselineWarningCount: 0,
			fixed: [],
			resolvedCount: 0,
			output: "",
			blockerOutput: "",
			verdict: CHECKED_BY_FIXTURE,
			hasBlockers: false,
		};
	});
	fs.writeFileSync(exporter, content);
	const projectConfig = loadPiLensProjectConfig(env.tmpDir);
	const result = await runPipeline(
		{
			filePath: exporter,
			cwd: env.tmpDir,
			toolName: "edit",
			getFlag: (name: string) =>
				resolvePiLensFlag(name, false, {}, projectConfig),
			dbg: () => {},
			...(sessionId && {
				telemetry: { model: "m", sessionId, turnIndex: 1, writeIndex: 1 },
			}),
			...(cascadeOwner && { cascadeOwner }),
		},
		{
			biomeClient: {
				isSupportedFile: () => false,
				ensureAvailable: async () => false,
				fixFileAsync: vi.fn(),
			} as unknown as BiomeClient,
			ruffClient: {
				isPythonFile: () => false,
				ensureAvailable: async () => false,
				fixFileAsync: vi.fn(),
			} as unknown as RuffClient,
			getFormatService,
			fixedThisTurn: new Set<string>(),
		},
	);
	return result.cascadePromise;
}

/** One real turn end; returns what the agent reads. */
async function turnEnd(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	sessionId?: string,
	/** Runs while the turn end waits for its project scan. */
	duringScan?: () => Promise<unknown>,
): Promise<string> {
	await handleTurnEnd({
		ctxCwd: env.tmpDir,
		getFlag: (name: string) => name === "lens-guard" && !!duringScan,
		dbg: () => {},
		runtime,
		cacheManager,
		sessionId,
		knipClient: {
			ensureAvailable: async () => false,
			analyze: async () => {
				await duringScan?.();
				return {
					success: true,
					issues: [],
					unusedExports: [],
					unusedFiles: [],
					unusedDeps: [],
					unlistedDeps: [],
					summary: "skipped",
				};
			},
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
	} as never);
	return (
		consumeTurnEndFindings(cacheManager, env.tmpDir)?.messages[0]?.content ?? ""
	);
}

it("reports the importer error the server published while a slow runner was still going", async () => {
	const { exporter, control, client, answered } = await setup();
	let publishedAt = 0;
	const run = await edit(exporter, AFTER, async () => {
		publishedAt = await answered();
		// A later runner sends the same bytes again (past the debounce window),
		// and the server, its answer unchanged, says nothing more about the
		// importer. The edit was still sent when it was first sent.
		const script = JSON.parse(fs.readFileSync(control, "utf8"));
		fs.writeFileSync(control, JSON.stringify({ ...script, importers: [] }));
		await client.notify.open(exporter, AFTER, "go");
	});

	expect(run?.unconfirmed).toBeUndefined();
	expect(run?.result?.formatted).toContain(ERROR);
	// The read bound is no later than the answer it vouches for.
	expect(run?.checkedAt).toBeLessThanOrEqual(publishedAt);
});

it("does not count an answer to an earlier edit once a newer edit is sent (#4486)", async () => {
	const { exporter, answered } = await setup();
	await edit(exporter, AFTER, answered);
	// The server says nothing about the importer for the second edit.
	const run = await edit(exporter, BEFORE, async () => {});

	expect(run?.result?.formatted ?? "").not.toContain(ERROR);
	expect(run?.unconfirmed?.servers[0]?.reason).toBe("pre-edit-answer");
});

it("keeps the cascade's start as the bound when the server does not hold the edit", async () => {
	const { exporter, answered } = await setup();
	await service.touchFile(exporter, AFTER, {
		diagnostics: "none",
		source: "test-6500",
		clientScope: "primary",
	});
	await answered();
	// The sync of the next write never landed: the server still holds AFTER.
	const run = await computeCascadeForFile(exporter, env.tmpDir, {
		fileContent: BEFORE,
	});

	expect(run.result?.formatted ?? "").not.toContain(ERROR);
	expect(run.unconfirmed?.servers[0]?.reason).toBe("pre-edit-answer");
});

// Review F1: the pending record's read bound is when the importer was read, not
// when the edit was sent. A write pi never saw, made in between, was read and
// reported, and then read as a later change that dropped the error.
it("keeps the importer error pending after an outside write the cascade read", async () => {
	const { exporter, importer, answered } = await setup();
	const run = await edit(exporter, AFTER, async () => {
		const publishedAt = await answered();
		fs.appendFileSync(importer, "// BROKEN, written outside pi\n");
		const written = fs.statSync(importer).mtimeMs;
		expect(written).toBeGreaterThanOrEqual(publishedAt);
	});
	const runtime = new RuntimeCoordinator();
	const cacheManager = new CacheManager(false);
	cacheManager.addModifiedRange(
		exporter,
		{ start: 1, end: 1 },
		false,
		env.tmpDir,
	);
	runtime.appendCascadeRun(run!);
	for (let turn = 1; turn <= 3; turn++) {
		await turnEnd(runtime, cacheManager);
		runtime.beginTurn();
	}

	expect(
		listCascadePendingNeighbors().map((entry) => entry.errorCount),
	).toEqual([1]);
});

// Recurrence (#6528 verify): turn end moved a replayed blocker behind the
// cascade section, and the message cap cut it. The agent no longer saw it.
it.each(["late answer", "own checks"])(
	"a replayed blocker stays ahead of a cascade that reaches the cap (%s)",
	async (origin) => {
		const { exporter, importer, control, client } = await setup();
		const other = path.join(env.tmpDir, "another.go");
		fs.writeFileSync(other, IMPORTER);
		await service.touchFile(other, IMPORTER, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test-6528",
		});
		const script = JSON.parse(fs.readFileSync(control, "utf8"));
		Object.assign(script, {
			importers: [pathToFileURL(other).href, ...script.importers],
			items: Array.from({ length: 12 }, (_, n) => ({
				severity: 1,
				message: `${ERROR} ${n} ${"in assignment ".repeat(6)}`,
				line: 0,
			})),
		});
		fs.writeFileSync(control, JSON.stringify(script));
		const session = "session-6528";
		const runtime = new RuntimeCoordinator();
		runtime.setTelemetryIdentity({ sessionId: session });
		runtime.beginTurn();
		const cacheManager = new CacheManager(false);
		if (origin === "late answer") {
			await service.touchFile(importer, IMPORTER, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "dispatch",
				sessionId: session,
			});
		} else {
			runtime.blockers.recordInlineBlockers(
				importer,
				"STOP: OWN CHECK",
				1,
				["own-check"],
				[1],
				undefined,
				[
					{
						id: "own",
						tool: "own-check",
						filePath: importer,
						line: 1,
						message: "OWN CHECK",
						severity: "error",
						semantic: "blocking",
					},
				],
				undefined,
				undefined,
				session,
			);
		}
		cacheManager.addModifiedRange(
			exporter,
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			session,
		);
		const sent = [importer, other].map(
			(file) => [file, client.getDiagnosticsVersionForPath?.(file)] as const,
		);
		const run = await edit(exporter, AFTER, async () => {
			// Not `answered`: the clean answer to the touch above is newer too.
			for (const [file, minVersion] of sent)
				await client.waitForDiagnostics(file, 10_000, { minVersion });
			// Under load the cascade sends the importers again; they are broken
			// now whatever their own text says.
			fs.writeFileSync(
				control,
				JSON.stringify({ ...script, whenText: undefined }),
			);
		});
		expect(run?.result?.formatted?.length).toBeGreaterThan(1_000);
		runtime.appendCascadeRun(run!);
		// The commit gate's read, so the blocker stands when the turn ends.
		await absorbLatePrimaryBlockers(runtime, env.tmpDir, session);
		expect(
			runtime.blockers.getInlineBlockerDiagnostics(importer)?.length,
		).toBeGreaterThan(0);

		const told = await turnEnd(runtime, cacheManager, session);
		expect(told).toContain("truncated");
		expect(told.split("Impact cascade")[0]).toContain(
			"Unresolved from this turn — importer.go",
		);
		if (origin === "own checks") expect(told).toContain("OWN CHECK");
	},
);

/** One late primary answer for `importer.go`, which the cascade also reads;
 * the edit records it as a blocker and the turn end says both. */
async function lateBlockerTurnEnd(
	message: string,
	beforeTurnEnd?: (runtime: RuntimeCoordinator, session: string) => void,
) {
	const { exporter, importer, control, client } = await setup();
	const script = JSON.parse(fs.readFileSync(control, "utf8"));
	script.items = [{ severity: 1, message, line: 0 }];
	fs.writeFileSync(control, JSON.stringify(script));
	const session = "session-6528";
	const runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: session });
	runtime.beginTurn();
	const cacheManager = new CacheManager(false);
	await service.touchFile(importer, IMPORTER, {
		diagnostics: "document",
		collectDiagnostics: true,
		clientScope: "primary",
		source: "dispatch",
		sessionId: session,
	});
	cacheManager.addModifiedRange(
		exporter,
		{ start: 1, end: 1 },
		false,
		env.tmpDir,
		session,
	);
	const sent = client.getDiagnosticsVersionForPath?.(importer);
	const run = await edit(exporter, AFTER, async () => {
		await client.waitForDiagnostics(importer, 10_000, { minVersion: sent });
		fs.writeFileSync(
			control,
			JSON.stringify({ ...script, whenText: undefined }),
		);
	});
	runtime.appendCascadeRun(run!);
	await absorbLatePrimaryBlockers(runtime, env.tmpDir, session);
	expect(
		runtime.blockers.getInlineBlockerDiagnostics(importer)?.length,
	).toBeGreaterThan(0);
	beforeTurnEnd?.(runtime, session);
	return turnEnd(runtime, cacheManager, session);
}

// Recurrence (#6528 verify N2): the cascade shows a message's first line, cut
// at 100 characters; a replayed row it left out lost the rest.
it.each([
	["a second line", ERROR + "\nProperty createdAt is missing"],
	["a long line", ERROR + " " + "in assignment ".repeat(8) + "createdAt"],
])("keeps what the cascade line does not show (%s)", async (_name, message) => {
	const told = await lateBlockerTurnEnd(message);

	expect(told).toContain("Impact cascade");
	expect(told).toContain("createdAt");
});

// Recurrence (#6528 verify N3): the resolved line was added after the check
// that the blockers fit, and the cap cut the one row left, in the cascade.
it("keeps the replayed row when the resolved line would push the cascade past the cap", async () => {
	const limits = RUNTIME_CONFIG.turnEnd as { maxChars: number };
	const cap = limits.maxChars;
	limits.maxChars = 420;
	try {
		const told = await lateBlockerTurnEnd(ERROR, (runtime, session) => {
			const gone = path.join(env.tmpDir, "resolved".repeat(20) + ".go");
			runtime.blockers.recordInlineBlockers(
				gone,
				"STOP: GONE",
				1,
				["own-check"],
				[1],
				undefined,
				undefined,
				undefined,
				undefined,
				session,
			);
			runtime.blockers.clearInlineBlockers(gone, 2);
		});

		expect(told).toContain("Resolved this turn");
		expect(told).toContain(ERROR);
	} finally {
		limits.maxChars = cap;
	}
});

/** #6745: the cascade could not confirm `importer.go`, and its server says
 * something about it later, whenever the test makes it. */
async function lateDependent(serverId?: string) {
	const session = "session-6745";
	const files = await setup(IMPORTS_P, serverId);
	const { exporter, importer, control, client } = files;
	const script = JSON.parse(fs.readFileSync(control, "utf8"));
	const setScript = (next: Record<string, unknown>) =>
		fs.writeFileSync(control, JSON.stringify({ ...script, ...next }));
	setScript({ importers: [] });
	const runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: session });
	runtime.beginTurn();
	const cacheManager = new CacheManager(false);
	/** One edit of the exporter that its server says nothing about. */
	const change = async (
		content: string,
		sessionId = session,
		owner?: CascadeCapture,
		slowRunner = async () => {},
	) => {
		cacheManager.addModifiedRange(
			exporter,
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			sessionId,
		);
		const run = await edit(exporter, content, slowRunner, sessionId, owner);
		if (run) runtime.appendCascadeRun(run);
		return run;
	};
	/** The server publishes `items` for the importer now. */
	const say = async (items: object[]) => {
		setScript({ importersOnly: true, items });
		const minVersion = client.getDiagnosticsVersionForPath?.(importer);
		await client.notify.open(exporter, fs.readFileSync(exporter, "utf8"), "go");
		await client.waitForDiagnostics(importer, 10_000, { minVersion });
		expect(client.getDiagnosticsVersionForPath?.(importer)).not.toBe(
			minVersion,
		);
		setScript({ importers: [] });
	};
	const endTurn = async (as = session, duringScan?: () => Promise<unknown>) => {
		const told = await turnEnd(runtime, cacheManager, as, duringScan);
		runtime.beginTurn();
		return told;
	};
	const commit = async () => {
		await absorbLatePrimaryBlockers(runtime, env.tmpDir, session);
		return evaluateGitGuard(runtime, cacheManager, env.tmpDir, "pi", session, {
			toolName: "bash",
			input: { command: "git commit -m x" },
		}).block;
	};
	const settle = () =>
		collectSettledLateAnswers({
			cwd: env.tmpDir,
			sessionId: session,
			signal: undefined,
			isCurrent: () => true,
			runtime,
			cacheManager,
			lensGuardEnabled: true,
		});
	return {
		...files,
		runtime,
		cacheManager,
		change,
		say,
		endTurn,
		commit,
		settle,
	};
}

const NOT_COVERED = "a clean cascade result does not cover them";
const BROKEN = [{ severity: 1, message: ERROR }];

it("holds the commit and names an error the server reports after the cascade, until it is fixed (#6745)", async () => {
	const { change, say, endTurn, commit, settle } = await lateDependent();
	const run = await change(AFTER);
	expect(run?.unconfirmed?.servers[0]?.reason).toBe("pre-edit-answer");
	expect(await commit()).toBe(false);
	expect(await endTurn()).toContain(NOT_COVERED);

	await say(BROKEN);
	expect(await commit()).toBe(true);
	// This turn edited nothing.
	expect(await endTurn()).toContain(ERROR);
	expect(await settle()).toBeUndefined();

	await change(BEFORE);
	await say([]);
	expect(await commit()).toBe(false);
	const fixed = await endTurn();
	expect(fixed).not.toContain(ERROR);
	expect(fixed).not.toContain(NOT_COVERED);

	await change(AFTER);
	await say(BROKEN);
	expect(await settle()).toContain(ERROR);
	expect(await commit()).toBe(true);
});

const times = (text: string | undefined, part: string) =>
	(text ?? "").split(part).length - 1;

it("tells one error once when two edits asked about the same dependent (#6745)", async () => {
	const { change, say, endTurn, settle, commit } = await lateDependent();
	await change(AFTER);
	await say(BROKEN);
	// The second question must not make the untold error old news.
	await change(AFTER_AGAIN);
	expect(times(await endTurn(), ERROR)).toBe(1);
	expect(await settle()).toBeUndefined();
	// It answers the first edit, and the second one may have repaired it: the
	// text says so, and the commit still waits for the next answer.
	expect(await endTurn()).toContain(STALE_LINE_MARKER);
	expect(await commit()).toBe(true);
});

it("keeps an error current that answers the second of two edits (#6745)", async () => {
	const { change, say, endTurn, commit } = await lateDependent();
	await change(AFTER);
	await endTurn();
	await change(AFTER_AGAIN);
	await endTurn();
	await say(BROKEN);
	expect(times(await endTurn(), ERROR)).toBe(1);
	// The second edit is older than the answer, so it is no later change.
	const next = await endTurn();
	expect(await commit()).toBe(true);
	expect(next).not.toContain(STALE_LINE_MARKER);

	await change(BEFORE);
	await say([]);
	expect(await commit()).toBe(false);
});

it("leaves a dependent whose clean answer came first out of the 'not covered' line (#6745)", async () => {
	const { importer, change, say, endTurn, commit } = await lateDependent();
	const second = path.join(env.tmpDir, "second.go");
	fs.writeFileSync(second, IMPORTS_P.replace("var n", "var m"));
	// The new file makes the importer's answer old, so it is asked again too.
	for (const file of [second, importer])
		await service.touchFile(file, fs.readFileSync(file, "utf8"), {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test-6745",
		});
	expect((await change(AFTER))?.unconfirmed?.count).toBe(2);
	await say([]);
	const told = await endTurn();
	expect(told).toContain(NOT_COVERED);
	expect(told).toContain("scripted: second.go");
	expect(told).not.toContain("importer.go");
	expect(await commit()).toBe(false);
});

const notCoveredIn = async (told: Promise<string>, file: string) => {
	const text = await told;
	return text.includes(NOT_COVERED) && text.includes(path.basename(file));
};

it("an answer to the earlier edit does not cover the dependent for the later one (#6745)", async () => {
	const { importer, change, say, endTurn } = await lateDependent();
	await change(AFTER);
	await say([]);
	await change(AFTER_AGAIN);
	expect(await notCoveredIn(endTurn(), importer)).toBe(true);
});

it("an answer another session's edit got does not cover the dependent for this one (#6745)", async () => {
	const { importer, change, say, endTurn } = await lateDependent();
	await change(AFTER);
	await say([]);
	await change(AFTER_AGAIN, "other-6745");
	expect(await notCoveredIn(endTurn("other-6745"), importer)).toBe(true);
});

it("a clean answer about a dependent's old text does not cover it (#6745)", async () => {
	const { importer, change, say, endTurn } = await lateDependent();
	await change(AFTER);
	await say([]);
	fs.appendFileSync(importer, "// written outside pi\n");
	expect(await notCoveredIn(endTurn(), importer)).toBe(true);
});

it("tells an error about a dependent an outside program wrote between two questions (#6745)", async () => {
	const { importer, change, say, commit } = await lateDependent();
	await change(AFTER);
	fs.appendFileSync(importer, "// written outside pi\n");
	await change(AFTER_AGAIN);
	await say(BROKEN);
	expect(await commit()).toBe(true);
});

it.each(["settle", "turn end"])(
	"names an error again that came back after a clean answer %s read (#6745)",
	async (reader) => {
		const { change, say, endTurn, settle } = await lateDependent();
		const read = () => (reader === "settle" ? settle() : endTurn());
		await change(AFTER);
		await say(BROKEN);
		expect(await settle()).toContain(ERROR);
		await change(BEFORE);
		await say([]);
		await read();
		await change(AFTER);
		await say(BROKEN);
		expect(await settle()).toContain(ERROR);
	},
);

it("a helper's clean answer does not end a language server's error (#6745)", async () => {
	const { importer, runtime, change, say, endTurn } = await lateDependent();
	await change(AFTER, "session-6745", undefined, () => say(BROKEN));
	await endTurn();
	expect(listCascadePendingNeighbors()).toHaveLength(1);
	reconcileLateAnswer(
		runtime,
		{ filePath: importer, serverId: "helper", markedAtMs: 1 },
		{
			kept: [],
			partial: false,
			aboutHash: hashContentBytes(fs.readFileSync(importer)),
			publishedAt: Date.now() + 1,
		},
	);
	expect(listCascadePendingNeighbors()).toHaveLength(1);
});

it("counts a late warning on a dependent and holds nothing (#6745)", async () => {
	const { exporter, change, say, endTurn, commit } = await lateDependent();
	await dispatchEditedLine(exporter, env.tmpDir, AFTER, 3);
	await change(AFTER);
	await say([{ severity: 2, message: "value is unused" }]);
	const told = await endTurn();
	expect(told).not.toContain("value is unused");
	expect(told).toContain("cannot tell whether 1 note is new; not listed");
	expect(await commit()).toBe(false);
});

it("says nothing of a dependent that was deleted before its answer (#6745)", async () => {
	const { importer, change, say, endTurn, commit } = await lateDependent();
	await change(AFTER);
	await say(BROKEN);
	fs.rmSync(importer);
	expect(await commit()).toBe(false);
	expect(await endTurn()).not.toContain(ERROR);
});

it("drops an answer about the dependent's old text (#6745)", async () => {
	const { importer, change, say, endTurn, commit } = await lateDependent();
	await change(AFTER);
	await say(BROKEN);
	fs.writeFileSync(importer, "package demo\n");
	expect(await commit()).toBe(false);
	expect(await endTurn()).not.toContain(ERROR);
});

it("repeats nothing while the server stays silent (#6745)", async () => {
	const { change, endTurn, commit, settle } = await lateDependent();
	await change(AFTER);
	expect(await settle()).toBeUndefined();
	expect(await endTurn()).toContain(NOT_COVERED);
	expect(await endTurn()).toBe("");
	expect(await commit()).toBe(false);
});

const owners = (importer: string) =>
	peekLatePrimaryPairsToSettle()
		.filter((pair) => pathsEqual(pair.filePath, importer))
		.map((pair) => pair.sessionId);

it("owes each session its own answer (#6745)", async () => {
	const { importer, change, say, endTurn } = await lateDependent();
	await change(AFTER);
	await change(AFTER_AGAIN, "other-6745");
	expect(owners(importer)).toEqual(["session-6745", "other-6745"]);
	await say(BROKEN);
	expect(times(await endTurn(), ERROR)).toBe(1);
	expect(times(await endTurn("other-6745"), ERROR)).toBe(1);
});

it("owes a session that was replaced during the cascade no answer (#6745)", async () => {
	const { runtime, importer, change } = await lateDependent();
	const real = LSPService.prototype.touchFile;
	vi.spyOn(LSPService.prototype, "touchFile").mockImplementation(
		async function (this: LSPService, ...args) {
			if (pathsEqual(args[0], importer)) runtime.resetForSession();
			return await real.apply(this, args);
		},
	);
	const run = await change(
		AFTER,
		"session-6745",
		runtime.captureCascadeCell(runtime.sessionScope),
	);
	expect(run?.unconfirmed?.count).toBe(1);
	expect(owners(importer)).toEqual([]);
});

it("a late clean answer ends the error an earlier cascade told (#6745)", async () => {
	const { change, say, endTurn } = await lateDependent();
	const run = await change(AFTER, "session-6745", undefined, () => say(BROKEN));
	expect(run?.result?.formatted).toContain(ERROR);
	expect(await endTurn()).toContain(ERROR);
	await change(BEFORE);
	expect(await endTurn()).toContain(NOT_COVERED);
	expect(listCascadePendingNeighbors()).toHaveLength(1);

	await say([]);
	await endTurn();
	expect(listCascadePendingNeighbors()).toEqual([]);
});

it("still tells an answer that came just before its time limit (#6745)", async () => {
	const { importer, change, say, endTurn } = await lateDependent();
	await change(AFTER);
	await say(BROKEN);
	vi.stubEnv("PI_LENS_LATE_AUX_REARM_TTL_MS", "1");
	const told = await endTurn();
	expect(told).toContain(ERROR);
	// The server answered, so the dependent is not "not covered".
	expect(told).not.toContain(NOT_COVERED);
	expect(owners(importer)).toHaveLength(1);
});

it("stops waiting for a silent server at the time limit, with no second message (#6745)", async () => {
	const { importer, change, endTurn } = await lateDependent();
	await change(AFTER);
	expect(owners(importer)).toHaveLength(1);
	vi.stubEnv("PI_LENS_LATE_AUX_REARM_TTL_MS", "1");
	expect(await endTurn()).toContain(NOT_COVERED);
	expect(owners(importer)).toEqual([]);
	expect(await endTurn()).toBe("");
});

it("waits for no answer from a server that is gone (#6745)", async () => {
	const { importer, client, change, say, endTurn, commit } =
		await lateDependent();
	await change(AFTER);
	await say(BROKEN);
	await client.shutdown();
	expect(await commit()).toBe(false);
	expect(await endTurn()).not.toContain(ERROR);
	expect(owners(importer)).toEqual([]);
	expect(await endTurn()).toBe("");
});

// Longer than the freshness gate forgives, so the order of two steps shows.
const gap = () =>
	new Promise((resolve) => setTimeout(resolve, 3 * MTIME_DRIFT_TOLERANCE_MS));

it("an error the second edit's cascade told in time is not told again as stale (#6745)", async () => {
	const { change, say, endTurn, commit } = await lateDependent();
	await change(AFTER);
	await gap();
	await change(AFTER_AGAIN, undefined, undefined, () => say(BROKEN));
	expect(times(await endTurn(), ERROR)).toBe(1);
	// The commit is held, so the next turn says the blocker once, as current.
	expect(await commit()).toBe(true);
	const next = await endTurn();
	expect(next).not.toContain(STALE_LINE_MARKER);
	expect(next).toContain("STOP");
	expect(await endTurn()).toBe("");
});

it("a new error is current at its first telling after the dependent's text changed (#6745)", async () => {
	const { importer, change, say, endTurn, commit } = await lateDependent();
	await change(AFTER);
	await gap();
	await change(AFTER_AGAIN);
	await gap();
	fs.appendFileSync(importer, "// written outside pi\n");
	await gap();
	await change(AFTER_AGAIN + "\n", undefined, undefined, () => say([]));
	await endTurn();
	await gap();
	await say(BROKEN);
	expect(await commit()).toBe(true);
	const told = await endTurn();
	expect(told).toContain(ERROR);
	expect(told).not.toContain(STALE_LINE_MARKER);
});

it("a late clean answer ends the panel's row of an error a cascade told in time (#6745)", async () => {
	const { importer, change, say, endTurn } = await lateDependent();
	await change(AFTER);
	await gap();
	await change(AFTER_AGAIN, undefined, undefined, () => say(BROKEN));
	await endTurn();
	expect(getFileDiagnostics(importer)).toHaveLength(1);
	await gap();
	await change(BEFORE);
	await endTurn();
	await gap();
	await say([]);
	await endTurn();
	expect(getFileDiagnostics(importer)).toEqual([]);
});

it("releases the commit when the repair is told after 50 other dependents were asked about (#6745)", async () => {
	const { change, say, endTurn, commit } = await lateDependent();
	await change(AFTER);
	await say(BROKEN);
	await endTurn();
	for (let i = 0; i < MAX_PENDING_AUX_ENTRIES; i += 1)
		oweDependentAnswer(
			path.join(env.tmpDir, `other${i}.go`),
			"scripted",
			Date.now(),
			"session-6745",
		);
	expect(await commit()).toBe(true);
	await gap();
	await say([]);
	expect(await commit()).toBe(false);
});

it("a stored answer to another session is no reason to read on a quiet turn (#6745)", async () => {
	const { change, say } = await lateDependent();
	await change(AFTER, "other-6745");
	await say(BROKEN);
	expect(await hasStoredLateAnswer("session-6745")).toBe(false);
	expect(await hasStoredLateAnswer("other-6745")).toBe(true);
});

/** The next cascade read of `file` ends when the test says so, answer and all. */
function holdNextTouch(file: string) {
	const real = LSPService.prototype.touchFile;
	let release = () => {};
	let arrive = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	const reached = new Promise<void>((resolve) => (arrive = resolve));
	let taken = false;
	vi.spyOn(LSPService.prototype, "touchFile").mockImplementation(
		async function (this: LSPService, ...args) {
			const hold = !taken && pathsEqual(args[0], file);
			if (hold) taken = true;
			const result = await real.apply(this, args);
			if (hold) {
				arrive();
				await held;
			}
			return result;
		},
	);
	return { reached, release: () => release() };
}

// Recurrence (#6745 r3): the older of two running cascades finished last and
// moved the dependent's question back before the newer edit.
it("an older cascade that finishes last does not make a newer edit's answer old (#6745)", async () => {
	const { importer, change, say, endTurn, commit } = await lateDependent();
	await change(AFTER);
	await gap();
	const touch = holdNextTouch(importer);
	const older = change(AFTER_AGAIN);
	await touch.reached;
	await gap();
	await change(AFTER_AGAIN + "\n");
	touch.release();
	await older;
	await gap();
	await say(BROKEN);
	expect(times(await endTurn(), ERROR)).toBe(1);
	expect(await commit()).toBe(true);
	expect(await endTurn()).not.toContain(STALE_LINE_MARKER);
});

// Recurrence (#6745 r3): the dependent's own check started before the edit and
// ended after its cascade, and its mark dropped the edit's later question.
it("a dependent's own check that ends last does not make a newer edit's answer old (#6745)", async () => {
	const { importer, control, client, change, say, endTurn, commit } =
		await lateDependent();
	const text = IMPORTS_P + "// own edit\n";
	fs.writeFileSync(importer, text);
	// Neither check gets an answer, so the cascade owes one.
	const script = JSON.parse(fs.readFileSync(control, "utf8"));
	fs.writeFileSync(control, JSON.stringify({ ...script, silent: true }));
	const wait = client.waitForDiagnostics.bind(client);
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	vi.spyOn(client, "waitForDiagnostics").mockImplementationOnce(
		async (...args) => {
			const outcome = await wait(...args);
			await held;
			return outcome;
		},
	);
	const own = service.touchFile(importer, text, {
		diagnostics: "document",
		collectDiagnostics: true,
		clientScope: "primary",
		source: "dispatch",
		sessionId: "session-6745",
	});
	await gap();
	await change(AFTER);
	release();
	await own;
	await gap();
	await say(BROKEN);
	expect(await endTurn()).toContain(ERROR);
	expect(await commit()).toBe(true);
	expect(await endTurn()).not.toContain(STALE_LINE_MARKER);
});

// Recurrence (#6745 r3): a server that is silent when a file is clean is read
// from the client itself, and its row named no server; no later answer of that
// server ended it.
it("a late clean answer ends the panel's row a silent server's cascade told (#6745)", async () => {
	const { importer, change, say, endTurn } = await lateDependent("marksman");
	const real = LSPService.prototype.touchFile;
	let answer: Promise<void> | undefined;
	vi.spyOn(LSPService.prototype, "touchFile").mockImplementation(
		async function (this: LSPService, ...args) {
			const result = await real.apply(this, args);
			if (!answer && pathsEqual(args[0], importer)) answer = say(BROKEN);
			return result;
		},
	);
	const run = await change(AFTER);
	await answer;
	expect(run?.result?.formatted).toContain(ERROR);
	expect(getFileDiagnostics(importer)).toHaveLength(1);
	await gap();
	await change(BEFORE);
	await endTurn();
	await gap();
	await say([]);
	await endTurn();
	expect(getFileDiagnostics(importer)).toEqual([]);
});

/** A write of a file that no recorded error is about. */
function editUnrelated(cacheManager: CacheManager) {
	const file = path.join(env.tmpDir, "unrelated.go");
	fs.writeFileSync(file, "package z\n");
	cacheManager.addModifiedRange(
		file,
		{ start: 1, end: 1 },
		false,
		env.tmpDir,
		"session-6745",
	);
}

// Recurrence (#6745 r3): the turn end writes what it holds before the project
// scans, and an error that ended while they ran was still told, and kept in the
// commit's record. Its own read ends it, or another reader does.
it.each([
	["the cascade's error", "the turn end", true, false],
	["the cascade's error", "a commit check", true, true],
	["a held blocker", "the turn end", false, false],
	["a held blocker", "a commit check", false, true],
])(
	"does not tell %s that %s read as fixed during the scans (#6745)",
	async (_error, _reader, inTime, other) => {
		const { cacheManager, change, say, endTurn, commit } =
			await lateDependent();
		await change(AFTER, undefined, undefined, async () => {
			if (inTime) await say(BROKEN);
		});
		if (inTime) {
			expect(await endTurn()).toContain(ERROR);
			await change(BEFORE);
		} else {
			await say(BROKEN);
			expect(await commit()).toBe(true);
			// An edit of the changed file itself would make the blocker stale.
			editUnrelated(cacheManager);
		}
		const told = await endTurn(undefined, async () => {
			await say([]);
			if (other) await commit();
		});
		const record = cacheManager.readCache<{ blockerContent?: string }>(
			"turn-end-findings",
			env.tmpDir,
		)?.data;
		for (const text of [told, record?.blockerContent ?? ""]) {
			expect(text).not.toContain("still unresolved");
			expect(text).not.toContain("STOP");
		}
		expect(await commit()).toBe(false);
	},
	20_000,
);

it("keeps telling the pending error that did not end during the scans (#6745)", async () => {
	const { importer, cacheManager, change, say, endTurn } =
		await lateDependent();
	await change(AFTER, undefined, undefined, () => say(BROKEN));
	expect(await endTurn()).toContain(ERROR);
	const other = path.join(env.tmpDir, "other.go");
	fs.writeFileSync(other, "package other\n");
	const held = getFileDiagnostics(importer)?.[0];
	recordDeliveredCascadeNeighbor(
		other,
		[{ ...held!, id: "other", filePath: other } as never],
		0,
		Date.now(),
	);
	await change(BEFORE);
	cacheManager.writeCache(
		"gitleaks",
		{
			success: true,
			scannedAt: new Date(Date.now() + 60_000).toISOString(),
			findings: [
				{ ruleId: "aws", file: other, startLine: 1, description: "AWS key" },
			],
		},
		env.tmpDir,
	);
	const told = await endTurn(undefined, () => say([]));
	expect(told).toContain("still unresolved");
	// It keeps its place before a scan's blockers, which the message cap cuts
	// first.
	expect(told).toContain("secrets detected");
	expect(told.indexOf("still unresolved")).toBeLessThan(
		told.indexOf("secrets detected"),
	);
	expect(told).toContain("other.go: 1 error(s) unresolved");
	expect(told).not.toContain("importer.go: 1 error(s)");
});

// Recurrence (#6863): each edit's cascade reads every stored answer, and that
// read dropped the ones older than four minutes. The next ask about another
// unchanged file then sent nothing and waited for an answer nobody owed.
it("keeps an older finding of an unchanged file through another file's edit (#6863)", async () => {
	const { exporter, control, client } = await setup();
	const other = path.join(env.tmpDir, "r", "other.go");
	const text = "package r\n\nvar s = BROKEN\n";
	fs.mkdirSync(path.dirname(other));
	fs.writeFileSync(other, text);
	const script = JSON.parse(fs.readFileSync(control, "utf8"));
	fs.writeFileSync(control, JSON.stringify({ ...script, importers: [] }));
	const ask = async () => {
		const result = await service.touchFile(other, text, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test-6863",
		});
		return [result?.confirmation, result?.diags.map((d) => d.message)];
	};
	const first = await ask();
	expect(first).toEqual(["confirmed", [ERROR]]);
	const sentAt = client.getSentContent?.(other)?.sentAtMs;
	const now = Date.now;
	vi.spyOn(Date, "now").mockImplementation(() => now() + 300_000);

	const crossFileRead = vi.spyOn(service, "getAllDiagnostics");
	await edit(exporter, AFTER, async () => {});
	expect(crossFileRead).toHaveBeenCalled();

	expect(await ask()).toEqual(first);
	expect(client.getSentContent?.(other)?.sentAtMs).toBe(sentAt);
});
