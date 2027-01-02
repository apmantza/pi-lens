// flake-shape: in-process-mock — analyzer spawns are doubled and the real scanner only gets a lower cap
/**
 * #6536: `lens_diagnostics mode=full` replaces only the stored rows of the
 * servers its sweep asked, and never reads clean over a truncated project scan.
 *
 * Recurrence prevented: a fully covered sweep result replaced every stored row
 * of a file, so a fallow (opt-in) or opengrep finding the sweep never asked for
 * left the store and the report named nothing; a capped project scan printed
 * its note beside `clean: true`.
 *
 * Driven through the real tool, widget store and project scanner; the language
 * server process (`makeLspServiceDouble`) and the analyzer spawns are doubled.
 */
import { wireBus } from "../../clients/live-bus-emitter.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LSPDiagnostic } from "../../clients/lsp/client.js";
import { initLSPConfig } from "../../clients/lsp/config.js";
import { saveProjectDiagnosticsSnapshot } from "../../clients/project-diagnostics/cache.js";
import { scanProjectDiagnostics } from "../../clients/project-diagnostics/scanner.js";
import {
	clearWidgetState,
	getFileDiagnosticSummaries,
	recordDiagnostics,
	reconcileStaleWidgetFiles,
	renderWidget,
	exportWidgetState,
	getWidgetSummary,
	scheduleStaleReconcile,
	setRenderCallback,
	STALE_RECONCILE_DEBOUNCE_MS,
	widgetStore,
} from "../../clients/widget-state.js";
import { formatIssuesStatus } from "../../clients/issues-status.js";
import { beginScope } from "../../clients/session-scope.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import {
	removeTempDirSync,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";

const scanCap = vi.hoisted(() => ({
	entries: undefined as number | undefined,
}));
vi.mock(
	"../../clients/project-diagnostics/scanner.js",
	async (importOriginal) => {
		const original =
			await importOriginal<
				typeof import("../../clients/project-diagnostics/scanner.js")
			>();
		return {
			...original,
			scanProjectDiagnostics: (
				options: Parameters<typeof original.scanProjectDiagnostics>[0],
			) =>
				original.scanProjectDiagnostics({
					...options,
					...(scanCap.entries && { maxScanEntries: scanCap.entries }),
				}),
		};
	},
);
vi.mock(
	"../../clients/project-diagnostics/fresh-fetch.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../clients/project-diagnostics/fresh-fetch.js")
		>()),
		fetchFreshProjectDiagnostics: async () => ({
			diagnostics: [],
			runners: [],
			authoritativeCoverage: [],
			cold: [],
			coldReasons: {},
			failed: [],
			timings: {},
		}),
	}),
);
vi.mock("../../clients/bootstrap.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/bootstrap.js")>()),
	loadBootstrapClients: async () => ({}) as never,
}));

const row = (serverId: string, message: string) => ({
	tool: serverId,
	serverId,
	rule: `${serverId}:probe`,
	message,
	line: 1,
	severity: "warning",
});

describe("lens_diagnostics mode=full keeps what it did not ask (#6536)", () => {
	let tmp: string;
	let file: string;

	beforeEach(() => {
		clearWidgetState();
		scanCap.entries = undefined;
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-6536-").tmpDir);
		file = path.join(tmp, "a.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
	});

	afterEach(() => {
		clearWidgetState();
		removeTempDirSync(tmp);
	});

	// When the sweep double read the file; a row keeps this stamp.
	const sweptAt = Date.now();

	async function full(
		flags: Record<string, boolean> = {},
		args: Record<string, unknown> = {},
		duringSweep: () => Promise<unknown> = async () => {},
		diagnostics: LSPDiagnostic[] = [],
	) {
		const service = makeLspServiceDouble({
			runWorkspaceDiagnostics: vi.fn(async () => {
				await duringSweep();
				const count = diagnostics.length;
				return [{ filePath: file, diagnostics, count, observedAt: sweptAt }];
			}),
		});
		const lens = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service as never,
			undefined,
			undefined,
			undefined,
			undefined,
			(name) => flags[name],
		);
		const result = (await lens.execute(
			"1",
			{ mode: "full", paths: [file], ...args },
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		)) as {
			content: Array<{ text: string }>;
			details: { clean?: boolean };
		};
		return {
			text: result.content.map((c) => c.text).join("\n"),
			clean: result.details.clean,
		};
	}
	const stored = () =>
		getFileDiagnosticSummaries().flatMap((s) =>
			s.diagnostics.map((d) => d.message),
		);

	// Recurrence prevented: mode=full converted the sweep's answer a second time
	// without the auxiliary policy, so a helper's advisory ERROR was stored and
	// counted as a blocker while lsp_diagnostics stored a warning.
	const helperError = (source: string): LSPDiagnostic => ({
		severity: 1,
		source,
		serverId: source,
		code: "probe",
		message: "helper finding",
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 1 },
		},
	});

	it.each([
		["typos", undefined, "warning"],
		["typos", "typos.toml", "error"],
		["zizmor", undefined, "warning"],
		["zizmor", "zizmor.yml", "error"],
		["ast-grep", undefined, "error"],
		["typescript", undefined, "error"],
	])(
		"judges a %s ERROR (config %s) as %s in the report and the store",
		async (source, config, severity) => {
			if (config) fs.writeFileSync(path.join(tmp, config), "");
			const { text } = await full({}, {}, undefined, [helperError(source)]);
			const blocks = severity === "error";
			expect(getFileDiagnosticSummaries()).toMatchObject([
				{
					blocking: blocks ? 1 : 0,
					errors: blocks ? 1 : 0,
					warnings: blocks ? 0 : 1,
					diagnostics: [
						{
							severity,
							semantic: blocks ? "blocking" : "warning",
							// A mark is anchored by tool, and a later check
							// replaces rows by server.
							tool: source === "typescript" ? "lsp" : source,
							serverId: source,
							source,
							observedAt: sweptAt,
						},
					],
				},
			]);
			expect(text).toContain(blocks ? "🔴 1 blocking error" : "\n  1 warning");
		},
	);

	it("lists no ast-grep row on a test file, as the write path does not", async () => {
		file = path.join(tmp, "a.test.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		await full({}, {}, undefined, [helperError("ast-grep")]);
		expect(stored()).toEqual([]);
	});

	it("keeps and names an enabled opt-in server's row and drops an asked server's", async () => {
		recordDiagnostics(file, [
			row("fallow", "unused export"),
			row("typescript", "fixed since"),
		]);
		const { text } = await full({ "lens-fallow": true });
		// #6680: the kept row renders through the default summary; its rule
		// line is the naming (the message itself is pinned on the record by
		// `stored()` below).
		expect(text).toContain(
			"Auxiliary summary (1 remaining — 1 warning across 1 file):",
		);
		expect(text).toContain("- fallow:probe [warning] ×1");
		expect(text).not.toContain("fixed since");
		expect(text).toContain(
			"Not checked again by this run: 1 stored finding(s) from fallow",
		);
		expect(stored()).toEqual(["unused export"]);
		// A second sweep keeps it too.
		await full({ "lens-fallow": true });
		expect(stored()).toEqual(["unused export"]);
	});

	it("keeps the row of a server the sweep itself leaves out", async () => {
		recordDiagnostics(file, [row("opengrep", "tainted input")]);
		const { text } = await full();
		expect(text).toContain(
			"Auxiliary summary (1 remaining — 1 warning across 1 file):",
		);
		expect(text).toContain("- opengrep:probe [warning] ×1");
		expect(stored()).toEqual(["tainted input"]);
	});

	it.each([
		["opt-in server that is off", "fallow", {}],
		["default scanner switched off", "opengrep", { "no-opengrep": true }],
		["default auxiliary switched off", "ast-grep", { "no-ast-grep": true }],
	])("retires the row of an %s", async (_label, serverId, flags) => {
		recordDiagnostics(file, [row(serverId, "old finding")]);
		const { text } = await full(flags as Record<string, boolean>);
		expect(text).not.toContain("old finding");
		expect(stored()).toEqual([]);
	});

	it("retires the row of an opt-in server disabled in lsp.json", async () => {
		fs.mkdirSync(path.join(tmp, ".pi-lens"));
		fs.writeFileSync(
			path.join(tmp, ".pi-lens", "lsp.json"),
			JSON.stringify({ disabledServers: ["fallow"] }),
		);
		await initLSPConfig(tmp);
		recordDiagnostics(file, [row("fallow", "unused export")]);
		await full({ "lens-fallow": true });
		expect(stored()).toEqual([]);
	});

	it("shows a kept row as stale once its file changed, and not as clean", async () => {
		recordDiagnostics(file, [
			row("fallow", "unused export"),
			row("typescript", "fixed since"),
		]);
		const later = new Date(Date.now() + 60_000);
		fs.utimesSync(file, later, later);
		const { text, clean } = await full({ "lens-fallow": true });
		expect(text).toMatch(/a\.ts.*\(pending\).*1 stale/);
		expect(text).toContain(
			"Auxiliary summary (1 remaining — 1 warning across 1 file):",
		);
		expect(text).toContain("- fallow:probe [warning] ×1");
		expect(text).toContain("1 stale — re-run to confirm");
		expect(text).not.toContain("fixed since");
		expect(clean).not.toBe(true);
		const again = await full({ "lens-fallow": true });
		expect(again.text).toMatch(/a\.ts.*\(pending\).*1 stale/);
		expect(again.text).toContain("- fallow:probe [warning] ×1");
	});

	const edit = () => {
		fs.writeFileSync(file, "export const value = 1;\n".repeat(10));
		const later = new Date(Date.now() + 60_000);
		fs.utimesSync(file, later, later);
	};
	const storedRow = () => getFileDiagnosticSummaries()[0]?.diagnostics[0];

	it("reads a past-EOF row of a changed file as changed, not current again", async () => {
		recordDiagnostics(file, [{ ...row("fallow", "unused export"), line: 5 }]);
		expect(storedRow()?.staleReason).toBe("past-eof");
		edit();
		await full({ "lens-fallow": true });
		expect(storedRow()).toMatchObject({ stale: true, staleReason: "changed" });
	});

	it("keeps the row when the widget's background sweep runs during the scan", async () => {
		recordDiagnostics(file, [row("fallow", "unused export")]);
		await full({ "lens-fallow": true }, {}, async () => {
			edit();
			await reconcileStaleWidgetFiles();
		});
		expect(storedRow()).toMatchObject({ stale: true, staleReason: "changed" });
	});

	it("reads a kept row as stale when its file is edited during the sweep", async () => {
		recordDiagnostics(file, [row("fallow", "unused export")]);
		const { text } = await full({ "lens-fallow": true }, {}, async () =>
			edit(),
		);
		expect(storedRow()).toMatchObject({ stale: true, staleReason: "changed" });
		expect(text).toMatch(/a\.ts.*\(pending\).*1 stale/);
		expect(text).toContain(
			"Auxiliary summary (1 remaining — 1 warning across 1 file):",
		);
		expect(text).toContain("- fallow:probe [warning] ×1");
	});

	it("counts as not checked again only the rows the severity lists", async () => {
		recordDiagnostics(file, [row("fallow", "unused export")]);
		const { text } = await full({ "lens-fallow": true }, { severity: "error" });
		expect(text).not.toContain("Not checked again");
	});

	it.each(["cheap", "cached"])(
		"a truncated project scan (refreshRunners=%s) never reads clean",
		async (refreshRunners) => {
			for (const name of ["b", "c", "d", "e"])
				fs.writeFileSync(
					path.join(tmp, `${name}.ts`),
					`export const ${name} = 1;\n`,
				);
			scanCap.entries = 2;
			if (refreshRunners === "cached") {
				saveProjectDiagnosticsSnapshot(
					tmp,
					await scanProjectDiagnostics({ cwd: tmp, tier: "cheap" }),
				);
				scanCap.entries = undefined;
			}
			const { text, clean } = await full(
				{},
				{ refreshRunners, paths: undefined },
			);
			expect(text).toContain("Scan truncated");
			expect(text).not.toContain("✓");
			expect(clean).toBe(false);
		},
	);
});

describe("lens_diagnostics source=lsp keeps what it did not ask (#6536)", () => {
	let tmp: string;
	let file: string;

	beforeEach(() => {
		clearWidgetState();
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-6536-lsp-").tmpDir);
		file = path.join(tmp, "a.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		fs.writeFileSync(path.join(tmp, "b.ts"), "export const other = 1;\n");
		fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");
	});

	afterEach(() => {
		clearWidgetState();
		removeTempDirSync(tmp);
	});

	// The primary publishes one finding, so its answer is proven without the
	// TypeScript sync request.
	const answered = {
		diags: [
			{
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
				severity: 2,
				message: "still wrong",
				source: "ts",
				serverId: "typescript",
			},
		],
		confirmation: "confirmed",
		primaryAnswered: true,
	};

	async function probe(
		args: Record<string, unknown>,
		flags: Record<string, boolean> = {},
		touch: Record<string, unknown> = answered,
	) {
		const service = makeLspServiceDouble({
			touchFile: vi.fn(async () => touch) as never,
		});
		const lens = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service as never,
			undefined,
			undefined,
			undefined,
			undefined,
			(name) => flags[name],
		);
		await lens.execute(
			"1",
			{ source: "lsp", ...args },
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		);
	}
	const rowsOfFile = () =>
		(
			getFileDiagnosticSummaries().find((s) => s.filePath.endsWith("a.ts"))
				?.diagnostics ?? []
		).map((d) => d.message);

	const routes: Array<[string, () => Record<string, unknown>]> = [
		["single file", () => ({ path: file })],
		["batch", () => ({ paths: [file, path.join(tmp, "b.ts")] })],
		["directory", () => ({ path: tmp })],
	];

	describe.each(routes)("%s", (_route, args) => {
		it("keeps an enabled opt-in server's row and drops an asked server's", async () => {
			recordDiagnostics(file, [
				row("fallow", "unused export"),
				row("typescript", "fixed since"),
				row("opengrep", "fixed too"),
			]);
			await probe(args(), { "lens-fallow": true });
			expect(rowsOfFile()).toEqual(["still wrong", "unused export"]);
			// The second call may replay the cached result.
			await probe(args(), { "lens-fallow": true });
			expect(rowsOfFile()).toEqual(["still wrong", "unused export"]);
		});

		it("keeps every helper's row under serverScope=primary", async () => {
			recordDiagnostics(file, [
				row("opengrep", "tainted input"),
				row("ast-grep", "bad shape"),
				row("typescript", "fixed since"),
			]);
			await probe({ ...args(), serverScope: "primary" });
			expect(rowsOfFile()).toEqual([
				"still wrong",
				"tainted input",
				"bad shape",
			]);
		});

		it("retires a switched-off server's row under serverScope=primary", async () => {
			recordDiagnostics(file, [
				row("opengrep", "switched off"),
				row("fallow", "never on"),
			]);
			await probe(
				{ ...args(), serverScope: "primary" },
				{ "no-opengrep": true },
			);
			expect(rowsOfFile()).toEqual(["still wrong"]);
		});

		// A check names no fallback server that answered clean, so a kept row of
		// one would block until the file itself changed.
		it("retires a fallback language server's row under serverScope=primary", async () => {
			recordDiagnostics(file, [row("deno", "fixed import")]);
			await probe({ ...args(), serverScope: "primary" });
			expect(rowsOfFile()).toEqual(["still wrong"]);
		});

		it("keeps the row of an asked server that did not answer", async () => {
			recordDiagnostics(file, [
				row("opengrep", "no answer yet"),
				row("typescript", "fixed since"),
			]);
			await probe(
				args(),
				{},
				{
					...answered,
					confirmation: "partial",
					// A named server that sent a row has answered for its old ones.
					unconfirmedServerIds: ["opengrep", "typescript"],
				},
			);
			expect(rowsOfFile()).toContain("no answer yet");
			expect(rowsOfFile()).not.toContain("fixed since");
		});
	});
});

describe("a row that reads changed (#6536)", () => {
	let tmp: string;
	let file: string;

	beforeEach(() => {
		clearWidgetState();
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-6536-row-").tmpDir);
		file = path.join(tmp, "a.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		recordDiagnostics(file, [
			{ ...row("opengrep", "sqli"), severity: "error" },
		]);
		const later = new Date(Date.now() + 60_000);
		fs.utimesSync(file, later, later);
	});

	afterEach(() => {
		clearWidgetState();
		wireBus(undefined);
		removeTempDirSync(tmp);
	});

	const rows = () =>
		getFileDiagnosticSummaries().flatMap((entry) => entry.diagnostics);
	const status = () => formatIssuesStatus(getWidgetSummary()) ?? "";

	const all = (flags?: Record<string, boolean>) =>
		report({ mode: "all" }, flags);
	async function report(
		args: Record<string, unknown>,
		flags: Record<string, boolean> = {},
	) {
		const lens = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service() as never,
			undefined,
			undefined,
			undefined,
			undefined,
			(name) => flags[name],
		);
		const result = (await lens.execute(
			"1",
			args,
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		)) as { content: Array<{ text: string }>; details: { clean?: boolean } };
		return { text: result.content[0].text, clean: result.details.clean };
	}

	it("leaves the status line and stays listed as stale", async () => {
		expect(status()).toContain("1E");
		const report = await all();
		expect(status()).not.toContain("1E");
		expect(report.text).toMatch(/a\.ts.*\(pending\).*1 stale/);
		expect(report.text).toContain(
			"Auxiliary summary (1 remaining — 1 error across 1 file):",
		);
		expect(report.text).toContain("- opengrep:probe [error] ×1");
		expect(report.clean).not.toBe(true);
	});

	const theme = { fg: (_color: string, text: string) => text };
	const service = () =>
		makeLspServiceDouble({
			runWorkspaceDiagnostics: vi.fn(async () => [
				{ filePath: file, diagnostics: [], count: 0 },
			]),
		});
	const resume = (saved = exportWidgetState()) =>
		widgetStore.restore(beginScope({ role: "primary" }), saved, {
			reason: "resume",
			source: "own-sidecar",
			savedAt: fs.statSync(file).mtimeMs + 1000,
			sessionManager: undefined,
			cwd: tmp,
		});

	// Recurrence: a full report finished the record, so the status line and the
	// header read "clean" above a file row of 1E, and mode=all counted 1 error.
	it.each<[string, () => Promise<unknown>]>([
		["the background sweep", () => reconcileStaleWidgetFiles()],
		["a full report", () => report({ mode: "full", paths: [file] })],
		[
			"a full report and a resume",
			async () => {
				await report({ mode: "full", paths: [file] });
				await resume();
			},
		],
		[
			"the past-EOF gate",
			async () => {
				clearWidgetState();
				recordDiagnostics(file, [
					{ ...row("opengrep", "sqli"), severity: "error", line: 9 },
				]);
				getFileDiagnosticSummaries();
			},
		],
	])("reads pending to every reader after %s", async (_event, act) => {
		await act();
		for (const width of [50, 120]) {
			// `\b`: a temporary directory name can hold "1E".
			const frame = renderWidget(width, theme).join("\n");
			expect(frame).toMatch(/a\.ts.*pending/);
			expect(frame).toContain("○");
			expect(frame).not.toMatch(/clean|\b1E\b/);
		}
		expect(status()).toBe("");
		expect(getFileDiagnosticSummaries()).toMatchObject([
			{ errors: 0, blocking: 0, hasFinalSnapshot: false },
		]);
		// The all-severity and the error listing both show the row, uncounted.
		for (const severity of ["all", "error"]) {
			const { text } = await report({ mode: "all", severity });
			expect(text).toMatch(/a\.ts.*\(pending\).*1 stale/);
			expect(text).toContain(
				"Auxiliary summary (1 remaining — 1 error across 1 file):",
			);
			expect(text).toContain("- opengrep:probe [error] ×1");
			// #6680: the summary severity clause legitimately reads "1 error"
			// (it counts summarized rows); the recurrence pin is the widget
			// tally `1E`, which a stale-changed row must never re-enter.
			expect(text).not.toMatch(/\b1E\b/);
		}
	});

	it("shows the row a full error report says it shows, uncounted", async () => {
		const { text } = await report({
			mode: "full",
			paths: [file],
			severity: "error",
		});
		expect(text).toContain("Not checked again by this run: 1 stored finding");
		expect(text).toMatch(/a\.ts.*\(pending\).*1 stale/);
		expect(text).toContain("- opengrep:probe [error] ×1");
		expect(text).not.toMatch(/\b1E\b/);
	});

	it("counts only the live row beside a changed one", async () => {
		await reconcileStaleWidgetFiles();
		recordDiagnostics(
			file,
			[row("typescript", "live")],
			undefined,
			undefined,
			undefined,
			new Set(["opengrep"]),
		);
		expect(status()).toMatch(/1W/);
		expect(status()).not.toContain("1E");
		expect(renderWidget(50, theme).join("\n")).not.toMatch(/\b1E\b/);
	});

	// Recurrence: a marked row went on as a changed finding, drawn in the widget
	// and counted as suppressed for good; only its mark may keep it.
	describe("a marked row", () => {
		const mark = async () => {
			const saved = exportWidgetState();
			for (const entry of saved.files)
				for (const d of entry.diagnostics) d.disposition = "suppress";
			await resume(saved);
			expect(getWidgetSummary().totalSuppressed).toBe(1);
		};

		it("goes at the sweep when its file changed", async () => {
			await mark();
			await reconcileStaleWidgetFiles();
			expect(getWidgetSummary().totalSuppressed).toBe(0);
			expect(renderWidget(120, theme).join("\n")).not.toContain("sqli");
		});

		it("is not redrawn as changed by a check that did not ask its server", async () => {
			await mark();
			const keep = new Set(["opengrep"]);
			recordDiagnostics(file, [], undefined, undefined, undefined, keep);
			expect(getWidgetSummary().totalSuppressed).toBe(1);
			expect(renderWidget(120, theme).join("\n")).not.toContain("sqli");
		});

		it("does not hold its file pending when its line is gone", async () => {
			clearWidgetState();
			recordDiagnostics(file, [{ ...row("opengrep", "sqli"), line: 9 }]);
			await mark();
			expect(getFileDiagnosticSummaries()).toMatchObject([
				{ hasFinalSnapshot: true, diagnostics: [] },
			]);
			expect(status()).toContain("clean");
		});
	});

	it("resumes as stale, and stays out of the published payload", async () => {
		await reconcileStaleWidgetFiles();
		const published: unknown[] = [];
		wireBus(() => (_channel, payload) => published.push(payload));
		await resume();
		expect(rows()).toMatchObject([{ stale: true, staleReason: "changed" }]);
		expect(getWidgetSummary().totalBlocking).toBe(0);
		expect(status()).not.toContain("1E");
		expect(JSON.stringify(published)).not.toContain("sqli");
	});

	it.each([
		["the flag", { "no-opengrep": true }],
		["lsp.json", {}],
	])(
		"goes at the next sweep once its server is switched off by %s",
		async (by, flags) => {
			await all();
			expect(rows()).toHaveLength(1);
			if (by === "lsp.json") {
				fs.mkdirSync(path.join(tmp, ".pi-lens"));
				fs.writeFileSync(
					path.join(tmp, ".pi-lens", "lsp.json"),
					JSON.stringify({ disabledServers: ["opengrep"] }),
				);
				await initLSPConfig(tmp);
			}
			await all(flags as Record<string, boolean>);
			expect(rows()).toEqual([]);
		},
	);

	it("goes at the background sweep once its server is switched off", async () => {
		await reconcileStaleWidgetFiles();
		// The sweep is fire-and-forget; its store write asks for a render.
		const written = new Promise<void>((resolve) => setRenderCallback(resolve));
		vi.useFakeTimers();
		try {
			scheduleStaleReconcile((name) => name === "no-opengrep");
			vi.advanceTimersByTime(STALE_RECONCILE_DEBOUNCE_MS);
		} finally {
			vi.useRealTimers();
		}
		await written;
		expect(rows()).toEqual([]);
	});
});
