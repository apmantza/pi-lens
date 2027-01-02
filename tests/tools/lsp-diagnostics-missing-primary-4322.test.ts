/**
 * #4322: invalid JSON was reported clean when the JSON language server could
 * not start but typos-lsp, an auxiliary spell checker, answered. typos speaks
 * for spelling only; an answer from it says nothing about JSON syntax. The hole
 * is in `LSPService.touchFile`, which the explicit check, pi's write-time LSP
 * runner and the `mode=full` sweep share: a touch that acquired
 * auxiliaries but no language server still resolved `confirmation:
 * "confirmed"`. A primary-only check reaches the same answer another way: its
 * touch acquires no client, and the `getDiagnostics` fallback acquires typos.
 *
 * These cases drive the REAL `lsp_diagnostics` handler, the real LSPService
 * and the real client over a stdio JSON-RPC wire. The JSON server's command is
 * overridden to a path that does not exist, the reporter's reproduction; typos
 * is overridden to the shared fake server, which answers a pull with one
 * finding, or none for content carrying its `fake-lsp-clean` marker.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../../clients/latency-logger.js";
import { normalizeEphemeralMapKey } from "../../clients/path-utils.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import {
	getFileDiagnosticSummaries,
	getFileDiagnostics,
	reconcileScanDiagnostics,
} from "../../clients/widget-state.js";
import type { ToolData } from "../../tools/tool-data.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { makeRunnerCtx } from "../support/runner-ctx.js";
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
const scriptedServer = fileURLToPath(
	new URL("../fixtures/scripted-lsp-server.mjs", import.meta.url),
);
const env = setupTestEnvironment("pi-lens-4322-svc-");
// The real path: on macOS the tmpdir is a `/var` -> `/private/var` alias, and
// an adopted root is compared against the classifier's realpath.
const workspace = fs.realpathSync(env.tmpDir);
const probe = path.join(workspace, "probe.json");
const secondProbe = path.join(workspace, "second.json");
const TYPOS_FINDING = "typos stand-in finding";
const TWIN_IDS = ["twin-a", "twin-b"] as const;
type TwinId = (typeof TWIN_IDS)[number];
const twinControl = (id: TwinId) => path.join(workspace, id + ".control.json");

type LatencyRow = {
	phase?: string;
	filePath?: string;
	metadata?: Record<string, unknown>;
};

/**
 * Runs `work` with the latency sink on: `logLatency` writes nothing in test
 * mode (`isTestMode`, read live), and this case reads the record it writes.
 */
async function withLatencySink<T>(work: () => Promise<T>): Promise<T> {
	const saved = process.env.PI_LENS_TEST_MODE;
	process.env.PI_LENS_TEST_MODE = "0";
	try {
		return await work();
	} finally {
		if (saved === undefined) delete process.env.PI_LENS_TEST_MODE;
		else process.env.PI_LENS_TEST_MODE = saved;
	}
}

/** The real latency sink's lines, after a flush. */
async function latencyLines(): Promise<string[]> {
	await flushLatencyLog();
	const logPath = getLatencyLogPath();
	return fs.existsSync(logPath)
		? fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean)
		: [];
}

/** `phase` rows for `file` from line `from` on, so earlier cases' rows are
 *  never read as this case's evidence. */
async function latencyRows(
	phase: string,
	file: string,
	from: number,
): Promise<LatencyRow[]> {
	const name = path.basename(file).toLowerCase();
	return (await latencyLines())
		.slice(from)
		.map((line) => JSON.parse(line) as LatencyRow)
		.filter(
			(row) =>
				row.phase === phase &&
				String(row.filePath ?? "")
					.toLowerCase()
					.endsWith(name),
		);
}

async function diagnose(
	serverScope: "primary" | "all",
	target: { path: string } | { paths: string[] } = { path: probe },
	onConfirmedNoBlockers?: (info: { coveredSources: string[] }) => void,
): Promise<{
	text: string;
	details: Record<string, unknown>;
	data?: ToolData;
}> {
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool(
		undefined,
		onConfirmedNoBlockers,
	).execute(
		"probe-4322",
		{ ...target, serverScope, waitMs: 3000 },
		undefined,
		null,
		{ cwd: workspace },
	)) as {
		content: Array<{ text?: string }>;
		details?: Record<string, unknown>;
		structuredContent?: ToolData;
	};
	return {
		text: String(result.content[0]?.text),
		details: result.details ?? {},
		data: result.structuredContent,
	};
}

describe("a JSON file whose language server cannot start (#4322)", () => {
	let service: { shutdown: () => Promise<void> } | undefined;
	const savedInstall = process.env.PI_LENS_DISABLE_LSP_INSTALL;

	beforeAll(async () => {
		// Never fetch a real vscode-json-language-server for the missing primary.
		process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
		// Host-boundary stub: the command overrides are project config, which
		// #4248 admits only in a project pi has trusted.
		setProjectTrustState("trusted");
		const typosShim = path.join(workspace, "typos-server.mjs");
		fs.writeFileSync(
			typosShim,
			[
				// typos answers every pull: one finding, or none for content that
				// carries the fake's `fake-lsp-clean` marker.
				'process.env.FAKE_LSP_DIAGNOSTIC_SOURCE = "typos";',
				`process.env.FAKE_LSP_DIAGNOSTIC_MESSAGE = ${JSON.stringify(TYPOS_FINDING)};`,
				`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
				"",
			].join("\n"),
		);
		// A CSS primary that holds its pulls past the check's wait budget.
		const slowCssShim = path.join(workspace, "slow-css-server.mjs");
		fs.writeFileSync(
			slowCssShim,
			[
				'process.env.FAKE_LSP_DELAY_FIRST_PULL = "1";',
				'process.env.FAKE_LSP_DELAY_AFTER_FIRST_PULL_MS = "20000";',
				`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
				"",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(workspace, "package.json"),
			'{"name":"synthetic-json-fixture","private":true}\n',
		);
		// typos roots at the nearest `.git` (clients/lsp/server.ts `TyposServer`);
		// without one it falls back to this process's cwd, outside the workspace.
		// The shared fixture marker IS that `.git` (#4560); planting a second one
		// threw EEXIST here and skipped the whole suite.
		fs.mkdirSync(path.join(workspace, ".pi-lens"), { recursive: true });
		fs.writeFileSync(
			path.join(workspace, ".pi-lens", "lsp.json"),
			JSON.stringify({
				// #6034: two language servers on one file kind, each answering from
				// a control file the case rewrites (`scripted-lsp-server.mjs`).
				servers: Object.fromEntries(
					TWIN_IDS.map((id) => [
						id,
						{
							name: id,
							extensions: [".prisma"],
							command: process.execPath,
							args: [scriptedServer],
							rootMarkers: ["package.json"],
							env: { SCRIPTED_LSP_CONTROL: twinControl(id) },
						},
					]),
				),
				serverOverrides: {
					json: {
						command: [
							path.join(workspace, "missing", "json-language-server"),
							"--stdio",
						],
					},
					css: { command: [process.execPath, slowCssShim] },
					typos: { command: [process.execPath, typosShim] },
				},
				disabledServers: ["ast-grep", "opengrep", "zizmor", "prisma"],
			}),
		);
		const config = await import("../../clients/lsp/config.js");
		await config.initLSPConfig(workspace);
		const lsp = await import("../../clients/lsp/index.js");
		service = lsp.getLSPService();
	});

	afterAll(async () => {
		await cleanupTestEnvironmentsDrained("pi-lens-4322-svc-", {
			beforeDrain: async () => {
				await service?.shutdown();
			},
		});
		resetProjectTrust();
		if (savedInstall === undefined)
			delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
		else process.env.PI_LENS_DISABLE_LSP_INSTALL = savedInstall;
	});

	it("does not report invalid JSON clean on typos' clean answer alone", async () => {
		// Invalid JSON that typos answers clean for.
		fs.writeFileSync(probe, '{"fake-lsp-clean": }\n');

		const from = (await latencyLines()).length;
		const result = await withLatencySink(() => diagnose("all"));

		expect(result.details.unconfirmed).toBe(true);
		expect(result.details.primaryUnavailable).toContain("Primary LSP (json)");
		expect(result.text).toContain("Primary LSP (json): not available");
		expect(result.text).not.toContain("confirmed clean");
		// A server that never started is not a check that ran out of time.
		expect(result.details.timedOut).not.toBe(true);
		// The touch's own record names the reason and the server (real sink).
		expect(
			(await latencyRows("lsp_touch_file", probe, from)).map(
				(row) => row.metadata,
			),
		).toContainEqual(
			expect.objectContaining({
				inconclusive: true,
				inconclusiveReason: "primary-unavailable",
				inconclusiveServerIds: ["json"],
			}),
		);
	}, 30_000);

	it("names the missing primary language server in the file-route data", async () => {
		fs.writeFileSync(probe, '{"fake-lsp-clean": }\n');

		const result = await diagnose("all", { path: probe });

		const gap = (result.data?.notChecked ?? []).find(
			(row) =>
				row.what === probe &&
				row.reason.includes("Primary LSP (json): not available"),
		);
		expect(gap, JSON.stringify(result.data)).toBeDefined();
		expect(result.text).toContain(gap!.reason);
	}, 30_000);

	it("names the missing language server in a batch check", async () => {
		fs.writeFileSync(probe, '{"fake-lsp-clean": }\n');
		fs.writeFileSync(secondProbe, '{"fake-lsp-clean": 1,}\n');

		const result = await diagnose("all", { paths: [probe, secondProbe] });

		expect(result.text).toContain(
			"0 files confirmed clean, 2 unconfirmed: 2 with no primary language server " +
				"answer (it could not be started, or was still starting).",
		);
		// typos did answer, so the files are inconclusive, not "unavailable":
		// that outcome means no client answered at all.
		const outcomes = result.details.outcomes as Array<{ outcome?: string }>;
		expect(outcomes.map((outcome) => outcome.outcome)).toEqual([
			"inconclusive",
			"inconclusive",
		]);
	}, 30_000);

	it("keeps a file typos answered inconclusive beside an earlier read's no-client record", async () => {
		fs.writeFileSync(probe, '{"fake-lsp-clean": }\n');
		fs.writeFileSync(secondProbe, '{"fake-lsp-clean": 1,}\n');
		// The record an earlier read that acquired no client leaves behind. Only
		// `getDiagnostics` writes this record, so a later touch does not replace it.
		const { normalizeMapKey } = await import("../../clients/path-utils.js");
		const health = (
			service as unknown as {
				lastDiagnosticsHealth: Map<string, Record<string, unknown>>;
			}
		).lastDiagnosticsHealth;
		for (const file of [probe, secondProbe]) {
			health.set(normalizeMapKey(file), {
				health: "no_clients",
				failureKind: "no_clients",
				serverCountAttempted: 1,
				serverCountReady: 0,
				candidateServerIds: ["json"],
				mergedCount: 0,
				dedupDroppedCount: 0,
				checkedAt: new Date().toISOString(),
				unavailablePrimaryServerIds: ["json"],
			});
		}

		try {
			const result = await diagnose("all", { paths: [probe, secondProbe] });

			// typos answered this read, so the old record does not make it
			// "unavailable".
			const outcomes = result.details.outcomes as Array<{ outcome?: string }>;
			expect(outcomes.map((outcome) => outcome.outcome)).toEqual([
				"inconclusive",
				"inconclusive",
			]);
		} finally {
			for (const file of [probe, secondProbe]) {
				health.delete(normalizeMapKey(file));
			}
		}
	}, 30_000);

	it("names each reason when a batch mixes a missing language server with a timed-out check", async () => {
		// Recurrence: `unconfirmedReasonClause`'s mixed branch (`rest > 0`) was
		// replaced by the head alone and every test still passed, so a batch that
		// lost files to two causes named only one of them.
		const slow = path.join(workspace, "slow.css");
		// Its own file: no earlier case has left a document on typos for it.
		const mixed = path.join(workspace, "mixed.json");
		fs.writeFileSync(mixed, '{"fake-lsp-clean": }\n');
		fs.writeFileSync(slow, "a { color: red; } /* fake-lsp-clean */\n");

		// Warm-up: typos answers a pull for a document it has not been sent with a
		// finding (the fake serves "" for an unopened uri). A full check opens
		// `probe` on it, so the batch below sees the clean answer an earlier case
		// would otherwise have supplied; run alone, the case is order-independent.
		await diagnose("all", { path: mixed });

		// #3801: the css shim holds its pull for 20 s and the tool waits out the
		// production diagnostics budget (25.8 s). The case asserts the reason
		// clause, which needs the check to time out, not how long it waited, so
		// the window is capped for this call alone.
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "3000");
		let result: Awaited<ReturnType<typeof diagnose>>;
		try {
			result = await diagnose("primary", { paths: [mixed, slow] });
		} finally {
			vi.unstubAllEnvs();
		}

		expect(result.text).toContain(
			"1 with no primary language server answer (it could not be started, or was " +
				"still starting); the other 1: 1 timed out",
		);
	}, 60_000);

	// Recurrence (#6034): a primary that held its answer past the wait budget
	// left typos' row as the whole result, and the non-empty rule (#570) wrote
	// it as the file's current view: the footer lost the primary's last row
	// and the blocker it spoke for was retired. The row is now added.
	it("does not retire a language-server blocker or remove a footer row when the primary timed out beside typos' finding", async () => {
		const slow = path.join(workspace, "timed-out-6034.css");
		fs.writeFileSync(slow, "a { colour: red; }\n");
		const retired: string[][] = [];
		const lastAnswer = [
			{ severity: "error", message: "CSS server's last answer", tool: "lsp" },
		];
		expect(reconcileScanDiagnostics(slow, lastAnswer, true)).toBe(true);

		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "3000");
		let result: Awaited<ReturnType<typeof diagnose>>;
		try {
			result = await diagnose("all", { path: slow }, (info) =>
				retired.push(info.coveredSources),
			);
		} finally {
			vi.unstubAllEnvs();
		}

		expect(result.text).toContain("Primary LSP: check timed out");
		expect(result.details.auxiliaryDiagnosticsCount).toBe(1);
		// #6680: typos' row renders through the default summary (its message is
		// pinned on the record below).
		expect(result.text).toContain(
			"Auxiliary summary (1 remaining — 1 error across 1 file):",
		);
		expect(result.text).toContain("- typos:FAKE1001 [error] ×1");
		expect(retired).toEqual([]);
		expect(
			getFileDiagnostics(slow)
				?.map((d) => d.message)
				.sort(),
		).toEqual(["CSS server's last answer", TYPOS_FINDING]);
	}, 60_000);

	it("still shows typos' findings while the JSON check is unavailable", async () => {
		fs.writeFileSync(probe, '{"probe": }\n');

		const result = await diagnose("all");

		// typos really answered for this file: its finding is delivered.
		expect(result.details.auxiliaryDiagnosticsCount).toBe(1);
		expect(result.text).toContain(
			"Auxiliary summary (1 remaining — 1 error across 1 file):",
		);
		expect(result.text).toContain("- typos:FAKE1001 [error] ×1");
		expect(result.details.unconfirmed).toBe(true);
		expect(result.text).toContain("Primary LSP (json): not available");
	}, 30_000);

	it("does not retire a language-server blocker or replace its footer rows on typos' finding alone", async () => {
		// typos' finding is not blocking, so an answer taken as the file's
		// current view would read as "nothing blocking here, the LSP checked it".
		fs.writeFileSync(probe, '{"probe": }\n');
		const retired: string[][] = [];
		// The footer holds the JSON server's last answer for this file.
		const lastAnswer = [
			{ severity: "error", message: "JSON server's last answer", tool: "lsp" },
		];
		expect(reconcileScanDiagnostics(probe, lastAnswer, true)).toBe(true);

		const result = await diagnose("all", { path: probe }, (info) =>
			retired.push(info.coveredSources),
		);

		expect(result.details.auxiliaryDiagnosticsCount).toBe(1);
		expect(retired).toEqual([]);
		// typos' rows alone do not replace the footer's language-server rows.
		expect(getFileDiagnostics(probe)?.map((d) => d.message)).toEqual([
			"JSON server's last answer",
		]);
	}, 30_000);

	it("names the missing language server in a batch that shows typos' findings", async () => {
		fs.writeFileSync(probe, '{"probe": }\n');
		fs.writeFileSync(secondProbe, '{"fake-lsp-clean": 1,}\n');
		const retired: string[][] = [];

		const result = await diagnose(
			"all",
			{ paths: [probe, secondProbe] },
			(info) => retired.push(info.coveredSources),
		);

		expect(result.text).toContain(
			"Auxiliary summary (1 remaining — 1 error across 1 file):",
		);
		expect(result.text).toContain("- typos:FAKE1001 [error] ×1");
		expect(result.text).toContain(
			"1 file with auxiliary or fallback findings only: no primary language server answered",
		);
		const outcomes = result.details.outcomes as Array<{ reason?: string }>;
		expect(outcomes.map((outcome) => outcome.reason)).toEqual([
			expect.stringContaining("Primary LSP (json): not available"),
			expect.stringContaining("Primary LSP (json): not available"),
		]);
		// #6776: findings from an auxiliary alone leave the language unchecked.
		const unchecked = (result.data?.notChecked ?? []).filter((row) =>
			row.reason.includes("Primary LSP (json): not available"),
		);
		expect(unchecked).toHaveLength(2);
		expect(retired).toEqual([]);
	}, 30_000);

	it("names the missing language server in a directory that shows typos' findings", async () => {
		const dir = path.join(workspace, "dir");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "only.json"), '{"probe": }\n');

		const result = await diagnose("all", { path: dir });

		expect(result.text).toContain(
			"Auxiliary summary (1 remaining — 1 error across 1 file):",
		);
		expect(result.text).toContain("- typos:FAKE1001 [error] ×1");
		expect(result.text).toContain(
			"1 file with auxiliary or fallback findings only: no primary language server answered",
		);
		const outcomes = result.details.outcomes as Array<{ reason?: string }>;
		expect(outcomes.map((outcome) => outcome.reason)).toEqual([
			expect.stringContaining("Primary LSP (json): not available"),
		]);
	}, 30_000);

	it("does not report the primary-only check clean when no language server ran", async () => {
		fs.writeFileSync(probe, '{"fake-lsp-clean":"valid"}\n');

		const from = (await latencyLines()).length;
		const result = await withLatencySink(() => diagnose("primary"));

		expect(result.details.unconfirmed).toBe(true);
		expect(result.text).toContain("Primary LSP (json): not available");
		expect(result.text).not.toContain("confirmed clean");
		// The fallback read's health record names the server that did not answer.
		const health = (
			service as unknown as {
				getDiagnosticsHealth: (
					file: string,
				) => { unavailablePrimaryServerIds?: string[] } | undefined;
			}
		).getDiagnosticsHealth(probe);
		expect(health?.unavailablePrimaryServerIds).toEqual(["json"]);
		// ...and so does the fallback read's own record (real sink).
		expect(
			(await latencyRows("lsp_diagnostics_aggregate", probe, from)).map(
				(row) => row.metadata?.unavailablePrimaryServerIds,
			),
		).toContainEqual(["json"]);
	}, 30_000);

	it("pi's write-time LSP runner does not report the file as checked clean", async () => {
		// The dispatch runner's own touch (`with-auxiliary`), not the tool's.
		const { default: lspRunner } =
			await import("../../clients/dispatch/runners/lsp.js");
		fs.writeFileSync(probe, '{"fake-lsp-clean": }\n');

		const clean = await lspRunner.run(
			makeRunnerCtx(probe, workspace, { kind: "json" }),
		);
		expect(clean.status).toBe("skipped");

		fs.writeFileSync(probe, '{"probe": }\n');
		const withFinding = await lspRunner.run(
			makeRunnerCtx(probe, workspace, { kind: "json" }),
		);
		// typos' finding is kept, and the result names the missing language server.
		expect(withFinding.diagnostics.map((d) => d.message)).toEqual([
			expect.stringContaining(TYPOS_FINDING),
		]);
		expect(withFinding.unconfirmedServerIds).toContain("json");
	}, 30_000);

	// Recurrence (#6034, PR #6082 round 2): the footer and the blocker store
	// are written per FILE, but a touch is one answer per server. Two language
	// servers on one file kind: one answers, the other is still computing, the
	// touch times out. A check that did not hear every server may add what it
	// found and removes nothing; only a complete one replaces (F1: the unheard
	// server's still-valid error was dropped and its blocker retired. F2: the
	// fixed error of the server that DID answer stays until the next complete
	// check, the limit of a store that cannot say whose a row is, #5999).
	describe("two language servers on one file, one of them unheard (#6034)", () => {
		const ERROR = 1;
		const WARNING = 2;
		type Finding = { severity: number; message: string };
		let twinCount = 0;

		/** What `id` answers to its next pull, and how long it holds it. */
		function script(id: TwinId, items: Finding[], delayMs = 0): void {
			fs.writeFileSync(twinControl(id), JSON.stringify({ items, delayMs }));
		}

		/** A fresh `.prisma` file (its own document on both servers), alone in a directory. */
		function twinFile(): { file: string; dir: string; edit: () => void } {
			twinCount += 1;
			const dir = path.join(workspace, "twin-" + twinCount);
			fs.mkdirSync(dir, { recursive: true });
			const file = path.join(dir, "probe.prisma");
			let revision = 0;
			const edit = () => {
				revision += 1;
				fs.writeFileSync(file, "revision " + revision + "\n");
			};
			edit();
			return { file, dir, edit };
		}

		const targetOf = (
			mode: "path" | "paths" | "directory",
			t: { file: string; dir: string },
		) =>
			mode === "path"
				? { path: t.file }
				: mode === "paths"
					? { paths: [t.file] }
					: { path: t.dir };

		/** A check whose wait budget runs out on a server that holds its answer. */
		async function checkWithBudget(
			target: { path: string } | { paths: string[] },
			retired: string[][],
		) {
			vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "1500");
			try {
				return await diagnose("all", target, (info) =>
					retired.push(info.coveredSources),
				);
			} finally {
				vi.unstubAllEnvs();
			}
		}

		// typos answers for every file the same way each time: not the case's subject.
		const footerOf = (file: string) =>
			getFileDiagnostics(file)
				?.map((d) => d.message)
				.filter((message) => !message.includes(TYPOS_FINDING))
				.sort();
		const finalOf = (file: string) =>
			// The record keeps the first writer's display spelling (`C:/...` or
			// `C:\\...` on Windows), so the file is found by its map key (#6122).
			getFileDiagnosticSummaries().find(
				(f) =>
					normalizeEphemeralMapKey(f.filePath) ===
					normalizeEphemeralMapKey(file),
			)?.hasFinalSnapshot;

		// F1, and its reverse: either server may be the unheard one.
		for (const unheard of TWIN_IDS) {
			const heard = TWIN_IDS.find((id) => id !== unheard) as TwinId;
			for (const mode of ["path", "paths", "directory"] as const) {
				it(
					"keeps the error " +
						unheard +
						" still computes and its blocker when " +
						heard +
						" answers with a warning (" +
						mode +
						")",
					async () => {
						const t = twinFile();
						script(heard, [{ severity: WARNING, message: "heard warning" }]);
						script(unheard, [{ severity: ERROR, message: "unheard error" }]);
						const retired: string[][] = [];
						// Both servers answer: the footer holds both rows.
						await diagnose("all", targetOf(mode, t), (info) =>
							retired.push(info.coveredSources),
						);
						expect(footerOf(t.file)).toEqual([
							"heard warning",
							"unheard error",
						]);

						// The file changes; `unheard` is still computing when the wait runs out.
						t.edit();
						script(
							unheard,
							[{ severity: ERROR, message: "unheard error" }],
							2500,
						);
						const result = await checkWithBudget(targetOf(mode, t), retired);

						expect(result.text).toContain("heard warning");
						// Neither row left the footer, the heard one is not doubled, and no
						// blocker was retired by a check that did not hear `unheard`.
						expect(footerOf(t.file)).toEqual([
							"heard warning",
							"unheard error",
						]);
						expect(retired).toEqual([]);
					},
					60_000,
				);
			}
		}

		it("shows no clean, and no final snapshot, for a file only an incomplete check has seen", async () => {
			const t = twinFile();
			script("twin-a", [{ severity: WARNING, message: "heard warning" }]);
			script("twin-b", [], 2500);
			const retired: string[][] = [];

			// Two timed-out checks in a row on a file with no earlier record.
			await checkWithBudget({ path: t.file }, retired);
			await checkWithBudget({ path: t.file }, retired);

			// One row, not two, and the record is not a final (clean-able) snapshot.
			expect(footerOf(t.file)).toEqual(["heard warning"]);
			expect(finalOf(t.file)).toBe(false);
			expect(retired).toEqual([]);
		}, 60_000);

		// F2, the stated limit: the error the heard server fixed stays beside its
		// new finding until a complete check, which then clears it and retires.
		it("keeps the fixed error of the server that answered until a complete check", async () => {
			const t = twinFile();
			script("twin-a", [{ severity: ERROR, message: "fixed error" }]);
			script("twin-b", []);
			const retired: string[][] = [];
			await diagnose("all", { path: t.file }, (info) =>
				retired.push(info.coveredSources),
			);
			expect(footerOf(t.file)).toEqual(["fixed error"]);

			// `twin-a` fixes its error (a warning is left); `twin-b` is still computing.
			t.edit();
			script("twin-a", [{ severity: WARNING, message: "new warning" }]);
			script("twin-b", [], 2500);
			await checkWithBudget({ path: t.file }, retired);
			expect(footerOf(t.file)).toEqual(["fixed error", "new warning"]);
			expect(retired).toEqual([]);

			// Every server answers: the check is complete and replaces the footer.
			t.edit();
			script("twin-b", []);
			await diagnose("all", { path: t.file }, (info) =>
				retired.push(info.coveredSources),
			);
			expect(footerOf(t.file)).toEqual(["new warning"]);
			expect(retired).toHaveLength(1);
		}, 60_000);
	});
});
